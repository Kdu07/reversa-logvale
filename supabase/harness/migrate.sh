#!/bin/sh
# Cria o banco $1 do zero (bootstrap do Supabase mínimo + todas as migrations,
# cada arquivo numa transação, como o db push).
set -e
DB="${1:?uso: migrate.sh <banco>}"
psql -q -U postgres -d postgres -c "drop database if exists $DB with (force)" -c "create database $DB" >/dev/null
psql -q -U postgres -d "$DB" -v ON_ERROR_STOP=1 -f /h/bootstrap.sql >/dev/null
for f in $(ls /migs/*.sql | sort); do
  sed -e '/create extension if not exists "pg_cron";/d' -e '/create extension if not exists pg_net;/d' "$f" > /tmp/m.sql
  psql -q -U postgres -d "$DB" -v ON_ERROR_STOP=1 -1 -f /tmp/m.sql > /dev/null 2>/tmp/err || { echo "FALHOU: $f"; cat /tmp/err; exit 1; }
done
echo "migrations ok ($DB)"
