#!/usr/bin/env bash
# Merge a card-data export (from export-card-data.sh) into this database.
# Card data is upserted; inventory, deals, locations, sessions and price history are left untouched.
# Cards are never deleted: deleting a Card cascades to InventoryItem and PriceEntry.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

DB_SERVICE="${DB_SERVICE:-db}"
DB_USER="${DB_USER:-pokevendor}"
DB_NAME="${DB_NAME:-pokevendor}"

if [[ $# -ne 1 || ! -f "$1" ]]; then
  echo "Usage: $0 <card-data-export.sql.gz>" >&2
  exit 1
fi
EXPORT_FILE="$1"

psql_exec() {
  docker compose exec -T "$DB_SERVICE" psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" "$@"
}

echo "Backing up '$DB_NAME' before merging..."
BACKUP_DIR="${BACKUP_DIR:-$ROOT_DIR/backups}"
mkdir -p "$BACKUP_DIR"
BACKUP_FILE="$BACKUP_DIR/${DB_NAME}-pre-card-merge-$(date +%Y%m%d-%H%M%S).sql.gz"
docker compose exec -T "$DB_SERVICE" pg_dump -U "$DB_USER" -d "$DB_NAME" | gzip > "$BACKUP_FILE"
echo "Backup: $BACKUP_FILE"

echo "Loading export into staging schema card_export..."
psql_exec -q -c "DROP SCHEMA IF EXISTS card_export CASCADE;"
gunzip -c "$EXPORT_FILE" | psql_exec -q >/dev/null

echo "Merging..."
psql_exec --single-transaction <<'SQL'
ALTER TABLE public."Card" ADD COLUMN IF NOT EXISTS "tcgPlayerGroupId" integer;

CREATE TEMP TABLE sales_counts_before AS SELECT
  (SELECT count(*) FROM public."InventoryItem") AS inventory,
  (SELECT count(*) FROM public."Deal") AS deals,
  (SELECT count(*) FROM public."DealItem") AS deal_items,
  (SELECT count(*) FROM public."DealLocation") AS locations,
  (SELECT count(*) FROM public."PriceEntry") AS price_entries;

-- Nulls in the export never overwrite values already in this DB.
WITH upserted AS (
  INSERT INTO public."Card" AS c (id, data, "tcgPlayerId", "tcgPlayerGroupId", embedding)
  SELECT id, data, "tcgPlayerId", "tcgPlayerGroupId", embedding FROM card_export."Card"
  ON CONFLICT (id) DO UPDATE SET
    data = EXCLUDED.data,
    "tcgPlayerId" = COALESCE(EXCLUDED."tcgPlayerId", c."tcgPlayerId"),
    "tcgPlayerGroupId" = COALESCE(EXCLUDED."tcgPlayerGroupId", c."tcgPlayerGroupId"),
    embedding = COALESCE(EXCLUDED.embedding, c.embedding)
  RETURNING (xmax = 0) AS inserted
)
SELECT count(*) FILTER (WHERE inserted) AS cards_added,
       count(*) FILTER (WHERE NOT inserted) AS cards_updated
FROM upserted;

SELECT count(*) AS cards_only_in_this_db
FROM public."Card" c
WHERE NOT EXISTS (SELECT 1 FROM card_export."Card" x WHERE x.id = c.id);

-- Embeddings/hashes are replaced only for card+source pairs present in the export.
DELETE FROM public."CardEmbedding" e
USING (SELECT DISTINCT "cardId", source FROM card_export."CardEmbedding") s
WHERE e."cardId" = s."cardId" AND e.source = s.source;
INSERT INTO public."CardEmbedding" (id, "cardId", source, variant, embedding, "createdAt")
SELECT id, "cardId", source, variant, embedding, "createdAt" FROM card_export."CardEmbedding"
ON CONFLICT (id) DO NOTHING;

DELETE FROM public."CardHash" h
USING (SELECT DISTINCT "cardId", algorithm FROM card_export."CardHash") s
WHERE h."cardId" = s."cardId" AND h.algorithm = s.algorithm;
INSERT INTO public."CardHash" (id, "cardId", algorithm, hash, variant, "createdAt")
SELECT id, "cardId", algorithm, hash, variant, "createdAt" FROM card_export."CardHash"
ON CONFLICT (id) DO NOTHING;

DO $$
DECLARE b sales_counts_before%ROWTYPE;
BEGIN
  SELECT * INTO b FROM sales_counts_before;
  IF b.inventory <> (SELECT count(*) FROM public."InventoryItem")
     OR b.deals <> (SELECT count(*) FROM public."Deal")
     OR b.deal_items <> (SELECT count(*) FROM public."DealItem")
     OR b.locations <> (SELECT count(*) FROM public."DealLocation")
     OR b.price_entries <> (SELECT count(*) FROM public."PriceEntry") THEN
    RAISE EXCEPTION 'Sales data row counts changed during merge; rolling back';
  END IF;
END $$;

SELECT * FROM sales_counts_before;
SQL

psql_exec -q -c "DROP SCHEMA card_export CASCADE;"
echo "Merge complete. Sales data unchanged. Backup taken at: $BACKUP_FILE"
