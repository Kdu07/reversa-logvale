# Relay Millenium — AWS Lightsail (IP fixo)

Relay HTTP fino que dá à integração Millenium (Forever Liss) um **IP de saída
fixo e allowlistado** — a TI da Forever Liss só aceita consultas de IPs
liberados, e nem Vercel nem Supabase têm IP de saída fixo. A visão completa
(arquitetura, secrets, go-live) está em [`docs/MILLENIUM.md`](../../docs/MILLENIUM.md).

## Arquivos

| Arquivo | Papel |
|---|---|
| `relay.js` | Servidor Node (zero deps): `POST /forward` autenticado → reexecuta no ERP (inclusive GET com body) |
| `Caddyfile` | Bloco do site com TLS automático; `RELAY_DOMAIN` é substituído pelo `setup.sh` |
| `millenium-relay.service` | Unit systemd (restart automático, hardening básico) |
| `setup.sh` | Provisiona num Ubuntu 22.04/24.04 (Node, Caddy, serviço) sem atropelar o que já roda na instância |

Os arquivos desta pasta são versionados com fim de linha **LF**
(`.gitattributes`) — com CRLF o `bash` do Linux quebra no `setup.sh`.

## Provisionamento (resumo — detalhes no docs/MILLENIUM.md)

1. **Static IP**: Lightsail → *Networking* → *Create static IP* → anexar à
   instância. É esse IP que a TI libera (grátis enquanto anexado).
2. **Firewall** da instância (*Networking* → *IPv4 Firewall*): HTTP **80** e
   HTTPS **443** (o 80 é para o desafio ACME do Let's Encrypt).
3. **DNS**: `A relay.<domínio>` → Static IP.
4. Na instância:

   ```bash
   scp -r infra/millenium-relay ubuntu@<STATIC_IP>:~ && ssh ubuntu@<STATIC_IP>
   cd millenium-relay && chmod +x setup.sh
   sudo ./setup.sh relay.<domínio> [http://<host-do-erp>:6017]
   ```

   O token fica em `/etc/millenium-relay.env` (modo 600, não é impresso) e vira
   o secret `MILLENIUM_RELAY_TOKEN` no Supabase; o script mostra o IP de saída
   (tem que ser o Static IP). Variáveis opcionais: `RELAY_PORT` (padrão 8787),
   `CADDY_BIND`, `SKIP_CADDY=1` — ver o cabeçalho do `setup.sh`.
5. Smoke test: `curl https://relay.<domínio>/healthz` → `{"ok":true}`.
   Um `/forward` responderá `502 upstream_unreachable` até a TI liberar o IP.

Para trocar o destino do ERP depois (ex.: a TI confirmou outro host):
`sudo ./setup.sh relay.<domínio> http://<novo-host>:6017` — o token é mantido.

## Servidor web já existente

O `setup.sh` convive com o que já roda na instância:

- **Caddy já instalado** (outros sites): o script não sobrescreve o
  `/etc/caddy/Caddyfile` — insere/atualiza só o bloco entre os marcadores
  `# >>> millenium-relay` / `# <<< millenium-relay` (com backup `.bak.<data>`)
  e valida a config antes do reload.
- **nginx/Apache em 80/443** (ex.: blueprints Bitnami): o script aborta.
  Configure o proxy no servidor existente e rode
  `sudo SKIP_CADDY=1 ./setup.sh relay.<domínio>` para instalar só o serviço.
  Exemplo nginx (certificado via `certbot --nginx -d relay.<domínio>`):

  ```nginx
  server {
      server_name relay.<domínio>;
      location / {
          proxy_pass http://127.0.0.1:8787;
          proxy_set_header Host $host;
          proxy_read_timeout 60s;
      }
      # listen 443 ssl; + certificados — adicionados pelo certbot
  }
  ```

- **80/443 ocupadas só numa interface** (ex.: `tailscale serve` na `:80` da
  `tailscale0`): o Caddy não consegue abrir `0.0.0.0:80`, então o script
  detecta e põe `bind <IP da interface principal>` no bloco do site — é para
  esse IP privado que o Lightsail encaminha o tráfego do Static IP.

O relay em si escuta só em `127.0.0.1:8787` (a 8080 costuma estar ocupada —
ex.: filebrowser), então não conflita com nada exposto.

## Contrato do `/forward`

```
POST /forward
X-Relay-Token:   <RELAY_TOKEN>
X-Target-Method: GET | POST
X-Target-Path:   /api/MILLENIUM!TRQ_FACIL...   (prefixo obrigatório)
Authorization:   Basic <credencial do ERP — repassada, não fica na instância>
Content-Type:    application/json

{"IDNFE":"<chave de acesso>"}
```

Respostas: o status/corpo do ERP como vieram; `401` token inválido; `400`
método/path fora do contrato; **`502 {"error":"upstream_unreachable"}` é
reservado para "não alcancei o ERP"** — a Edge Function usa isso para saber que
o POST de emissão não chegou (e pode repetir sem risco de duplicar NF).
