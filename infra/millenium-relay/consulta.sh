#!/usr/bin/env bash
# Consulta SÓ DE LEITURA no ERP Millenium pelo relay desta instância — o GET
# CONSULTAXMLDEV não emite nada nem mexe no app. Serve para conferir, antes do
# go-live, como o ERP responde a uma chave COM e SEM NF de devolução
# (docs/MILLENIUM.md, "Go-live"). A emissão (DEVOLUCAOINTEGRAL) não é exposta aqui.
#
#   ./consulta.sh <chave de acesso de 44 dígitos>
#
# Pede o base64 de "usuario:senha" do ERP sem ecoar na tela; o token do relay é
# lido de /etc/millenium-relay.env (precisa de sudo).
set -euo pipefail
KEY="${1:?Uso: ./consulta.sh <chave de acesso de 44 dígitos>}"
[[ "$KEY" =~ ^[0-9]{44}$ ]] || { echo "A chave precisa ter 44 dígitos."; exit 1; }
ENV_FILE=/etc/millenium-relay.env
# RELAY_TOKEN/PORT podem vir do ambiente (testes); senão, do env do relay
TOKEN="${RELAY_TOKEN:-$(sudo sed -n 's/^RELAY_TOKEN=//p' "$ENV_FILE")}"
PORT="${PORT:-$(sudo sed -n 's/^PORT=//p' "$ENV_FILE")}"
if [ -z "${ERP_BASIC:-}" ]; then
  read -rsp "Base64 de usuario:senha do ERP (não aparece): " ERP_BASIC; echo
fi
BODY="$(mktemp)"; HDRS="$(mktemp)"; trap 'rm -f "$BODY" "$HDRS"' EXIT
CODE="$(curl -s -o "$BODY" -D "$HDRS" -w '%{http_code}' -X POST "http://127.0.0.1:${PORT:-8787}/forward"   -H "X-Relay-Token: $TOKEN" -H 'X-Target-Method: GET'   -H 'X-Target-Path: /api/MILLENIUM!TRQ_FACIL.MOVIMENTACAO.CONSULTAXMLDEV'   -H "Authorization: Basic $ERP_BASIC" -H 'Content-Type: application/json'   -d "{\"IDNFE\":\"$KEY\"}")"
RELAY_ERR="$(tr -d '' < "$HDRS" | awk 'tolower($1)=="x-relay-error:" {print $2}')"
echo "HTTP $CODE${RELAY_ERR:+  (erro do relay: $RELAY_ERR — não chegou a ser uma resposta do ERP)}"
echo "Corpo (primeiros 600 caracteres):"
head -c 600 "$BODY"; echo
if grep -q '<infNFe' "$BODY"; then
  echo "→ Veio NF-e. finNFe / cStat / refNFe:"
  grep -o '<finNFe>[^<]*</finNFe>\|<cStat>[^<]*</cStat>\|<refNFe>[^<]*</refNFe>' "$BODY" | sort -u
elif [ -z "$RELAY_ERR" ] && [ "${CODE:0:1}" = "2" ]; then
  echo "→ 2xx sem NF-e: é o \"não existe\" que o worker espera; ele emitiria para esta chave (após a carência)."
else
  echo "→ Erro sem NF-e: com essa resposta o worker NUNCA emitiria — avisar antes do go-live."
fi
