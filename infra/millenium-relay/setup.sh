#!/usr/bin/env bash
# Setup do relay Millenium numa instância AWS Lightsail (Ubuntu 22.04/24.04).
# Idempotente — pode rodar de novo após atualizar o relay.js.
#
#   sudo ./setup.sh relay.seudominio.com.br [http://<host-do-erp>:6017]
#
# O 2º argumento troca o destino do ERP (MILLENIUM_TARGET); sem ele, vale o
# que já estiver em /etc/millenium-relay.env ou o padrão abaixo.
#
# Variáveis opcionais:
#   RELAY_PORT=<porta>  porta local do relay (padrão: a do env existente ou 8787)
#   CADDY_BIND=<ip>     IP em que o Caddy escuta 80/443 (padrão: todas as
#                       interfaces; detectado sozinho quando outro serviço
#                       ocupa 80/443 só numa interface, ex.: tailscale serve)
#   SKIP_CADDY=1        não instala/configura o Caddy (proxy fica num
#                       nginx/Apache já existente — ver README.md)
#
# Pré-requisitos fora deste script (ver README.md / docs/MILLENIUM.md):
# Static IP anexado à instância, firewall do Lightsail com TCP 80+443 abertos,
# DNS A do domínio apontando para o Static IP.
#
# Convive com o que já roda na instância: só instala Node/Caddy se faltarem,
# não sobrescreve um Caddyfile existente (insere/atualiza só o bloco entre os
# marcadores) e aborta se a porta do relay ou 80/443 estiverem tomadas.
set -euo pipefail

DOMAIN="${1:?Uso: sudo ./setup.sh <dominio-do-relay> [http://<host-do-erp>:6017]}"
TARGET_ARG="${2:-}"
DEFAULT_TARGET="http://45.189.93.80:6017" # o que o robô SCRIPT_REVERSA_FOREVER usa — confirmar com a TI
[ "$(id -u)" -eq 0 ] || { echo "Rode com sudo."; exit 1; }
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKIP_CADDY="${SKIP_CADDY:-0}"
CADDY_BIND="${CADDY_BIND:-}"
ENV_FILE=/etc/millenium-relay.env
CADDYFILE=/etc/caddy/Caddyfile
MARK_BEGIN="# >>> millenium-relay (gerenciado pelo setup.sh — não editar entre os marcadores)"
MARK_END="# <<< millenium-relay"

die() { echo; echo "ERRO: $*"; exit 1; }

# Porta local do relay: RELAY_PORT explícita > a do env já instalado > 8787
RELAY_PORT_ARG="${RELAY_PORT:-}"
CURRENT_PORT=""
[ -f "$ENV_FILE" ] && CURRENT_PORT="$(sed -n 's/^PORT=//p' "$ENV_FILE")"
RELAY_PORT="${RELAY_PORT_ARG:-${CURRENT_PORT:-8787}}"

echo "==> Conferindo a porta $RELAY_PORT do relay"
port_listeners="$(ss -ltnpH "( sport = :$RELAY_PORT )" 2>/dev/null || true)"
if [ -n "$port_listeners" ]; then
  relay_pid="$(systemctl show -p MainPID --value millenium-relay 2>/dev/null || echo 0)"
  echo "$port_listeners" | grep -q "pid=${relay_pid:-0}," \
    || die "a porta $RELAY_PORT já está em uso por outro processo:
$port_listeners
Rode de novo escolhendo outra: sudo RELAY_PORT=<porta> ./setup.sh $DOMAIN"
fi

if [ "$SKIP_CADDY" != "1" ]; then
  echo "==> Conferindo as portas 80/443"
  others="$(ss -ltnpH '( sport = :80 or sport = :443 )' 2>/dev/null | grep -v '"caddy"' || true)"
  # Coluna 4 = endereço local; "0.0.0.0:80", "*:80" e "[::]:80" são todas as interfaces
  wildcard="$(echo "$others" | awk '$4 ~ /^(0\.0\.0\.0|\*|\[::\])(%[^:]*)?:/' || true)"
  if [ -n "$wildcard" ]; then
    die "outro servidor web já escuta em 80/443 em todas as interfaces:
$wildcard
Faça o proxy de $DOMAIN -> 127.0.0.1:$RELAY_PORT nele (README.md, 'Servidor web
já existente') e rode de novo com: sudo SKIP_CADDY=1 ./setup.sh $DOMAIN"
  fi
  if [ -n "$others" ] && [ -z "$CADDY_BIND" ]; then
    # Ex.: tailscale serve na :80 da tailscale0 — o Caddy não consegue abrir
    # 0.0.0.0:80, mas pode escutar só no IP da interface principal (é para ele
    # que o Lightsail encaminha o tráfego do Static IP).
    CADDY_BIND="$(ip -4 route get 1.1.1.1 | awk '{for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit }}')"
    [ -n "$CADDY_BIND" ] || die "80/443 ocupadas numa interface e não achei o IP principal; informe CADDY_BIND=<ip>"
    echo "    80/443 já usadas só em outra interface:"
    echo "$others" | sed 's/^/      /'
    echo "    -> o Caddy vai escutar só em $CADDY_BIND"
  fi
  if [ -n "$CADDY_BIND" ] && echo "$others" | awk -v b="$CADDY_BIND" 'index($4, b ":") == 1' | grep -q .; then
    die "80/443 já estão em uso no próprio $CADDY_BIND"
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
    # O pacote subiria o Caddy com o Caddyfile padrão (:80), o que falha se a 80
    # estiver ocupada numa interface e deixa o pacote quebrado no dpkg. O
    # policy-rc.d impede o start na instalação; o serviço sobe já configurado.
    OWN_POLICY=0
    if [ ! -e /usr/sbin/policy-rc.d ]; then
      OWN_POLICY=1
      printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d
      chmod +x /usr/sbin/policy-rc.d
      trap 'rm -f /usr/sbin/policy-rc.d' EXIT
    fi
    apt-get install -y caddy
    if [ "$OWN_POLICY" = "1" ]; then
      rm -f /usr/sbin/policy-rc.d
      trap - EXIT
    fi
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
PORT=$RELAY_PORT
EOF
  chmod 600 "$ENV_FILE"
else
  [ -n "$TARGET_ARG" ] && sed -i "s|^MILLENIUM_TARGET=.*|MILLENIUM_TARGET=$TARGET_ARG|" "$ENV_FILE"
  if grep -q '^PORT=' "$ENV_FILE"; then
    sed -i "s|^PORT=.*|PORT=$RELAY_PORT|" "$ENV_FILE"
  else
    echo "PORT=$RELAY_PORT" >> "$ENV_FILE"
  fi
fi

install -m 644 "$SCRIPT_DIR/millenium-relay.service" /etc/systemd/system/millenium-relay.service
systemctl daemon-reload
systemctl enable millenium-relay
systemctl restart millenium-relay

if [ "$SKIP_CADDY" != "1" ]; then
  echo "==> Configurando o Caddy para $DOMAIN"
  BIND_REPL=""
  [ -n "$CADDY_BIND" ] && BIND_REPL="bind $CADDY_BIND"
  BLOCK="$(sed -n '/^RELAY_DOMAIN {/,/^}/p' "$SCRIPT_DIR/Caddyfile" \
    | sed -e "s/RELAY_DOMAIN/$DOMAIN/" -e "s/RELAY_PORT/$RELAY_PORT/" -e "s/BIND_LINE/$BIND_REPL/" \
    | sed '/^[[:space:]]*$/d')"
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
  if systemctl is-active --quiet caddy; then
    systemctl reload caddy || systemctl restart caddy
  else
    systemctl restart caddy
  fi
fi

# ufw ativo (não é o padrão das imagens do Lightsail, cujo firewall é o do
# console): libera 80/443 também aqui.
if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then
  echo "==> ufw ativo — liberando 80/443"
  ufw allow 80/tcp
  ufw allow 443/tcp
fi

echo
echo "Pronto. Relay em 127.0.0.1:$RELAY_PORT -> $(sed -n 's/^MILLENIUM_TARGET=//p' "$ENV_FILE")"
[ -n "$CADDY_BIND" ] && echo "Caddy escutando 80/443 só em $CADDY_BIND"
echo "Token do relay (valor do secret MILLENIUM_RELAY_TOKEN no Supabase): em $ENV_FILE"
echo "  sudo sed -n 's/^RELAY_TOKEN=//p' $ENV_FILE"
echo
echo "IP de saída desta instância (tem que ser o Static IP — é o que a TI libera):"
curl -4 -s https://checkip.amazonaws.com || echo "(não consegui consultar)"
echo
echo "Smoke test local: curl -s http://127.0.0.1:$RELAY_PORT/healthz   (esperado: {\"ok\":true})"
echo "Smoke test público (após DNS + firewall): curl https://$DOMAIN/healthz"
