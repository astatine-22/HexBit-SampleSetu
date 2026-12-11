#!/usr/bin/env bash
# sample_setu — compressed Postgres backup with retention pruning.
# Usage: DATABASE_URL=postgresql://… BACKUP_DIR=/var/backups/sample_setu ./ops/pg-backup.sh
set -euo pipefail

DATABASE_URL="${DATABASE_URL:-postgresql://sample_setu:sample_setu@127.0.0.1:5433/sample_setu}"
BACKUP_DIR="${BACKUP_DIR:-${HOME}/backups/sample_setu}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="${BACKUP_DIR}/sample_setu_${STAMP}.dump"

mkdir -p "${BACKUP_DIR}"
echo "[backup] dumping to ${FILE}"
pg_dump --format=custom --compress=9 --no-owner --no-privileges --dbname="${DATABASE_URL}" --file="${FILE}"
SIZE="$(du -h "${FILE}" | cut -f1)"
echo "[backup] ok ${FILE} (${SIZE})"

# Baselines are never pruned (cheap safety net for a bad retention window).
PRUNED=0
while IFS= read -r old; do
  case "$(basename "${old}")" in
    *baseline*) echo "[backup] keeping baseline ${old}" ;;
    *) rm -f "${old}"; PRUNED=$((PRUNED + 1)) ;;
  esac
done < <(find "${BACKUP_DIR}" -maxdepth 1 -name 'sample_setu_*.dump' -mtime "+${RETENTION_DAYS}" -type f)
echo "[backup] pruned ${PRUNED} backup(s) older than ${RETENTION_DAYS} days (kept latest + baselines)"

# Emit the retained list for operators / CI logs.
find "${BACKUP_DIR}" -maxdepth 1 -name 'sample_setu_*.dump' -type f -printf '%f %TY-%Tm-%Td\n' | sort | tail -n 5
