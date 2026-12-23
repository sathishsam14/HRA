#!/usr/bin/env bash
# Zero-guesswork deployment script for HRA (UAT or PROD).
# Usage: ./deploy/scripts/deploy.sh <uat|prod>
# Guarantees:
#   - Refuses to run if /etc/hra/<env>.backend.env or /etc/hra/<env>.frontend.env is missing.
#   - Never runs prisma db push / migrate / reset and never modifies any .env file.

set -euo pipefail

ENV_NAME="${1:-}"
if [[ "$ENV_NAME" != "uat" && "$ENV_NAME" != "prod" ]]; then
  echo "Usage: $0 <uat|prod>" >&2
  exit 1
fi

if [[ "$ENV_NAME" == "uat" ]]; then
  APP_DIR="/opt/hra/uat"
  BRANCH="develop"
  API_PORT="8001"
  WEB_PORT="3001"
else
  APP_DIR="/opt/hra/prod"
  BRANCH="main"
  API_PORT="8000"
  WEB_PORT="3000"
fi

ENV_DIR="/etc/hra"
BACKEND_ENV="${ENV_DIR}/${ENV_NAME}.backend.env"
FRONTEND_ENV="${ENV_DIR}/${ENV_NAME}.frontend.env"
API_SERVICE="hra-${ENV_NAME}-api"
WEB_SERVICE="hra-${ENV_NAME}-web"

if [[ ! -f "$BACKEND_ENV" ]]; then
  echo "ERROR: Missing backend env file: $BACKEND_ENV" >&2
  exit 1
fi

if [[ ! -f "$FRONTEND_ENV" ]]; then
  echo "ERROR: Missing frontend env file: $FRONTEND_ENV" >&2
  exit 1
fi

if [[ ! -d "${APP_DIR}/.git" ]]; then
  echo "ERROR: Git repository not found at $APP_DIR" >&2
  exit 1
fi

echo "==> Deploying HRA (${ENV_NAME^^}) from branch '${BRANCH}' in ${APP_DIR}"
cd "$APP_DIR"

PREV_COMMIT="$(git rev-parse --short HEAD)"
echo "==> Current commit (for rollback if needed): ${PREV_COMMIT}"

git fetch origin "$BRANCH"
git checkout "$BRANCH"
git pull --ff-only origin "$BRANCH"

NEW_COMMIT="$(git rev-parse --short HEAD)"
echo "==> Updated commit: ${PREV_COMMIT} -> ${NEW_COMMIT}"

echo "==> Installing Python backend dependencies (existing venv)..."
BACKEND_DIR="${APP_DIR}/HRA-backend"
if [[ ! -x "${BACKEND_DIR}/venv/bin/pip" ]]; then
  echo "ERROR: Python virtualenv missing at ${BACKEND_DIR}/venv" >&2
  exit 1
fi
"${BACKEND_DIR}/venv/bin/pip" install --upgrade pip >/dev/null
"${BACKEND_DIR}/venv/bin/pip" install -r "${BACKEND_DIR}/requirements.txt"

echo "==> Installing Node dependencies, generating Prisma Client, and building Next.js..."
FRONTEND_DIR="${APP_DIR}/HRA-frontend"
cd "$FRONTEND_DIR"

# Load frontend env read-only into subshell environment for Prisma generate / Next build
set -a
# shellcheck disable=SC1090
source "$FRONTEND_ENV"
set +a

npm ci
npx prisma generate
npx next build

echo "==> Ensuring /var/log/hra and /var/log/hra/support exist (hra:hra, 750)..."
if [[ ! -d /var/log/hra/support ]]; then
  sudo mkdir -p /var/log/hra /var/log/hra/support
  sudo chown hra:hra /var/log/hra /var/log/hra/support
  sudo chmod 750 /var/log/hra /var/log/hra/support
fi

echo "==> Restarting systemd services (${API_SERVICE}, ${WEB_SERVICE})..."
sudo systemctl restart "$API_SERVICE"
sudo systemctl restart "$WEB_SERVICE"

echo "==> Verifying service status..."
sleep 3
systemctl is-active --quiet "$API_SERVICE" || { echo "ERROR: ${API_SERVICE} failed to start" >&2; exit 1; }
systemctl is-active --quiet "$WEB_SERVICE" || { echo "ERROR: ${WEB_SERVICE} failed to start" >&2; exit 1; }

curl -fsS -o /dev/null "http://127.0.0.1:${API_PORT}/health" || echo "WARN: API /health not ready yet (check /var/log/hra/${ENV_NAME}-api.log)"
curl -fsS -o /dev/null "http://127.0.0.1:${WEB_PORT}/login" || echo "WARN: Web /login not ready yet (check /var/log/hra/${ENV_NAME}-web.log)"

echo "==> Deploy complete (${ENV_NAME^^}: ${NEW_COMMIT}). Previous commit was ${PREV_COMMIT}."
