# Jobs Automáticos — Logvale

## Visão Geral

| Job | Frequência | Implementação |
|---|---|---|
| `auto-decision-job` | A cada hora | SQL puro via pg_cron |
| `warning-email-job` | A cada hora | Edge Function + pg_cron |
| `photo-cleanup-job` | Diário (02:00 UTC) | Edge Function + pg_cron |
| `millenium-return-invoice-job` | A cada 10 min | Edge Function + pg_cron (via relay de IP fixo — `docs/MILLENIUM.md`) |

---

## 1. auto-decision-job

Definido em `supabase/migrations/000_schema.sql` e criado automaticamente pelo `supabase db push`. Roda diretamente em SQL — nenhuma edge function necessária.

Lógica: atualiza returns com `status = 'awaiting_decision'` e `coalesce(decision_deadline_from, received_at) < now() - 72h` para `decided` com `decision = 'store_for_handling'` e `decided_by_type = 'auto'`.

Exceção (migration `020`): devoluções de depositantes com `depositors.no_decision_deadline = true` (hoje só a Blackskull) nunca são auto-decididas nem recebem o aviso de 48h — não há prazo.

Exceção (migration `030`, fluxo Forever): devoluções em que `is_forever_flow(depositor_id, received_at)` é verdadeiro — integração ligada em `millenium_settings`, depositante Forever e recebidas a partir da virada (`since`) — também ficam fora do job de 72h e da view `returns_needing_warning` (aviso de 48h): quem decide é o operador, depois que a NF de devolução fica pronta (`/operador/forever`). As recebidas antes da virada seguem no fluxo do cliente, com prazo.

---

## 2. Deploy das Edge Functions

> **Status:** As Edge Functions `warning-email` e `photo-cleanup` estão implementadas em `supabase/functions/` (`warning-email/index.ts` e `photo-cleanup/index.ts`). Siga os passos abaixo para fazer o deploy em produção.

### Pré-requisitos

```bash
npm install -g supabase
supabase login
supabase link --project-ref <PROJECT_REF>
```

### Deploy

```bash
supabase functions deploy warning-email
supabase functions deploy photo-cleanup
supabase functions deploy millenium-return-invoice
```

### Configurar Secrets

```bash
supabase secrets set \
  GMAIL_OAUTH_USER=cadu@logvale.com.br \
  GOOGLE_SA_CLIENT_ID=<Unique ID numérico da service account> \
  GOOGLE_SA_PRIVATE_KEY="$(cat sa-key.pem)" \
  MAIL_FROM=cadu@logvale.com.br \
  NEXT_PUBLIC_APP_URL=https://logvale.com.br
```

> **Senha de app (opcional, tem prioridade):** com os secrets `SMTP_USER` + `SMTP_PASS` definidos, o `warning-email` envia por SMTP (`SMTP_HOST`, padrão `smtp.gmail.com`, sempre na porta **465** — o Supabase bloqueia 25 e 587 nas Edge Functions) em vez da service account. Use para uma caixa fora do Workspace (ex.: `@gmail.com` pessoal) e defina `MAIL_FROM` = `SMTP_USER`. Login recusado → **500** `smtp_auth`.
>
> Sem senha de app, o `warning-email` envia pela **Gmail API REST** usando OAuth2 / Service Account (Domain-Wide Delegation): gera o token via JWT bearer (assinado com `GOOGLE_SA_PRIVATE_KEY`) e impersona `GMAIL_OAUTH_USER`. O issuer do JWT aceita o Unique ID (`GOOGLE_SA_CLIENT_ID`) ou o `GOOGLE_SA_CLIENT_EMAIL` — basta definir um deles. Garanta que a `private_key` mantenha as quebras de linha (use a chave do JSON da service account).
>
> **Escopo OAuth:** a função pede `https://mail.google.com/` — o mesmo escopo que o Nodemailer do app usa e o único liberado para o client ID na *Domain-Wide Delegation* do Google Admin. Pedir um escopo fora dessa lista (ex.: `gmail.send`) faz o Google responder **403 "Requested client not authorized"** e nenhum aviso sai — foi o que aconteceu de jun/2026 a nov/2026. A função responde **500** (`oauth_token`, `smtp_auth` ou `{"sent":N,"failed":M}`) quando algo falha; confira em `select status_code, content from net._http_response order by created desc` (retenção ~6h).

> As variáveis `SUPABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY` são injetadas automaticamente pelo runtime Supabase.

A `millenium-return-invoice` lê a configuração da tabela **`millenium_settings`** (ligada, depositante, data de virada, carência, teto de tentativas, piloto — ver `docs/MILLENIUM.md`) e tem só os secrets do relay de IP fixo e da credencial do ERP. **Com `millenium_settings.active = false` (o padrão) a function responde `{"disabled":true}` e não faz nada** — pode ser deployada antes do go-live sem risco. Com `MILLENIUM_DRY_RUN=1` ela roda em ensaio (só GET no ERP, nada gravado nas devoluções) mesmo desligada, desde que depositante e virada estejam preenchidos. Cada execução grava uma linha em `millenium_runs` (o app avisa "integração parada" a partir delas). Ela só aceita a chamada com `Authorization: Bearer <SERVICE_ROLE_KEY>` (responde **401** a qualquer outra, inclusive à anon key, que o `verify_jwt` sozinho deixaria passar). Em projetos com as chaves novas de API (como o de produção), a `SUPABASE_SERVICE_ROLE_KEY` injetada na function **não** é a service_role JWT que o cron manda do Vault (`cron_service_role_key`): por isso o secret `MILLENIUM_CRON_KEY` guarda essa mesma JWT, e a function aceita qualquer uma das duas.

```bash
supabase secrets set \
  MILLENIUM_RELAY_URL=https://relay.<dominio> \
  MILLENIUM_RELAY_TOKEN=<token gerado pelo setup.sh no Lightsail> \
  MILLENIUM_BASIC_AUTH=<base64 de usuario:senha do ERP> \n  MILLENIUM_CRON_KEY=<service_role JWT, a mesma do Vault cron_service_role_key>
# opcional, só no ensaio:
supabase secrets set MILLENIUM_DRY_RUN=1
```

---

## 3. Agendar via pg_cron

Execute no **SQL Editor** do Supabase (substitua `<PROJECT_REF>` e `<SERVICE_ROLE_KEY>`):

```sql
-- warning-email: a cada hora
SELECT cron.schedule(
  'warning-email-job',
  '0 * * * *',
  $$
    SELECT net.http_post(
      url     := 'https://<PROJECT_REF>.supabase.co/functions/v1/warning-email',
      headers := '{"Content-Type":"application/json","Authorization":"Bearer <SERVICE_ROLE_KEY>"}'::jsonb,
      body    := '{}'::jsonb
    );
  $$
);

-- photo-cleanup: diariamente às 02:00 UTC
SELECT cron.schedule(
  'photo-cleanup-job',
  '0 2 * * *',
  $$
    SELECT net.http_post(
      url     := 'https://<PROJECT_REF>.supabase.co/functions/v1/photo-cleanup',
      headers := '{"Content-Type":"application/json","Authorization":"Bearer <SERVICE_ROLE_KEY>"}'::jsonb,
      body    := '{}'::jsonb
    );
  $$
);

-- millenium-return-invoice: a cada 10 minutos (o polling do XML acontece
-- entre execuções — ver docs/MILLENIUM.md)
SELECT cron.schedule(
  'millenium-return-invoice-job',
  '*/10 * * * *',
  $$
    SELECT net.http_post(
      url     := 'https://<PROJECT_REF>.supabase.co/functions/v1/millenium-return-invoice',
      headers := '{"Content-Type":"application/json","Authorization":"Bearer <SERVICE_ROLE_KEY>"}'::jsonb,
      body    := '{}'::jsonb,
      -- a run leva até ~2 min e 10 s (uma emissão pode esperar ~100 s pelo
      -- ERP); o padrão do pg_net (5 s) registraria timeout em
      -- net._http_response a cada execução
      timeout_milliseconds := 150000
    );
  $$
);
```

> O `PROJECT_REF` está na URL do seu projeto Supabase: `https://supabase.com/dashboard/project/<PROJECT_REF>`.  
> O `SERVICE_ROLE_KEY` está em: Settings → API → `service_role` secret.

---

## 4. Verificar Jobs Ativos

```sql
-- Listar jobs agendados
SELECT jobname, schedule, command FROM cron.job;

-- Ver histórico de execuções
SELECT jobname, start_time, status, return_message
FROM cron.job_run_details
ORDER BY start_time DESC
LIMIT 20;
```

---

## 5. Monitorar Logs das Edge Functions

- Supabase Dashboard → **Edge Functions** → selecione a função → **Logs**
- Logs estruturados com prefixo `[warning-email]`, `[photo-cleanup]` e `[millenium]` para filtragem fácil

---

## 6. Testar Manualmente

```bash
# warning-email
curl -X POST \
  https://<PROJECT_REF>.supabase.co/functions/v1/warning-email \
  -H "Authorization: Bearer <SERVICE_ROLE_KEY>" \
  -H "Content-Type: application/json"

# photo-cleanup
curl -X POST \
  https://<PROJECT_REF>.supabase.co/functions/v1/photo-cleanup \
  -H "Authorization: Bearer <SERVICE_ROLE_KEY>" \
  -H "Content-Type: application/json"

# millenium-return-invoice (responde {"disabled":true} enquanto millenium_settings.active = false, fora do ensaio)
curl -X POST \
  https://<PROJECT_REF>.supabase.co/functions/v1/millenium-return-invoice \
  -H "Authorization: Bearer <SERVICE_ROLE_KEY>" \
  -H "Content-Type: application/json"
```

---

## 7. Remover Job (se necessário)

```sql
SELECT cron.unschedule('warning-email-job');
SELECT cron.unschedule('photo-cleanup-job');
SELECT cron.unschedule('millenium-return-invoice-job');
```
