#!/usr/bin/env bash
# End-to-end test of `npm run backup:verify -- restore` with real Supabase CLI dumps.
# Starts two disposable local stacks, uses synthetic data only, and removes both at the end.
# Usage: bash tests/backup/restore-real-dump.sh [empty workspace folder under /tmp]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

fail() { echo "FAIL: $*" >&2; exit 1; }
for tool in supabase docker psql npm python3; do
  command -v "$tool" >/dev/null || fail "$tool is not installed"
done
docker info >/dev/null 2>&1 || fail "Docker is not running"
test -d node_modules || fail "run npm ci first"

unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGSERVICE PGPASSFILE PGOPTIONS
export PGPASSWORD=postgres PGCONNECT_TIMEOUT=5

given_workspace="${1:-}"
workspace="$(realpath "${given_workspace:-$(mktemp -d)}")"
source_dir="$workspace/source"
blank_dir="$workspace/blank"
dumps="$workspace/dumps"
tool_dir="$workspace/tool"
mkdir -p "$source_dir" "$blank_dir" "$dumps" "$tool_dir"

cleanup() {
  status=$?
  trap - EXIT
  for dir in "$source_dir" "$blank_dir"; do
    supabase --workdir "$dir" stop --no-backup >/dev/null 2>&1 || echo "Could not stop the stack in $dir" >&2
  done
  rm -rf "$dumps"
  # A workspace passed in belongs to the caller, whose own clean-up still needs the config files.
  [[ -n "$given_workspace" ]] || rm -rf "$workspace"
  exit "$status"
}
trap cleanup EXIT

echo "== Versions"
echo "Supabase CLI $(supabase --version)"
psql --version

echo "== Start the DineOS stack and a blank stack"
cp -a supabase "$source_dir/supabase"
# The CLI prefers config.jsonc when both exist, and 3.8 renamed [inbucket]. See rls-local.yml.
rm -f "$source_dir/supabase/config.jsonc"
sed -i 's/^\[inbucket\]$/[local_smtp]/' "$source_dir/supabase/config.toml"
bash tests/rls/prepare-local-migrations.sh "$source_dir" >/dev/null
supabase init --workdir "$blank_dir" </dev/null >/dev/null 2>&1 || fail "supabase init failed"

read -r source_port blank_port < <(python3 -c '
import socket
a, b = socket.socket(), socket.socket()
a.bind(("0.0.0.0", 0)); b.bind(("0.0.0.0", 0))
print(a.getsockname()[1], b.getsockname()[1])')
# Unique names and ports, so no other local stack is touched. `supabase init` writes config.jsonc.
source_config="$source_dir/supabase/config.toml"
blank_config="$blank_dir/supabase/config.jsonc"
sed -i -e "s/^project_id = .*/project_id = \"backup-source-$$\"/" -e "s/^port = 54322$/port = $source_port/" "$source_config"
sed -i -e "s/\"project_id\": \"blank\"/\"project_id\": \"backup-blank-$$\"/" -e "s/\"port\": 54322,/\"port\": $blank_port,/" "$blank_config"
grep -q "backup-source-$$" "$source_config" && grep -qx "port = $source_port" "$source_config" \
  && grep -q "backup-blank-$$" "$blank_config" && grep -q "\"port\": $blank_port," "$blank_config" \
  || fail "could not set the project names and ports"

supabase --workdir "$source_dir" db start >"$workspace/source.log" 2>&1 & source_pid=$!
supabase --workdir "$blank_dir" db start >"$workspace/blank.log" 2>&1 & blank_pid=$!
wait "$source_pid" || { cat "$workspace/source.log" >&2; fail "the DineOS stack did not start"; }
wait "$blank_pid" || { cat "$workspace/blank.log" >&2; fail "the blank stack did not start"; }

sql() { # port, then psql arguments
  local port="$1"; shift
  psql -X -q -w -A -t -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$port" -U postgres -d postgres "$@"
}
sql "$blank_port" -c '\restrict probe' || fail "psql is too old: it does not support \\restrict"

echo "== Add synthetic rows"
sql "$source_port" <<'SQL'
INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
VALUES ('f1111111-1111-4111-8111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
  'synthetic@example.invalid', '', now(), now(), now());
INSERT INTO public.profiles (id, full_name)
VALUES ('f1111111-1111-4111-8111-111111111111', 'Synthetic Customer') ON CONFLICT DO NOTHING;
INSERT INTO public.orders (id, restaurant_id, order_number, status, subtotal_paise, tax_amount_paise, total_amount_paise, special_instructions)
SELECT 'f0000000-0000-4000-8000-000000000008', id, 99001, 'ACCEPTED', 40000, 2000, 42000,
  E'\\connect evil\n\\! touch evil\n\\.\n\\restrict evil' FROM public.restaurants LIMIT 1;
INSERT INTO public.order_items (restaurant_id, order_id, menu_item_id, item_name_snapshot, quantity, unit_price_snapshot_paise, total_price_paise)
SELECT restaurant_id, 'f0000000-0000-4000-8000-000000000008', id, 'Synthetic Pizza', 2, 20000, 40000
FROM public.menu_items WHERE is_available LIMIT 1;
INSERT INTO public.payments (restaurant_id, order_id, amount_paise, method, idempotency_key)
SELECT id, 'f0000000-0000-4000-8000-000000000008', 42000, 'CASH', 'synthetic-payment' FROM public.restaurants LIMIT 1;
SQL

echo "== Create the dumps with the commands from the Supabase backup guide"
dump() { # file, then flags
  local file="$1"; shift
  echo "+ supabase db dump --local -f $file $*"
  supabase --workdir "$source_dir" db dump --local -f "$dumps/$file" "$@" >/dev/null 2>"$workspace/dump.log" \
    || { cat "$workspace/dump.log" >&2; fail "could not create $file"; }
  test -s "$dumps/$file" || fail "$file is empty"
}
dump roles.sql --role-only
dump schema.sql
dump data.sql --use-copy --data-only -x storage.buckets_vectors -x storage.vector_indexes
grep -E '^-- Dumped (from|by)' "$dumps/data.sql" || fail "data.sql does not name its pg_dump version"
for file in roles.sql schema.sql data.sql; do
  echo "-- \\restrict and \\unrestrict lines in $file:"
  grep -nE '^(-- *)?\\(un)?restrict( |$)' "$dumps/$file" || echo "(none)"
done

# Run the tool from a copy, so test runs never reach a real report file or .env.local.
cp -r package.json scripts "$tool_dir/"
ln -s "$PWD/node_modules" "$tool_dir/node_modules"
restore() { # roles, schema, data: sets $output and $code
  code=0
  output="$(cd "$tool_dir" && BACKUP_RESTORE_ALLOW_LOAD=true BACKUP_RESTORE_DB_PORT="$blank_port" \
    npm run -s backup:verify -- restore --roles "$1" --schema "$2" --data "$3" 2>&1)" || code=$?
}

echo "== Dumps with an added psql command must be refused, and leave the database empty"
# shellcheck disable=SC2016
commands=('\connect postgresql://postgres@127.0.0.1:1/postgres' '\! touch "$EVIL_FILE"' '\restrict live')
export EVIL_FILE="$workspace/evil"
for command in "${commands[@]}"; do
  for name in roles schema data; do
    declare -A files=([roles]="$dumps/roles.sql" [schema]="$dumps/schema.sql" [data]="$dumps/data.sql")
    { cat "${files[$name]}"; printf '\n%s\n' "$command"; } >"$dumps/changed.sql"
    files[$name]="$dumps/changed.sql"
    restore "${files[roles]}" "${files[schema]}" "${files[data]}"
    [[ "$code" == 1 && "$output" == *DUMP_HAS_PSQL_COMMAND* ]] \
      || { echo "$output" >&2; fail "$name.sql with '$command' gave exit $code, not DUMP_HAS_PSQL_COMMAND"; }
    test ! -e "$EVIL_FILE" || fail "$name.sql ran a shell command"
    left="$(sql "$blank_port" -c "SELECT (SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')) + (SELECT count(*) FROM auth.users)")"
    [[ "$left" == 0 ]] || fail "$name.sql with '$command' left $left tables or users behind"
    echo "ok: $name.sql with '${command%% *}' refused, database empty"
  done
done

echo "== The unchanged real dumps must load"
echo "+ npm run backup:verify -- restore --roles roles.sql --schema schema.sql --data data.sql"
restore "$dumps/roles.sql" "$dumps/schema.sql" "$dumps/data.sql"
echo "$output"
echo "exit $code"
[[ "$code" == 0 ]] || fail "the real dumps did not load"

for table in auth.users public.profiles public.restaurants public.menu_items public.orders public.order_items public.payments; do
  query="SELECT count(*) || ' rows, md5 ' || md5(string_agg(t::text, E'\n' ORDER BY t.id)) FROM $table t"
  expected="$(sql "$source_port" -c "$query")"
  actual="$(sql "$blank_port" -c "$query")"
  [[ -n "$expected" && "$actual" == "$expected" ]] || fail "$table differs: '$expected' became '$actual'"
  echo "ok: $table is identical ($actual)"
done
note="$(sql "$blank_port" -c "SELECT special_instructions FROM public.orders WHERE order_number = 99001")"
[[ "$note" == $'\\connect evil\n\\! touch evil\n\\.\n\\restrict evil' ]] || fail "the text with psql commands changed"
echo "ok: text with \\connect, \\!, \\. and \\restrict loaded unchanged"
echo "PASS: real Supabase CLI dumps restore"
