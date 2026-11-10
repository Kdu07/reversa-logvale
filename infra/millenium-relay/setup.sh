#!/usr/bin/env bash
# Setup do relay Millenium num Ubuntu 22.04/24.04 (VPS Oracle Cloud Always Free).
# Idempotente — pode rodar de novo após atualizar o relay.js.
#
#   sudo ./setup.sh relay.seudominio.com.br
#
# Pré-requisitos fora deste script (ver README.md / docs/MILLENIUM.md):
# Reserved Public IP associado à VM, Security List com ingress TCP 80+443,
# DNS A do domínio apontando para o IP.
set -euo pipefail

DOMAIN="${1:?Uso: sudo ./setup.sh <dominio-do-relay>  (ex.: relay.logvale.com.br)}"
[ "$(id -u)" -eq 0 ] || { echo "Rode com sudo."; exit 1; }
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Instalando Node.js e Caddy"
apt-get update
apt-get install -y nodejs debian-keyring debian-archive-keyring apt-transport-https curl openssl
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update
  apt-get install -y caddy
fi

echo "==> Instalando o serviço do relay"
id -u millenium-relay &>/dev/null || useradd --system --no-create-home --shell /usr/sbin/nologin millenium-relay
install -d -m 755 /opt/millenium-relay
install -m 644 "$SCRIPT_DIR/relay.js" /opt/millenium-relay/relay.js

# Env só é criado na primeira execução — nunca sobrescreve um token existente
if [ ! -f /etc/millenium-relay.env ]; then
  cat > /etc/millenium-relay.env <<EOF
RELAY_TOKEN=$(openssl rand -hex 32)
MILLENIUM_TARGET=http://45.189.93.80:6017
PORT=8080
EOF
  chmod 600 /etc/millenium-relay.env
fi

install -m 644 "$SCRIPT_DIR/millenium-relay.service" /etc/systemd/system/millenium-relay.service
systemctl daemon-reload
systemctl enable --now millenium-relay
systemctl restart millenium-relay

echo "==> Configurando o Caddy para $DOMAIN"
sed "s/RELAY_DOMAIN/$DOMAIN/" "$SCRIPT_DIR/Caddyfile" > /etc/caddy/Caddyfile
systemctl enable --now caddy
systemctl reload caddy || systemctl restart caddy

echo "==> Abrindo 80/443 no iptables (imagens Oracle bloqueiam além da Security List)"
for port in 80 443; do
  iptables -C INPUT -m state --state NEW -p tcp --dport "$port" -j ACCEPT 2>/dev/null \
    || iptables -I INPUT 5 -m state --state NEW -p tcp --dport "$port" -j ACCEPT
done
command -v netfilter-persistent >/dev/null && netfilter-persistent save || true

echo
echo "Pronto. Token do relay (valor do secret MILLENIUM_RELAY_TOKEN no Supabase):"
grep '^RELAY_TOKEN=' /etc/millenium-relay.env
echo
echo "Smoke test: curl https://$DOMAIN/healthz   (esperado: {\"ok\":true})"
