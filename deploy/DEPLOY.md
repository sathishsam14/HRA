# HRA Ubuntu Server Deployment Guide (UAT + PROD on One Host)

Architecture summary:
- **UAT** (`develop` branch): `/opt/hra/uat`, Web `127.0.0.1:3001`, API `127.0.0.1:8001`, DB `hra_uat`, Nginx `:8081`, storage root `/srv/hra/uat`
- **PROD** (`main` branch): `/opt/hra/prod`, Web `127.0.0.1:3000`, API `127.0.0.1:8000`, DB `hra_prod`, Nginx `:80`, storage root `/srv/hra/prod`

---

## 1. Install Ubuntu System Packages

Install PostgreSQL, Nginx, Git, build tools, Python 3.14 (`venv`), and Node.js 24 LTS (global system binary via NodeSource so `systemd` resolves `node` without `nvm`):

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl ca-certificates gnupg build-essential nginx postgresql postgresql-contrib

# Node.js 24 LTS globally at /usr/bin/node
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs

# Python 3.14 + venv (e.g. deadsnakes PPA on Ubuntu LTS if not default)
sudo apt install -y python3.14 python3.14-venv
```

---

## 2. Create Service User and Server Directories

```bash
sudo useradd --system --shell /usr/sbin/nologin --create-home --home-dir /home/hra hra

sudo mkdir -p /opt/hra/uat /opt/hra/prod
sudo mkdir -p /etc/hra
sudo mkdir -p /var/lib/hra/uat/data /var/lib/hra/prod/data
sudo mkdir -p /srv/hra/uat /srv/hra/prod
sudo mkdir -p /var/backups/hra/uat /var/backups/hra/prod

sudo chown -R hra:hra /opt/hra /var/lib/hra /srv/hra /var/backups/hra
sudo chmod 750 /etc/hra
sudo chown root:hra /etc/hra
```

---

## 3. Create Two PostgreSQL Databases & Users

```bash
sudo -u postgres psql <<'SQL'
CREATE USER hra_uat_user WITH PASSWORD 'CHANGE_UAT_DB_PASSWORD';
CREATE DATABASE hra_uat OWNER hra_uat_user;

CREATE USER hra_prod_user WITH PASSWORD 'CHANGE_PROD_DB_PASSWORD';
CREATE DATABASE hra_prod OWNER hra_prod_user;
SQL
```

---

## 4. Clone Repositories & Install Environment Files

```bash
sudo -u hra git clone -b develop <REPO_URL> /opt/hra/uat
sudo -u hra git clone -b main    <REPO_URL> /opt/hra/prod
```

Copy the four example env templates and fill in real secrets (separate `BACKEND_API_KEY`, `SESSION_SECRET`, `DATABASE_URL`, and separate local `STORAGE_ROOT` values):

```bash
sudo cp /opt/hra/prod/deploy/env/uat.backend.env.example  /etc/hra/uat.backend.env
sudo cp /opt/hra/prod/deploy/env/uat.frontend.env.example /etc/hra/uat.frontend.env
sudo cp /opt/hra/prod/deploy/env/prod.backend.env.example /etc/hra/prod.backend.env
sudo cp /opt/hra/prod/deploy/env/prod.frontend.env.example /etc/hra/prod.frontend.env

sudo chown hra:hra /etc/hra/*.env
sudo chmod 600 /etc/hra/*.env
```

---

## 5. Create Initial Python Virtualenvs & Database Tables (One-Time Setup)

Create Python 3.14 venvs in both checkouts:

```bash
sudo -u hra python3.14 -m venv /opt/hra/uat/HRA-backend/venv
sudo -u hra python3.14 -m venv /opt/hra/prod/HRA-backend/venv
```

Create tables on each new empty database (see "Before deployment, fix or confirm" regarding missing `horse_run` / `Coefficient.ratingChange` in `prisma/migrations` vs `prisma/schema.prisma`):

```bash
# Example for UAT (repeat with prod.frontend.env for PROD):
cd /opt/hra/uat/HRA-frontend
npm ci
set -a; source /etc/hra/uat.frontend.env; set +a
npx prisma migrate deploy
npx prisma generate
```

Seed initial RBAC users (`seed-users.js` is safe to run multiple times via `upsert`):

```bash
# UAT
cd /opt/hra/uat/HRA-frontend
set -a; source /etc/hra/uat.frontend.env; set +a
npm run seed:users

# PROD
cd /opt/hra/prod/HRA-frontend
set -a; source /etc/hra/prod.frontend.env; set +a
npm run seed:users
```

---

## 6. Install Systemd Services

```bash
sudo cp /opt/hra/prod/deploy/systemd/hra-uat-api.service  /etc/systemd/system/
sudo cp /opt/hra/prod/deploy/systemd/hra-uat-web.service  /etc/systemd/system/
sudo cp /opt/hra/prod/deploy/systemd/hra-prod-api.service /etc/systemd/system/
sudo cp /opt/hra/prod/deploy/systemd/hra-prod-web.service /etc/systemd/system/

sudo systemctl daemon-reload
sudo systemctl enable hra-uat-api hra-uat-web hra-prod-api hra-prod-web
```

Allow your deploy user to restart only these services if deploying without full root shell:

```text
# /etc/sudoers.d/hra-deploy
<deploy-user> ALL=(root) NOPASSWD: /bin/systemctl restart hra-uat-api, /bin/systemctl restart hra-uat-web, /bin/systemctl restart hra-prod-api, /bin/systemctl restart hra-prod-web
```

---

## 7. Configure Nginx

```bash
sudo cp /opt/hra/prod/deploy/nginx/hra-uat.conf  /etc/nginx/sites-available/
sudo cp /opt/hra/prod/deploy/nginx/hra-prod.conf /etc/nginx/sites-available/

sudo rm -f /etc/nginx/sites-enabled/default
sudo ln -sf /etc/nginx/sites-available/hra-uat.conf  /etc/nginx/sites-enabled/hra-uat.conf
sudo ln -sf /etc/nginx/sites-available/hra-prod.conf /etc/nginx/sites-enabled/hra-prod.conf

sudo nginx -t
sudo systemctl enable nginx
sudo systemctl restart nginx
```

Verify firewall allows only SSH (`22`), PROD HTTP (`80`), and UAT HTTP (`8081`) — keep `3000`, `3001`, `8000`, `8001`, and `5432` blocked externally.

---

## 8. First Deploy & Reboot Test

```bash
# Deploy UAT then PROD
sudo -u hra /opt/hra/uat/deploy/scripts/deploy.sh uat
sudo -u hra /opt/hra/prod/deploy/scripts/deploy.sh prod

# Verify local listeners (only 127.0.0.1 for Node/Python/Postgres; 0.0.0.0:80 and 0.0.0.0:8081 for Nginx)
ss -tlnp | grep -E ':(80|8081|3000|3001|8000|8001|5432)\b'

# Reboot verification
sudo reboot
# After SSH reconnect:
systemctl is-active hra-uat-api hra-uat-web hra-prod-api hra-prod-web nginx postgresql
```

---

## 9. How to Update & Schedule Backups

```bash
# Update UAT (develop)
sudo -u hra /opt/hra/uat/deploy/scripts/deploy.sh uat

# Take a DB backup before updating PROD, then deploy PROD (main)
sudo -u hra /opt/hra/prod/deploy/scripts/backup.sh prod
sudo -u hra /opt/hra/prod/deploy/scripts/deploy.sh prod
```

Optional daily cron for automated backups (`/etc/cron.d/hra-backups`):

```text
0 2 * * * hra /opt/hra/prod/deploy/scripts/backup.sh prod >> /var/backups/hra/prod/backup.log 2>&1
15 2 * * * hra /opt/hra/uat/deploy/scripts/backup.sh uat >> /var/backups/hra/uat/backup.log 2>&1
```

---

## 10. How to Roll Back

1. Note the `PREV_COMMIT` hash printed at the start of `deploy.sh`.
2. Roll back code cleanly and rebuild:

```bash
cd /opt/hra/prod
sudo -u hra git checkout <PREV_COMMIT>
sudo -u hra bash -c 'cd HRA-frontend && set -a && source /etc/hra/prod.frontend.env && set +a && npm ci && npx prisma generate && npx next build'
sudo systemctl restart hra-prod-api hra-prod-web
```

3. If a database restore is also needed:

```bash
pg_restore --clean --if-exists --no-owner --no-acl -d "$DATABASE_URL_NO_QUERY" /var/backups/hra/prod/hra_prod_YYYYMMDD_HHMMSS.dump
```

---

## 11. Log Locations

- **UAT API:** `journalctl -u hra-uat-api -f`
- **UAT Web:** `journalctl -u hra-uat-web -f`
- **PROD API:** `journalctl -u hra-prod-api -f`
- **PROD Web:** `journalctl -u hra-prod-web -f`
- **Nginx UAT:** `/var/log/nginx/hra-uat.access.log`, `/var/log/nginx/hra-uat.error.log`
- **Nginx PROD:** `/var/log/nginx/hra-prod.access.log`, `/var/log/nginx/hra-prod.error.log`
- **PostgreSQL:** `/var/log/postgresql/postgresql-*-main.log`
- **Persistent runtime data (`BSM.xlsx`, `master_reports`, `archive/backups`, locks):** `/var/lib/hra/uat/data` and `/var/lib/hra/prod/data`
