#!/usr/bin/env bash
# Generates /var/log/hra/errors-<env>-YYYY-MM-DD.txt from app and nginx logs.
# Must run as root via cron because /var/log/nginx/hra-*.error.log is root-owned;
# chowns the output file to hra:hra afterwards.
# Usage: ./deploy/scripts/daily-error-summary.sh <uat|prod> [YYYY-MM-DD|today|yesterday]

set -euo pipefail

ENV_NAME="${1:-}"
if [[ "$ENV_NAME" != "uat" && "$ENV_NAME" != "prod" ]]; then
  echo "Usage: $0 <uat|prod> [YYYY-MM-DD|today|yesterday]" >&2
  exit 1
fi

DATE_ARG="${2:-yesterday}"
if [[ "$DATE_ARG" == "today" ]]; then
  TARGET_DATE="$(date +%Y-%m-%d)"
elif [[ "$DATE_ARG" == "yesterday" ]]; then
  if date -d "yesterday" +%Y-%m-%d >/dev/null 2>&1; then
    TARGET_DATE="$(date -d "yesterday" +%Y-%m-%d)"
  else
    TARGET_DATE="$(date -v-1d +%Y-%m-%d)"
  fi
elif [[ "$DATE_ARG" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  TARGET_DATE="$DATE_ARG"
else
  echo "ERROR: Invalid date argument '$DATE_ARG' (expected YYYY-MM-DD, today, or yesterday)" >&2
  exit 1
fi

NGINX_DATE="${TARGET_DATE//-//}"
LOG_DIR="${HRA_LOG_DIR:-/var/log/hra}"
NGINX_LOG_DIR="${HRA_NGINX_LOG_DIR:-/var/log/nginx}"
OUT_FILE="${LOG_DIR}/errors-${ENV_NAME}-${TARGET_DATE}.txt"
RETENTION_DAYS="90"

mkdir -p "$LOG_DIR"

scrub_secrets() {
  sed -E \
    -e 's#((postgres|postgresql|mysql|mongodb(\+srv)?|redis|https?)://)[^[:space:]"'\''<>]+#\1[REDACTED_URL]#gi' \
    -e 's/(^|[^[:alnum:]_])(Bearer)[[:space:]]+[A-Za-z0-9._~+\/-]+=*/\1\2 [REDACTED]/gi' \
    -e 's/(^|[^[:alnum:]_])([[:alnum:]_.-]*(password|passwd|pass|token|secret|api[_-]?key|apikey|x-api-key|authorization|cookie|database_url|hra_session))[[:space:]]*([:=])[[:space:]]*[^[:space:],;]+/\1\2\4[REDACTED]/gi'
}

read_log_file() {
  local f="$1"
  if [[ "$f" == *.gz ]]; then
    gzip -dc "$f" 2>/dev/null || true
  else
    cat "$f" 2>/dev/null || true
  fi
}

extract_matches() {
  local src_label="$1"
  local date_pat="$2"
  shift 2
  local files=("$@")
  local tmp_matches
  tmp_matches="$(mktemp)"

  for f in "${files[@]}"; do
    [[ -f "$f" ]] || continue
    read_log_file "$f" \
      | grep -E "^${date_pat}|^\[?${date_pat}" \
      | grep -E '\[ERROR\]|\[WARN\]|REJECTED|CRITICAL|Traceback|HTTP/1\.[01]" 5[0-9]{2}|\[error\]|Timed out|Failed' \
      >> "$tmp_matches" || true
  done

  local count
  count="$(wc -l < "$tmp_matches" | tr -d ' ')"
  echo "=== ${src_label} (${count} matching lines on ${TARGET_DATE}) ==="
  if [[ "$count" -gt 0 ]]; then
    scrub_secrets < "$tmp_matches"
  else
    echo "(no error lines recorded)"
  fi
  echo ""
  rm -f "$tmp_matches"
  return 0
}

shopt -s nullglob
API_LOGS=("${LOG_DIR}/${ENV_NAME}-api.log" "${LOG_DIR}/${ENV_NAME}-api.log-${TARGET_DATE}" "${LOG_DIR}/${ENV_NAME}-api.log-${TARGET_DATE}.gz" "${LOG_DIR}/${ENV_NAME}-api.log"*)
WEB_LOGS=("${LOG_DIR}/${ENV_NAME}-web.log" "${LOG_DIR}/${ENV_NAME}-web.log-${TARGET_DATE}" "${LOG_DIR}/${ENV_NAME}-web.log-${TARGET_DATE}.gz" "${LOG_DIR}/${ENV_NAME}-web.log"*)
NGINX_LOGS=("${NGINX_LOG_DIR}/hra-${ENV_NAME}.error.log" "${NGINX_LOG_DIR}/hra-${ENV_NAME}.error.log.1" "${NGINX_LOG_DIR}/hra-${ENV_NAME}.error.log"*.gz)
shopt -u nullglob

# Deduplicate file lists while preserving existence
dedupe_files() {
  local seen=""
  for f in "$@"; do
    [[ -f "$f" ]] || continue
    case ":$seen:" in
      *":$f:"*) continue ;;
    esac
    seen="${seen}:$f"
    printf '%s\n' "$f"
  done
}

API_UNIQUE=()
while IFS= read -r line; do API_UNIQUE+=("$line"); done < <(dedupe_files "${API_LOGS[@]}")
WEB_UNIQUE=()
while IFS= read -r line; do WEB_UNIQUE+=("$line"); done < <(dedupe_files "${WEB_LOGS[@]}")
NGINX_UNIQUE=()
while IFS= read -r line; do NGINX_UNIQUE+=("$line"); done < <(dedupe_files "${NGINX_LOGS[@]}")

ENV_UPPER="$(printf '%s' "$ENV_NAME" | tr '[:lower:]' '[:upper:]')"
TMP_OUT="$(mktemp)"
{
  echo "HRA Daily Error Summary (${ENV_UPPER}) — Date: ${TARGET_DATE}"
  echo "Generated at: $(TZ=Asia/Kolkata date '+%Y-%m-%d %H:%M:%S IST')"
  echo "========================================================================"
  echo ""
  extract_matches "Python Backend (${ENV_NAME}-api.log)" "$TARGET_DATE" "${API_UNIQUE[@]}"
  extract_matches "Next.js Web (${ENV_NAME}-web.log)" "$TARGET_DATE" "${WEB_UNIQUE[@]}"
  extract_matches "Nginx Error (hra-${ENV_NAME}.error.log)" "$NGINX_DATE" "${NGINX_UNIQUE[@]}"
} > "$TMP_OUT"

mv -f "$TMP_OUT" "$OUT_FILE"
chmod 0640 "$OUT_FILE"
if id hra >/dev/null 2>&1; then
  chown hra:hra "$OUT_FILE" 2>/dev/null || true
fi

find "$LOG_DIR" -maxdepth 1 -type f -name "errors-${ENV_NAME}-*.txt" -mtime +"$RETENTION_DAYS" -delete 2>/dev/null || true
echo "Wrote daily error summary: $OUT_FILE"
