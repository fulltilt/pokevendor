#!/usr/bin/env bash
# Export card reference data (Card, CardEmbedding, CardHash) into a portable dump for merge-card-data.sh.
# Sales data (inventory, deals, locations, price history) is not included.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

BACKUP_DIR="${BACKUP_DIR:-$ROOT_DIR/backups}"
DB_SERVICE="${DB_SERVICE:-db}"
DB_USER="${DB_USER:-pokevendor}"
DB_NAME="${DB_NAME:-pokevendor}"

mkdir -p "$BACKUP_DIR"
OUT_FILE="$BACKUP_DIR/card-data-$(date +%Y%m%d-%H%M%S).sql.gz"

psql_exec() {
  docker compose exec -T "$DB_SERVICE" psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" "$@"
}

echo "Staging card tables in schema card_export..."
psql_exec -q <<'SQL'
DROP SCHEMA IF EXISTS card_export CASCADE;
CREATE SCHEMA card_export;
CREATE TABLE card_export."Card" AS
  SELECT id, data, "tcgPlayerId", "tcgPlayerGroupId", embedding FROM public."Card";
CREATE TABLE card_export."CardEmbedding" AS
  SELECT id, "cardId", source, variant, embedding, "createdAt" FROM public."CardEmbedding";
CREATE TABLE card_export."CardHash" AS
  SELECT id, "cardId", algorithm, hash, variant, "createdAt" FROM public."CardHash";
SQL

echo "Dumping to $OUT_FILE..."
docker compose exec -T "$DB_SERVICE" pg_dump -U "$DB_USER" -d "$DB_NAME" -n card_export --no-owner \
  | gzip > "$OUT_FILE"

psql_exec -q -c "DROP SCHEMA card_export CASCADE;"

psql_exec -At -c "SELECT 'Cards: ' || count(*) || ', with TCGPlayer id: ' || count(\"tcgPlayerId\") FROM public.\"Card\";"
echo "Export complete: $OUT_FILE"
echo "Copy it to the main machine and run: npm run db:merge-cards -- <file>"
