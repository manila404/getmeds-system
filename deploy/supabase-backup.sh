#!/usr/bin/env bash
# Nightly Supabase database backup, run on bishnoi-one-server.
#
# Nov 20, 2026. Replaces .github/workflows/getmeds-backup.yml, which never
# produced a backup (SUPABASE_DB_URL was never set, and its postgresql-client-16
# could not dump a Postgres 17 server anyway).
#
# - pg_dump runs in a throwaway postgres:17 container (matches Supabase 17.x),
#   so nothing is installed on the host.
# - The connection string lives only in /etc/getmeds/backup.env (root, 600) and
#   is passed with --env-file, so it never appears in `ps` or this log.
# - Each dump is VERIFIED (readable archive + key tables present) before it is
#   kept, and old dumps are pruned only after a verified success.
#
# Restore (any Postgres 17+):
#   pg_restore --no-owner --no-acl -n public -d "$TARGET_URL" supabase-<stamp>.dump
set -euo pipefail

ENV_FILE="${ENV_FILE:-/etc/getmeds/backup.env}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/getmeds/supabase}"
KEEP_DAYS="${KEEP_DAYS:-30}"
PG_IMAGE="${PG_IMAGE:-postgres:17-alpine}"
MIN_BYTES=$((1024 * 1024)) # a real dump is ~18 MB; under 1 MB means something is wrong
REQUIRED_TABLES="users orders order_items order_events dispatch_records customers products"

log() { echo "$(date '+%F %T') $*"; }

[ -r "$ENV_FILE" ] || { log "ERROR: $ENV_FILE not readable"; exit 1; }
grep -q '^SUPABASE_DB_URL=' "$ENV_FILE" || { log "ERROR: SUPABASE_DB_URL missing in $ENV_FILE"; exit 1; }

install -d -m 700 "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
PART=".supabase-$STAMP.dump.partial"
OUT="supabase-$STAMP.dump"
trap 'rm -f "$BACKUP_DIR/$PART"' EXIT

log "dump start -> $BACKUP_DIR/$OUT"
docker run --rm --env-file "$ENV_FILE" -v "$BACKUP_DIR:/backup" "$PG_IMAGE" \
  sh -c "pg_dump \"\$SUPABASE_DB_URL\" --no-owner --no-acl --format=custom --compress=6 --file=/backup/$PART"

SIZE=$(stat -c %s "$BACKUP_DIR/$PART")
[ "$SIZE" -ge "$MIN_BYTES" ] || { log "ERROR: dump only $SIZE bytes, refusing to keep it"; exit 1; }

TOC=$(docker run --rm -v "$BACKUP_DIR:/backup" "$PG_IMAGE" pg_restore --list "/backup/$PART")
for t in $REQUIRED_TABLES; do
  # prefix match: order_events is partitioned, its rows sit in order_events_current
  echo "$TOC" | grep -q "TABLE DATA public $t" || { log "ERROR: table '$t' has no data in the dump"; exit 1; }
done

mv "$BACKUP_DIR/$PART" "$BACKUP_DIR/$OUT"
chmod 600 "$BACKUP_DIR/$OUT"
date -u +%FT%TZ > "$BACKUP_DIR/LAST_SUCCESS"
log "dump ok: $OUT ($((SIZE / 1024 / 1024)) MB, $(echo "$TOC" | grep -c 'TABLE DATA public') tables)"

find "$BACKUP_DIR" -maxdepth 1 -name 'supabase-*.dump' -mtime +"$KEEP_DAYS" -print -delete | sed 's/^/pruned /'
log "done. $(ls "$BACKUP_DIR"/supabase-*.dump | wc -l) backups kept, $(du -sh "$BACKUP_DIR" | cut -f1) total"
