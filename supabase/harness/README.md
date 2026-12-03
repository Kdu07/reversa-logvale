# Harness local (Postgres + worker)

Testes do fluxo Forever e da integração Millenium sem Supabase e sem
produção: nada aqui toca no banco real nem no ERP real.

`bootstrap.sql` emula o mínimo do Supabase (roles `anon`/`authenticated`/
`service_role`, `auth.uid()` lendo `request.jwt.claim.sub`, `storage.*`,
`cron.schedule`). `migrate.sh <banco>` cria o banco do zero e aplica **todas**
as migrations, cada arquivo numa transação (como o `db push`), sem as linhas
`create extension` de pg_cron e pg_net, que não existem na imagem oficial.

No Git Bash do Windows, prefixe os comandos `docker` com `MSYS_NO_PATHCONV=1`.

## 1. Cenários SQL (`tests.sql`)

Estágios, trigger da carência e da troca de chave, piloto, trava da emissão
(`millenium_claim_issue`), RLS do cliente/operador/gerente, jobs de 72h/48h,
dashboards e saúde da integração.

```bash
docker run -d --name forever-pg -e POSTGRES_PASSWORD=pg \
  -v "$PWD/supabase/migrations:/migs:ro" -v "$PWD/supabase/harness:/h:ro" postgres:16-alpine
docker exec forever-pg sh /h/run.sh      # banco novo a cada execução
docker rm -f forever-pg
```

Cada cenário imprime `ok  <nome>`; o primeiro que falhar para a execução com
`FALHOU <nome>: obtido=… esperado=…`.

## 2. Worker ponta a ponta (`worker/e2e.mjs`)

Roda a Edge Function `millenium-return-invoice` **de verdade** (`index.ts` +
`_shared/millenium.ts`, no Node 24 com um shim do Deno) contra:

- Postgres com todas as migrations + PostgREST (o mesmo que o Supabase usa);
- o relay real (`infra/millenium-relay/relay.js`, dentro do processo);
- um ERP Millenium falso (GET com body e POST; a NF emitida só aparece na run
  seguinte, como no ERP);
- um gateway que junta `/rest/v1` e um storage em memória.

Precisa do Node 24 (executa TypeScript direto) e do `npm install` feito. A
credencial do ERP no teste é falsa.

```bash
docker network create forever-net
docker run -d --name forever-pg --network forever-net -e POSTGRES_PASSWORD=pg \
  -v "$PWD/supabase/migrations:/migs:ro" -v "$PWD/supabase/harness:/h:ro" postgres:16-alpine
docker exec forever-pg sh /h/migrate.sh w
docker run -d --name forever-rest --network forever-net -p 54331:3000 \
  -e PGRST_DB_URI=postgres://postgres:pg@forever-pg:5432/w \
  -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon \
  -e PGRST_JWT_SECRET=harness-jwt-secret-com-mais-de-32-caracteres \
  postgrest/postgrest:v12.2.3
node supabase/harness/worker/e2e.mjs     # VERBOSE=1 mostra os logs do worker

docker rm -f forever-pg forever-rest && docker network rm forever-net
```

Para repetir, recrie o banco (`docker exec forever-pg sh /h/migrate.sh w`) e
reinicie o PostgREST (`docker restart forever-rest`), que guarda o cache do
schema. Usa as portas 54330 (gateway), 54331 (PostgREST), 54340 (ERP) e 54350
(relay). Termina com `TODOS OS CENÁRIOS DO WORKER PASSARAM` (exit 0) ou com a
lista do que falhou e os logs do worker (exit 1).
