#!/usr/bin/env bash
# Disposable local cluster. No network listener, inherited connection string or reused database.
set -euo pipefail
cd "$(dirname "$0")/../.."
for tool in initdb pg_ctl pg_dump pg_restore createdb psql node; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 2; }
done
unset PGSERVICE PGHOSTADDR PGDATABASE PGOPTIONS PGPASSWORD DATABASE_URL
umask 077
work="$(mktemp -d /tmp/sims2qa-XXXXXXXX)"
export PGHOST="$work" PGPORT=55793 PGUSER=sims_test
cleanup() {
  if [[ -f "$work/db/postmaster.pid" ]]; then
    pg_ctl -D "$work/db" -m fast -w stop || return 1
  fi
  [[ "$work" == /tmp/sims2qa-???????? ]] && rm -rf -- "$work"
}
trap cleanup EXIT
initdb -D "$work/db" --auth-local=trust --auth-host=reject -U "$PGUSER" -E UTF8 --locale=C >"$work/init.log"
pg_ctl -D "$work/db" -l "$work/pg.log" -o "-p $PGPORT -k $work -h ''" -w start
createdb smartqr_test
SMARTQR_TEST_SOCKET="$work" node --test tests/mediaQrSmart.test.js
for script in inventory recovery; do
  psql -X -v ON_ERROR_STOP=1 -d smartqr_test -f "docs/smartqr/contract/$script.sql" > "$work/$script.log"
  echo "$script.sql ran read-only"
done
