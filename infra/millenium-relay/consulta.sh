#!/usr/bin/env bash
# Consulta SÓ DE LEITURA no ERP Millenium pelo relay desta instância — o GET
# CONSULTAXMLDEV não emite nada nem mexe no app. Serve para conferir, antes do
# go-live, como o ERP responde a uma chave COM e SEM NF de devolução
# (docs/MILLENIUM.md, "Go-live"). A emissão (DEVOLUCAOINTEGRAL) não é exposta aqui.
#
#   ./consulta.sh <chave> [<chave> ...]
#
# Pede a senha do ERP uma vez, sem ecoar na tela, e monta o Basic aqui mesmo
# (nada fica em arquivo nem no histórico). Login: ERP_LOGIN (padrão: logvale).
# O token do relay é lido de /etc/millenium-relay.env (precisa de sudo).
# Para testes: RELAY_TOKEN, PORT e ERP_BASIC (base64 pronto) podem vir do ambiente.
set -euo pipefail
[ "$#" -ge 1 ] || { echo "Uso: ./consulta.sh <chave de 44 dígitos> [<chave> ...]"; exit 1; }
for KEY in "$@"; do
  [[ "$KEY" =~ ^[0-9]{44}$ ]] || { echo "Chave inválida (precisa ter 44 dígitos): $KEY"; exit 1; }
done
ENV_FILE=/etc/millenium-relay.env
TOKEN="${RELAY_TOKEN:-$(sudo sed -n 's/^RELAY_TOKEN=//p' "$ENV_FILE")}"
PORT="${PORT:-$(sudo sed -n 's/^PORT=//p' "$ENV_FILE")}"
if [ -z "${ERP_BASIC:-}" ]; then
  LOGIN="${ERP_LOGIN:-logvale}"
  read -rsp "Senha do ERP para o login '$LOGIN' (não aparece ao digitar): " ERP_PASS; echo
  ERP_BASIC="$(printf '%s:%s' "$LOGIN" "$ERP_PASS" | base64 -w0)"
  unset ERP_PASS
fi
PARSER="${PARSER:-$HOME/millenium-parser.js}"
BODY="$(mktemp)"; HDRS="$(mktemp)"; trap 'rm -f "$BODY" "$HDRS"' EXIT

for KEY in "$@"; do
  echo
  echo "=================== chave $KEY"
  CODE="$(curl -s -m 60 -o "$BODY" -D "$HDRS" -w '%{http_code}' -X POST "http://127.0.0.1:${PORT:-8787}/forward" \
    -H "X-Relay-Token: $TOKEN" -H 'X-Target-Method: GET' \
    -H 'X-Target-Path: /api/MILLENIUM!TRQ_FACIL.MOVIMENTACAO.CONSULTAXMLDEV' \
    -H "Authorization: Basic $ERP_BASIC" -H 'Content-Type: application/json' \
    -d "{\"IDNFE\":\"$KEY\"}" || true)"
  RELAY_ERR="$(tr -d '\r' < "$HDRS" | awk 'tolower($1)=="x-relay-error:" {print $2}')"
  echo "HTTP $CODE${RELAY_ERR:+  (erro do relay: $RELAY_ERR — não chegou a ser uma resposta do ERP)}"
  echo "Corpo (primeiros 300 caracteres):"
  head -c 300 "$BODY"; echo
  if grep -q 'infNFe' "$BODY"; then
    # O XML vem dentro de JSON (barras escapadas: <\/cStat>) — lê com JSON.parse,
    # como o worker, e aplica a mesma regra de aceite (finNFe 4, cStat 100/150,
    # refNFe = chave de origem). Só imprime metadados, nunca dados do destinatário.
    node -e '
      var fs = require("fs"), key = process.argv[2], raw = fs.readFileSync(process.argv[1], "utf8"), xmls = [];
      try { var j = JSON.parse(raw); (j.value || [j]).forEach(function (v) { if (v && typeof v.xml === "string") xmls.push(v.xml) }) }
      catch (e) { xmls.push(raw) }
      function tag(x, t) { var m = x.match(new RegExp("<" + t + ">([^<]*)</" + t + ">")); return m ? m[1] : "-" }
      function all(x, t) { var r = [], re = new RegExp("<" + t + ">([^<]*)</" + t + ">", "g"), m; while ((m = re.exec(x))) r.push(m[1]); return r }
      console.log("→ Veio NF-e. XMLs na resposta: " + xmls.length);
      xmls.forEach(function (x, i) {
        var id = (x.match(/<infNFe[^>]*Id="NFe(\d{44})"/) || [])[1] || "-";
        var fin = tag(x, "finNFe"), cstat = tag(x, "cStat"), refs = all(x, "refNFe");
        (x.match(/<DFeReferenciado\b[^>]*>[\s\S]*?<\/DFeReferenciado>/g) || []).forEach(function (b) {
          var k = all(b, "chaveAcesso")[0]; if (k && refs.indexOf(k) === -1) refs.push(k);
        });
        var ok = fin === "4" && (cstat === "100" || cstat === "150") && refs.indexOf(key) !== -1;
        console.log("  #" + (i + 1) + "  chave da NF " + id + "  nNF " + tag(x, "nNF") + "  emissão " + tag(x, "dhEmi"));
        console.log("      finNFe " + fin + "  cStat " + cstat + " (" + tag(x, "xMotivo") + ")  refNFe " + (refs.join(", ") || "-"));
        console.log("      " + (ok ? "OK: o worker GRAVARIA este XML (sem emitir nada)" : "o worker NÃO aceitaria este XML (finNFe/cStat/refNFe fora da regra)"));
        // Diagnóstico da referência à NF de origem (só documentos e nomes de tag)
        var nfrefs = x.match(/<NFref>[\s\S]*?<\/NFref>/g) || [];
        console.log("      NFref (" + nfrefs.length + "): " + (nfrefs.join(" ").slice(0, 400) || "nenhum"));
        var where = [], re = new RegExp("<(\\w+)[^>]*>[^<]*" + key, "g"), m;
        while ((m = re.exec(x))) where.push(m[1]);
        console.log("      chave de origem aparece em: " + (where.join(", ") || "lugar nenhum do XML"));
        var origNnf = String(parseInt(key.substr(25, 9), 10));
        ["infCpl", "infAdFisco", "xPed", "nPed"].forEach(function (t) {
          var v = all(x, t).join(" ");
          if (v) console.log("      <" + t + "> cita o nNF de origem (" + origNnf + ")? " + (new RegExp("(^|\\D)0*" + origNnf + "(\\D|$)").test(v) ? "sim" : "não"));
        });
      });
    ' "$BODY" "$KEY" || echo "→ (não consegui ler o corpo com node)"
  elif [ "$CODE" = "401" ] && [ -z "$RELAY_ERR" ]; then
    echo "→ O ERP recusou a credencial (login/senha errados)."
  elif [ -z "$RELAY_ERR" ] && [ "${CODE:0:1}" = "2" ]; then
    echo "→ 2xx sem NF-e: é o \"não existe\" que o worker espera; ele emitiria para esta chave (após a carência)."
  else
    echo "→ Erro sem NF-e: com essa resposta o worker NUNCA emitiria — avisar antes do go-live."
  fi
  # Veredito do parser REAL do worker (supabase/functions/_shared/millenium.ts
  # compilado para JS e copiado para ~/millenium-parser.js), sobre a resposta
  # real — o XML não sai do servidor. Opcional: sem o arquivo, pula.
  if [ -f "$PARSER" ] && [ -z "$RELAY_ERR" ] && [ "${CODE:0:1}" = "2" ]; then
    node -e '
      var m = require(process.argv[1]), raw = require("fs").readFileSync(process.argv[2], "utf8"), body;
      try { body = JSON.parse(raw) } catch (e) { body = raw }
      var r = m.parseConsultaResponse(body, process.argv[3]);
      if (r.kind === "found") console.log("→ PARSER DO WORKER: found — gravaria a NF " + r.meta.nnf + " (chave " + r.meta.invoiceKey + "); referências: " + r.meta.referencedKeys.join(", "));
      else if (r.kind === "absent") console.log("→ PARSER DO WORKER: absent — nenhuma NF; seguiria para a emissão (após a carência)");
      else console.log("→ PARSER DO WORKER: invalid — " + r.reason + " (não grava nem emite; fica pendente)");
    ' "$PARSER" "$BODY" "$KEY" || echo "→ (o parser do worker falhou ao rodar)"
  fi
done
