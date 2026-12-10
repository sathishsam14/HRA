#!/usr/bin/env bash
# Creates a dated PostgreSQL backup outside the repository using pg_dump.
# Usage: ./deploy/scripts/backup.sh <uat|prod>

set -euo pipefail

ENV_NAME="${1:-}"
if [[ "$ENV_NAME" != "uat" && "$ENV_NAME" != "prod" ]]; then
  echo "Usage: $0 <uat|prod>" >&2
  exit 1
fi

FRONTEND_ENV="/etc/hra/${ENV_NAME}.frontend.env"
BACKUP_ROOT="/var/backups/hra/${ENV_NAME}"
RETENTION_DAYS="30"

if [[ ! -f "$FRONTEND_ENV" ]]; then
  echo "ERROR: Missing frontend env file: $FRONTEND_ENV" >&2
  exit 1
fi

# Extract DATABASE_URL cleanly without printing it
DATABASE_URL_VAL=""
while IFS= read -r line; do
  [[ "$line" =~ ^[[:space:]]*# ]] && continue
  if [[ "$line" =~ ^DATABASE_URL=(.*)$ ]]; then
    raw="${BASH_REMATCH[1]}"
    raw="${raw%\"}"
    raw="${raw#\"}"
    raw="${raw%\'}"
    raw="${raw#\'}"
    DATABASE_URL_VAL="$raw"
    break
  fi
done < "$FRONTEND_ENV"

if [[ -z "$DATABASE_URL_VAL" ]]; then
  echo "ERROR: DATABASE_URL is not set in $FRONTEND_ENV" >&2
  exit 1
fi

# Strip Prisma-specific ?schema=public query parameter because pg_dump rejects unknown URI options
PG_URI="${DATABASE_URL_VAL%%\?*}"

mkdir -p "$BACKUP_ROOT"
STAMP="$(date +%Y%m%d_%H%M%S)"
DUMP_FILE="${BACKUP_ROOT}/hra_${ENV_NAME}_${STAMP}.dump"

echo "==> Backing up ${ENV_NAME^^} database to ${DUMP_FILE}..."
PGDATABASE_URI="$PG_URI" pg_dump --format=custom --no-owner --no-acl "$PGDATABASE_URI" -f "$DUMP_FILE"

if [[ ! -s "$DUMP_FILE" ]]; then
  echo "ERROR: Backup file is empty: $DUMP_FILE" >&2
  rm -f "$DUMP_FILE"
  exit 1
fi

chmod 600 "$DUMP_FILE"
echo "==> Backup completed: ${DUMP_FILE} ($(du -h "$DUMP_FILE" | cut -f1))"

# Remove backups older than RETENTION_DAYS
find "$BACKUP_ROOT" -type f -name "hra_${ENV_NAME}_*.dump" -mtime +"$RETENTION_DAYS" -delete
