#!/bin/sh
# Cenários SQL do fluxo Forever num banco novo (ver README.md)
set -e
sh /h/migrate.sh t
psql -U postgres -d t -f /h/tests.sql 2>&1 | sed 's/^psql:\/h\/tests.sql:[0-9]*: //' | grep "ok  \|FALHOU\|ERROR\|PASSARAM"
