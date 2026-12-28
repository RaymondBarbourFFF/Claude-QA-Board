# The QA board's server (infra/README.md, lib/qaboard-stack.ts): the end of its user data, run once at its first boot
# after lib/qaboard-stack.ts has set REGION, VOLUME_ID, BUCKET, ORIGIN_SECRET, BOARD_SECRET, BOARD_REPO, BOARD_REF,
# BOARD_NAME, BOARD_ACCENT and MAX_DOC_MB. Amazon Linux 2023, ARM. It sets up:
#   - the data disk (its own EBS volume, kept if the server is replaced) at /var/lib/qaboard: qaboard.db and docs/;
#   - the board, this repository at BOARD_REF, as the systemd service qaboard on 127.0.0.1:8787;
#   - nginx on 8080, the only port CloudFront's VPC origin reaches: it refuses a request without CloudFront's
#     X-Origin-Verify and adds the board's key to one that has none (an admin's browser, let in by the WAF);
#   - a nightly copy of the database (a consistent sqlite backup) and docs/ to the backups bucket;
#   - security updates installed daily (dnf-automatic).
# Its secrets are read from Secrets Manager by the server's role at each start of the board (qaboard-config), never
# written here. Changes to this file reach a running server only through qaboard-update (see the doc).
set -euxo pipefail

dnf install -y git nginx dnf-automatic cronie-noanacron || dnf install -y git nginx dnf-automatic
dnf install -y python3.12 || dnf install -y python3.11
PY=$(command -v python3.12 || command -v python3.11)

# Security updates, applied daily.
sed -i 's/^upgrade_type *=.*/upgrade_type = security/; s/^apply_updates *=.*/apply_updates = yes/' /etc/dnf/automatic.conf
systemctl enable --now dnf-automatic.timer

# The data disk: wait for its attachment, make its file system the first time, mount it.
DEV=/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${VOLUME_ID/-/}
for _ in $(seq 1 120); do [ -e "$DEV" ] && break; sleep 5; done
[ -e "$DEV" ]
blkid "$DEV" || mkfs.xfs -L qaboard "$DEV"
mkdir -p /var/lib/qaboard
grep -q ' /var/lib/qaboard ' /etc/fstab || echo "LABEL=qaboard /var/lib/qaboard xfs defaults,nofail 0 2" >> /etc/fstab
mount -a
useradd --system --home-dir /var/lib/qaboard --shell /sbin/nologin qaboard || true
chown qaboard: /var/lib/qaboard

# The board's code.
git clone "$BOARD_REPO" /opt/qaboard || true
git -C /opt/qaboard fetch -q origin
git -C /opt/qaboard checkout -q "$BOARD_REF"

mkdir -p /etc/qaboard
chmod 700 /etc/qaboard
cat > /etc/qaboard/settings <<EOF
REGION=$REGION
BUCKET=$BUCKET
ORIGIN_SECRET=$ORIGIN_SECRET
BOARD_SECRET=$BOARD_SECRET
PY=$PY
BOARD_NAME='$BOARD_NAME'
BOARD_ACCENT='$BOARD_ACCENT'
MAX_DOC_MB=$MAX_DOC_MB
EOF

# qaboard-config: the board's key and CloudFront's origin key from Secrets Manager, into the board's environment and
# nginx's settings (both readable by root alone), at each start of the board.
cat > /usr/local/sbin/qaboard-config <<'EOF'
#!/bin/bash
set -euo pipefail
. /etc/qaboard/settings
secret() { aws secretsmanager get-secret-value --region "$REGION" --secret-id "$1" --query SecretString --output text; }
KEY=$(secret "$BOARD_SECRET")
ORIGIN=$(secret "$ORIGIN_SECRET")
umask 077
printf 'QABOARD_KEY=%s\n' "$KEY" > /etc/qaboard/env
cat > /etc/nginx/conf.d/qaboard.conf <<CONF
# Made by qaboard-config from Secrets Manager: never edit by hand.
map \$http_x_qa_key \$qa_key { "" "$KEY"; default \$http_x_qa_key; }
map \$http_upgrade \$connection_upgrade { default upgrade; "" close; }
# Logged without the query string, where the board's old links carry its key.
log_format qaboard '\$time_iso8601 "\$request_method \$uri" \$status \$body_bytes_sent \$request_time';
server {
    listen 8080 default_server;
    client_max_body_size 150m;
    access_log /var/log/nginx/qaboard.log qaboard;
    if (\$http_x_origin_verify != "$ORIGIN") { return 403; }
    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-QA-Key \$qa_key;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Origin-Verify "";
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$connection_upgrade;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 3600s;
    }
}
CONF
chmod 600 /etc/nginx/conf.d/qaboard.conf
systemctl reload-or-restart --no-block nginx
EOF
chmod 700 /usr/local/sbin/qaboard-config

# The board, with its name, accent and largest document, its key from the environment.
cat > /etc/systemd/system/qaboard.service <<EOF
[Unit]
Description=QA board
After=network-online.target var-lib-qaboard.mount
Wants=network-online.target
RequiresMountsFor=/var/lib/qaboard

[Service]
User=qaboard
ExecStartPre=+/usr/local/sbin/qaboard-config
EnvironmentFile=-/etc/qaboard/env
ExecStart=$PY -u /opt/qaboard/server/qaboard.py serve --host 127.0.0.1 --port 8787 --db /var/lib/qaboard/qaboard.db --max-doc-mb $MAX_DOC_MB --name "$BOARD_NAME" --accent "$BOARD_ACCENT" --key \${QABOARD_KEY}
Restart=always
RestartSec=5
MemoryMax=1500M

[Install]
WantedBy=multi-user.target
EOF

# qaboard-update [ref]: the board's code at a commit (default: the newest on its main branch), then a restart.
cat > /usr/local/sbin/qaboard-update <<'EOF'
#!/bin/bash
set -euo pipefail
git -C /opt/qaboard fetch -q origin
git -C /opt/qaboard checkout -q "${1:-origin/HEAD}"
git -C /opt/qaboard log --oneline -1
systemctl restart qaboard
EOF
chmod 700 /usr/local/sbin/qaboard-update

# The nightly copy to the backups bucket (versioned, so each night's is kept): the database copied consistently with
# SQLite's backup, and docs/ as a tarball.
cat > /usr/local/sbin/qaboard-backup <<'EOF'
#!/bin/bash
set -euo pipefail
. /etc/qaboard/settings
TMP=$(mktemp -d /var/tmp/qaboard-backup.XXXXXX)
trap 'rm -rf "$TMP"' EXIT
"$PY" -c "import sqlite3,sys; s=sqlite3.connect(sys.argv[1]); d=sqlite3.connect(sys.argv[2]); s.backup(d); d.close()" \
  /var/lib/qaboard/qaboard.db "$TMP/qaboard.db"
tar -C /var/lib/qaboard -czf "$TMP/docs.tar.gz" docs
aws s3 cp --region "$REGION" --only-show-errors "$TMP/qaboard.db" "s3://$BUCKET/nightly/qaboard.db"
aws s3 cp --region "$REGION" --only-show-errors "$TMP/docs.tar.gz" "s3://$BUCKET/nightly/docs.tar.gz"
EOF
chmod 700 /usr/local/sbin/qaboard-backup
cat > /etc/systemd/system/qaboard-backup.service <<'EOF'
[Unit]
Description=QA board: nightly copy to S3
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/qaboard-backup
EOF
cat > /etc/systemd/system/qaboard-backup.timer <<'EOF'
[Unit]
Description=QA board: nightly copy to S3 (02:00 CAT)
[Timer]
OnCalendar=*-*-* 00:00:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable nginx qaboard qaboard-backup.timer
systemctl start qaboard
systemctl start nginx
systemctl start qaboard-backup.timer
