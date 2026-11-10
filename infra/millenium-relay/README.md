# Relay Millenium — VPS Oracle (IP fixo)

Relay HTTP fino que dá à integração Millenium (Forever Liss) um **IP de saída
fixo e allowlistado** — a TI da Forever Liss só aceita consultas de IPs
liberados, e nem Vercel nem Supabase têm IP de saída fixo. A visão completa
(arquitetura, secrets, go-live) está em [`docs/MILLENIUM.md`](../../docs/MILLENIUM.md).

## Arquivos

| Arquivo | Papel |
|---|---|
| `relay.js` | Servidor Node (zero deps): `POST /forward` autenticado → reexecuta no ERP (inclusive GET com body) |
| `Caddyfile` | TLS automático; `RELAY_DOMAIN` é substituído pelo `setup.sh` |
| `millenium-relay.service` | Unit systemd (restart automático, hardening básico) |
| `setup.sh` | Provisiona tudo num Ubuntu 22.04/24.04 (Node, Caddy, serviço, iptables) |

## Provisionamento (resumo — detalhes no docs/MILLENIUM.md)

1. VM Oracle Always Free (Ubuntu 24.04) com **Reserved Public IP**.
2. Security List/NSG: ingress TCP **80 + 443**.
3. DNS: `A relay.<domínio>` → IP reservado.
4. Na VM:

   ```bash
   scp -r infra/millenium-relay ubuntu@<IP>:~ && ssh ubuntu@<IP>
   cd millenium-relay && chmod +x setup.sh
   sudo ./setup.sh relay.<domínio>
   ```

   O token impresso no final vira o secret `MILLENIUM_RELAY_TOKEN` no Supabase.
5. Smoke test: `curl https://relay.<domínio>/healthz` → `{"ok":true}`.
   Um `/forward` responderá `502 upstream_unreachable` até a TI liberar o IP.
6. Enviar o **IP reservado** à TI da Forever Liss.

## Contrato do `/forward`

```
POST /forward
X-Relay-Token:   <RELAY_TOKEN>
X-Target-Method: GET | POST
X-Target-Path:   /api/MILLENIUM!TRQ_FACIL...   (prefixo obrigatório)
Authorization:   Basic <credencial do ERP — repassada, não fica no VPS>
Content-Type:    application/json

{"IDNFE":"<chave de acesso>"}
```

Respostas: o status/corpo do ERP como vieram; `401` token inválido; `400`
método/path fora do contrato; **`502 {"error":"upstream_unreachable"}` é
reservado para "não alcancei o ERP"** — a Edge Function usa isso para saber que
o POST de emissão não chegou (e pode repetir sem risco de duplicar NF).
