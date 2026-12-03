# Harness SQL (Postgres local)

Aplica **todas** as migrations num Postgres puro (Docker, sem Supabase) e roda
os cenários do fluxo Forever (`tests.sql`: estágios, trigger da carência,
piloto, RLS do cliente/operador/gerente, jobs de 72h/48h, dashboards e saúde
da integração). Nada aqui toca em produção.

`bootstrap.sql` emula o mínimo do Supabase (roles `anon`/`authenticated`/
`service_role`, `auth.uid()` lendo `request.jwt.claim.sub`, `storage.*`,
`cron.schedule`); `run.sh` remove as linhas `create extension` de pg_cron e
pg_net, que não existem na imagem oficial.

```bash
docker run -d --name forever-pg -e POSTGRES_PASSWORD=pg \
  -v "$PWD/supabase/migrations:/migs:ro" -v "$PWD/supabase/harness:/h:ro" postgres:16-alpine
docker exec forever-pg sh /h/run.sh      # banco novo a cada execução
docker rm -f forever-pg
```

No Git Bash do Windows, prefixe os comandos `docker` com `MSYS_NO_PATHCONV=1`.
Cada cenário imprime `ok  <nome>`; o primeiro que falhar para a execução com
`FALHOU <nome>: obtido=… esperado=…`.
