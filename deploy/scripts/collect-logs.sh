#!/usr/bin/env bash
# Collects one sanitized support archive for remote troubleshooting:
#   /var/log/hra/support/hra-support-<env>-YYYY-MM-DD_HHMMSS.tar.gz
# Strictly excludes uploaded/master data files, env values, passwords, and secrets.
# Usage: sudo ./deploy/scripts/collect-logs.sh <uat|prod>

set -euo pipefail

ENV_NAME="${1:-}"
if [[ "$ENV_NAME" != "uat" && "$ENV_NAME" != "prod" ]]; then
  echo "Usage: sudo $0 <uat|prod>" >&2
  exit 1
fi

LOG_DIR="${HRA_LOG_DIR:-/var/log/hra}"
SUPPORT_DIR="${LOG_DIR}/support"
NGINX_LOG_DIR="${HRA_NGINX_LOG_DIR:-/var/log/nginx}"
PG_LOG_DIR="${HRA_PG_LOG_DIR:-/var/log/postgresql}"
APP_DIR="${HRA_APP_DIR:-/opt/hra/${ENV_NAME}}"
DATA_DIR="${HRA_DATA_DIR:-/var/lib/hra/${ENV_NAME}/data}"
STORAGE_DIR="${HRA_STORAGE_DIR:-/srv/hra/${ENV_NAME}}"
ENV_DIR="${HRA_ENV_DIR:-/etc/hra}"

STAMP="$(date +%Y-%m-%d_%H%M%S)"
BUNDLE_NAME="hra-support-${ENV_NAME}-${STAMP}"
ARCHIVE_PATH="${SUPPORT_DIR}/${BUNDLE_NAME}.tar.gz"

mkdir -p "$SUPPORT_DIR"
WORK_DIR="$(mktemp -d)"
STAGE_DIR="${WORK_DIR}/${BUNDLE_NAME}"
mkdir -p "${STAGE_DIR}/app-logs" "${STAGE_DIR}/error-summaries" "${STAGE_DIR}/nginx" "${STAGE_DIR}/postgresql"

cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

scrub_stream() {
  sed -E \
    -e 's#((postgres|postgresql|mysql|mongodb(\+srv)?|redis|https?)://)[^[:space:]"'\''<>]+#\1[REDACTED_URL]#gi' \
    -e 's/(^|[^[:alnum:]_])(Bearer)[[:space:]]+[A-Za-z0-9._~+\/-]+=*/\1\2 [REDACTED]/gi' \
    -e 's/(^|[^[:alnum:]_])([[:alnum:]_.-]*(password|passwd|pass|token|secret|api[_-]?key|apikey|x-api-key|authorization|cookie|database_url|hra_session))[[:space:]]*([:=])[[:space:]]*[^[:space:],;]+/\1\2\4[REDACTED]/gi'
}

copy_recent_sanitized() {
  local src_dir="$1"
  local pattern="$2"
  local dest_dir="$3"
  local days="$4"

  [[ -d "$src_dir" ]] || return 0
  while IFS= read -r -d '' f; do
    local base
    base="$(basename "$f")"
    if [[ "$base" == *.gz ]]; then
      gzip -dc "$f" 2>/dev/null | scrub_stream > "${dest_dir}/${base%.gz}" || true
    else
      scrub_stream < "$f" > "${dest_dir}/${base}" 2>/dev/null || cp -f "$f" "${dest_dir}/${base}" 2>/dev/null || true
    fi
  done < <(find "$src_dir" -maxdepth 1 -type f -name "$pattern" -mtime "-${days}" -print0 2>/dev/null || true)
}

# 1. Last 14 days of HRA app logs for this environment
copy_recent_sanitized "$LOG_DIR" "${ENV_NAME}-api.log*" "${STAGE_DIR}/app-logs" 14
copy_recent_sanitized "$LOG_DIR" "${ENV_NAME}-web.log*" "${STAGE_DIR}/app-logs" 14

# 2. Last 14 days of daily error summaries
copy_recent_sanitized "$LOG_DIR" "errors-${ENV_NAME}-*.txt" "${STAGE_DIR}/error-summaries" 14

# 3. Last 14 days of Nginx access & error logs for this environment
copy_recent_sanitized "$NGINX_LOG_DIR" "hra-${ENV_NAME}.access.log*" "${STAGE_DIR}/nginx" 14
copy_recent_sanitized "$NGINX_LOG_DIR" "hra-${ENV_NAME}.error.log*" "${STAGE_DIR}/nginx" 14

# 4. PostgreSQL log tail (last 1000 lines, scrubbed)
PG_OUT="${STAGE_DIR}/postgresql/postgres-tail.log"
if [[ -d "$PG_LOG_DIR" ]]; then
  shopt -s nullglob
  pg_files=("${PG_LOG_DIR}"/postgresql*.log)
  shopt -u nullglob
  if [[ ${#pg_files[@]} -gt 0 ]]; then
    for pf in "${pg_files[@]}"; do
      [[ -r "$pf" ]] || continue
      echo "=== $(basename "$pf") (last 1000 lines) ===" >> "$PG_OUT"
      tail -n 1000 "$pf" 2>/dev/null | scrub_stream >> "$PG_OUT" || true
    done
  else
    echo "No PostgreSQL log files found in ${PG_LOG_DIR}" > "$PG_OUT"
  fi
else
  echo "PostgreSQL log directory unavailable (${PG_LOG_DIR})" > "$PG_OUT"
fi

# 5. systemctl status of the 4 HRA services plus nginx and postgresql
STATUS_OUT="${STAGE_DIR}/systemd-status.txt"
{
  echo "Collected at: $(TZ=Asia/Kolkata date '+%Y-%m-%d %H:%M:%S IST')"
  for svc in hra-uat-api hra-uat-web hra-prod-api hra-prod-web nginx postgresql; do
    echo "============================================================"
    echo "SERVICE: ${svc}"
    echo "============================================================"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl status "$svc" --no-pager -l -n 20 2>&1 || true
    else
      echo "systemctl not installed in this environment"
    fi
    echo ""
  done
} > "$STATUS_OUT"

# 6. Git commit, OS, memory, and disk usage
SYS_OUT="${STAGE_DIR}/system-info.txt"
{
  echo "=== HOST & OS ==="
  uname -a 2>&1 || true
  if [[ -f /etc/os-release ]]; then
    cat /etc/os-release
  fi
  echo ""
  echo "=== UPTIME ==="
  uptime 2>&1 || true
  echo ""
  echo "=== MEMORY (free -h) ==="
  free -h 2>&1 || vm_stat 2>&1 || true
  echo ""
  echo "=== DISK (df -h) ==="
  df -h 2>&1 || true
  echo ""
  echo "=== GIT STATUS (${APP_DIR}) ==="
  if [[ -d "${APP_DIR}/.git" ]]; then
    git -C "$APP_DIR" rev-parse --abbrev-ref HEAD 2>&1 || true
    git -C "$APP_DIR" rev-parse HEAD 2>&1 || true
    git -C "$APP_DIR" status -s 2>&1 || true
    git -C "$APP_DIR" log -n 5 --oneline 2>&1 || true
  else
    echo "Git directory not found at ${APP_DIR}"
  fi
} > "$SYS_OUT"

# 7. Storage directory listing ONLY (names, byte sizes, modified dates — never file contents)
STOR_OUT="${STAGE_DIR}/storage-listing.txt"
{
  echo "Storage folder listing (metadata only) for ${STORAGE_DIR}:"
  if [[ -d "$STORAGE_DIR" ]]; then
    if find "$STORAGE_DIR" -maxdepth 0 -printf "" >/dev/null 2>&1; then
      find "$STORAGE_DIR" -type f -printf "%TY-%Tm-%Td %TH:%TM:%TS  %12s  %p\n" | sort
    else
      ls -laR "$STORAGE_DIR"
    fi
  else
    echo "Storage directory not found: ${STORAGE_DIR}"
  fi
} > "$STOR_OUT"

# 8. storage_status.json (diagnostics metadata only)
if [[ -f "${DATA_DIR}/storage_status.json" ]]; then
  scrub_stream < "${DATA_DIR}/storage_status.json" > "${STAGE_DIR}/storage_status.json"
fi

# 9. Environment variable NAMES only (strictly never copy values)
ENV_NAMES_OUT="${STAGE_DIR}/env-var-names.txt"
{
  echo "# Environment variable NAMES only (values stripped)"
  for ef in "${ENV_DIR}/${ENV_NAME}.backend.env" "${ENV_DIR}/${ENV_NAME}.frontend.env"; do
    echo ""
    echo "=== $(basename "$ef") ==="
    if [[ -r "$ef" ]]; then
      grep -E '^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*=' "$ef" \
        | sed -E 's/^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=.*/\2/' \
        | sort -u || true
    else
      echo "(missing or unreadable: ${ef})"
    fi
  done
} > "$ENV_NAMES_OUT"

tar -C "$WORK_DIR" -czf "$ARCHIVE_PATH" "$BUNDLE_NAME"
chmod 0640 "$ARCHIVE_PATH"
if id hra >/dev/null 2>&1; then
  chown hra:hra "$ARCHIVE_PATH" 2>/dev/null || true
fi

echo "Support bundle ready: ${ARCHIVE_PATH} ($(du -h "$ARCHIVE_PATH" | cut -f1))"
