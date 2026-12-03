#!/bin/sh
# Banco novo do zero: bootstrap + migrations + cenários
set -e
psql -q -U postgres -d postgres -c "drop database if exists t" -c "create database t" >/dev/null
psql -q -U postgres -d t -v ON_ERROR_STOP=1 -f /h/bootstrap.sql >/dev/null
for f in $(ls /migs/*.sql | sort); do
  sed -e '/create extension if not exists "pg_cron";/d' -e '/create extension if not exists pg_net;/d' "$f" > /tmp/m.sql
  psql -q -U postgres -d t -v ON_ERROR_STOP=1 -1 -f /tmp/m.sql > /dev/null 2>&1 || { echo "FALHOU: $f"; exit 1; }
done
echo "migrations ok"
psql -U postgres -d t -f /h/tests.sql 2>&1 | sed 's/^psql:\/h\/tests.sql:[0-9]*: //' | grep "ok  \|FALHOU\|ERROR\|PASSARAM"
