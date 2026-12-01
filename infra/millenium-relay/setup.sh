#!/usr/bin/env bash
# Setup do relay Millenium numa instância AWS Lightsail (Ubuntu 22.04/24.04).
# Idempotente — pode rodar de novo após atualizar o relay.js.
#
#   sudo ./setup.sh relay.seudominio.com.br [http://<host-do-erp>:6017]
#
# O 2º argumento troca o destino do ERP (MILLENIUM_TARGET); sem ele, vale o
# que já estiver em /etc/millenium-relay.env ou o padrão abaixo.
#
# Pré-requisitos fora deste script (ver README.md / docs/MILLENIUM.md):
# Static IP anexado à instância, firewall do Lightsail com TCP 80+443 abertos,
# DNS A do domínio apontando para o Static IP.
#
# Convive com o que já roda na instância: só instala Node/Caddy se faltarem,
# não sobrescreve um Caddyfile existente (insere/atualiza só o bloco entre os
# marcadores) e aborta se outro servidor (nginx/Apache) ocupar 80/443 — nesse
# caso, SKIP_CADDY=1 instala só o serviço do relay (proxy fica no nginx/Apache).
set -euo pipefail

DOMAIN="${1:?Uso: sudo ./setup.sh <dominio-do-relay> [http://<host-do-erp>:6017]}"
TARGET_ARG="${2:-}"
DEFAULT_TARGET="http://45.189.93.80:6017" # o que o robô SCRIPT_REVERSA_FOREVER usa — confirmar com a TI
[ "$(id -u)" -eq 0 ] || { echo "Rode com sudo."; exit 1; }
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKIP_CADDY="${SKIP_CADDY:-0}"
ENV_FILE=/etc/millenium-relay.env
CADDYFILE=/etc/caddy/Caddyfile
MARK_BEGIN="# >>> millenium-relay (gerenciado pelo setup.sh — não editar entre os marcadores)"
MARK_END="# <<< millenium-relay"

if [ "$SKIP_CADDY" != "1" ]; then
  echo "==> Conferindo as portas 80/443"
  busy="$(ss -ltnpH '( sport = :80 or sport = :443 )' 2>/dev/null | grep -v '"caddy"' || true)"
  if [ -n "$busy" ]; then
    echo "Outro processo já escuta em 80/443:"
    echo "$busy"
    echo
    echo "O Caddy não sobe assim. Faça o proxy de $DOMAIN -> 127.0.0.1:8080 no servidor"
    echo "existente (README.md, 'Servidor web já existente') e rode de novo com:"
    echo "  sudo SKIP_CADDY=1 ./setup.sh $DOMAIN"
    exit 1
  fi
fi

echo "==> Instalando dependências"
apt-get update
apt-get install -y curl openssl gpg
# /usr/bin/node é o que o systemd usa; um Node via nvm do usuário não serve aqui
[ -x /usr/bin/node ] || apt-get install -y nodejs

CADDY_PREEXISTING=0
if [ "$SKIP_CADDY" != "1" ]; then
  if command -v caddy >/dev/null; then
    CADDY_PREEXISTING=1
  else
    apt-get install -y debian-keyring debian-archive-keyring apt-transport-https
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
      | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
      | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    apt-get update
    apt-get install -y caddy
  fi
fi

echo "==> Instalando o serviço do relay"
id -u millenium-relay &>/dev/null || useradd --system --no-create-home --shell /usr/sbin/nologin millenium-relay
install -d -m 755 /opt/millenium-relay
install -m 644 "$SCRIPT_DIR/relay.js" /opt/millenium-relay/relay.js

# O token só é gerado na primeira execução — nunca sobrescreve um existente
if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<EOF
RELAY_TOKEN=$(openssl rand -hex 32)
MILLENIUM_TARGET=${TARGET_ARG:-$DEFAULT_TARGET}
PORT=8080
EOF
  chmod 600 "$ENV_FILE"
elif [ -n "$TARGET_ARG" ]; then
  sed -i "s|^MILLENIUM_TARGET=.*|MILLENIUM_TARGET=$TARGET_ARG|" "$ENV_FILE"
fi

install -m 644 "$SCRIPT_DIR/millenium-relay.service" /etc/systemd/system/millenium-relay.service
systemctl daemon-reload
systemctl enable millenium-relay
systemctl restart millenium-relay

if [ "$SKIP_CADDY" != "1" ]; then
  echo "==> Configurando o Caddy para $DOMAIN"
  BLOCK="$(sed -n '/^RELAY_DOMAIN {/,/^}/p' "$SCRIPT_DIR/Caddyfile" | sed "s/RELAY_DOMAIN/$DOMAIN/")"
  if [ "$CADDY_PREEXISTING" = "0" ]; then
    # Caddy recém-instalado: o Caddyfile padrão (página de boas-vindas em :80) sai
    printf '%s\n%s\n%s\n' "$MARK_BEGIN" "$BLOCK" "$MARK_END" > "$CADDYFILE"
  else
    # Caddy já usado por outros sites: troca só o nosso bloco (com backup)
    touch "$CADDYFILE"
    cp "$CADDYFILE" "$CADDYFILE.bak.$(date +%Y%m%d%H%M%S)"
    sed -i '/^# >>> millenium-relay/,/^# <<< millenium-relay/d' "$CADDYFILE"
    printf '\n%s\n%s\n%s\n' "$MARK_BEGIN" "$BLOCK" "$MARK_END" >> "$CADDYFILE"
  fi
  caddy validate --config "$CADDYFILE" --adapter caddyfile
  systemctl enable caddy
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
fi

# ufw costuma estar inativo nas imagens Ubuntu do Lightsail (o firewall é o do
# console); se estiver ativo, libera 80/443 também aqui.
if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then
  echo "==> ufw ativo — liberando 80/443"
  ufw allow 80/tcp
  ufw allow 443/tcp
fi

echo
echo "Pronto. Destino do ERP: $(grep '^MILLENIUM_TARGET=' "$ENV_FILE" | cut -d= -f2-)"
echo "Token do relay (valor do secret MILLENIUM_RELAY_TOKEN no Supabase):"
grep '^RELAY_TOKEN=' "$ENV_FILE"
echo
echo "IP de saída desta instância (tem que ser o Static IP — é o que a TI libera):"
curl -4 -s https://checkip.amazonaws.com || echo "(não consegui consultar)"
echo
echo "Smoke test: curl https://$DOMAIN/healthz   (esperado: {\"ok\":true})"
