# The QA board's server (infra/README.md, lib/qaboard-stack.ts): its settings, scripts and services. Run at the first
# boot after server/setup.sh (both are the user data), and again on a running server by the stack's Systems Manager
# document <stackName>-configure (user data runs only once), so everything here can be run again: it overwrites what it
# wrote before and restarts the board. lib/qaboard-stack.ts sets REGION, BUCKET, ORIGIN_SECRET, BOARD_SECRET,
# BOARD_NAME, BOARD_ACCENT and MAX_DOC_MB first, and for the office tunnel (README "The office tunnel") TERM_SECRET,
# ADMIN_SECRET, TUNNEL_KEY_PARAM, TERM_RW_PORT, TERM_RO_PORT, LOCAL_PORT, LOCAL_ADDRESS (empty without one) and
# LOCAL_LOGIN_SECRET (the local address's browser login). It writes:
#   - /etc/qaboard/settings, which the scripts below read;
#   - qaboard-config, run at each start of the board: the secrets from Secrets Manager into the board's environment and
#     nginx's settings, and the office's public key into the tunnel login;
#   - nginx on 8080, the only port CloudFront's VPC origin reaches: it refuses a request without CloudFront's
#     X-Origin-Verify and adds the board's key to one that has none (an admin's browser, let in by the WAF); with
#     LOCAL_ADDRESS, a second server for that name, the FFF local server through the tunnel (never given the key);
#   - the board's service, with the web terminal through the tunnel when TERM_SECRET is set;
#   - the tunnel login: the user tunnel (no shell, no password), allowed only to listen on the three ports through sshd,
#     which Systems Manager's AWS-StartSSHSession reaches (no port is open to the network);
#   - qaboard-update and the nightly copy of the database and docs/ to the backups bucket.
# Its secrets are read from Secrets Manager by the server's role at each start of the board, never written here.
set -euxo pipefail

PY=$(command -v python3.12 || command -v python3.11)
mkdir -p /etc/qaboard
chmod 700 /etc/qaboard
cat > /etc/qaboard/settings <<EOF
REGION=$REGION
BUCKET=$BUCKET
ORIGIN_SECRET=$ORIGIN_SECRET
BOARD_SECRET=$BOARD_SECRET
TERM_SECRET=${TERM_SECRET:-}
ADMIN_SECRET=${ADMIN_SECRET:-}
TUNNEL_KEY_PARAM=${TUNNEL_KEY_PARAM:-}
TERM_RW_PORT=${TERM_RW_PORT:-7781}
TERM_RO_PORT=${TERM_RO_PORT:-7782}
LOCAL_PORT=${LOCAL_PORT:-13100}
LOCAL_ADDRESS=${LOCAL_ADDRESS:-}
LOCAL_LOGIN_SECRET=${LOCAL_LOGIN_SECRET:-}
PY=$PY
BOARD_NAME='$BOARD_NAME'
BOARD_ACCENT='$BOARD_ACCENT'
MAX_DOC_MB=$MAX_DOC_MB
EOF

# qaboard-tunnel-key: the office's public key (the parameter TUNNEL_KEY_PARAM) into the tunnel login's authorized_keys,
# allowed to do nothing but listen on the board's side of the tunnel: 127.0.0.1 and the three ports. Anything but one
# ssh-ed25519 key (the placeholder) leaves it empty: no one can log in.
cat > /usr/local/sbin/qaboard-tunnel-key <<'EOF'
#!/bin/bash
set -euo pipefail
. /etc/qaboard/settings
[ -n "$TUNNEL_KEY_PARAM" ] || exit 0
KEY=$(aws ssm get-parameter --region "$REGION" --name "$TUNNEL_KEY_PARAM" --query Parameter.Value --output text)
install -d -m 755 -o root -g root /etc/ssh/qaboard-tunnel
FILE=/etc/ssh/qaboard-tunnel/authorized_keys
if printf '%s' "$KEY" | grep -Eqx 'ssh-ed25519 [A-Za-z0-9+/]+={0,3}( [A-Za-z0-9@._-]+)?'; then
  printf 'restrict,port-forwarding,permitlisten="127.0.0.1:%s",permitlisten="127.0.0.1:%s",permitlisten="127.0.0.1:%s" %s\n' \
    "$TERM_RW_PORT" "$TERM_RO_PORT" "$LOCAL_PORT" "$KEY" > "$FILE.new"
else
  echo "qaboard-tunnel-key: $TUNNEL_KEY_PARAM holds no ssh-ed25519 key: the tunnel login takes none" >&2
  : > "$FILE.new"
fi
chmod 644 "$FILE.new"
mv -f "$FILE.new" "$FILE"
EOF
chmod 700 /usr/local/sbin/qaboard-tunnel-key

# qaboard-config: the board's key, CloudFront's origin key and the terminal's secrets from Secrets Manager, into the
# board's environment and nginx's settings (both readable by root alone), at each start of the board.
cat > /usr/local/sbin/qaboard-config <<'EOF'
#!/bin/bash
set -euo pipefail
. /etc/qaboard/settings
secret() { aws secretsmanager get-secret-value --region "$REGION" --secret-id "$1" --query SecretString --output text; }
KEY=$(secret "$BOARD_SECRET")
ORIGIN=$(secret "$ORIGIN_SECRET")
umask 077
{
  printf 'QABOARD_KEY=%s\n' "$KEY"
  if [ -n "$TERM_SECRET" ]; then
    printf 'QABOARD_TERM_CREDENTIAL=%s\n' "$(secret "$TERM_SECRET")"
    printf 'QABOARD_ADMIN_KEY=%s\n' "$(secret "$ADMIN_SECRET")"
  fi
} > /etc/qaboard/env.new
mv -f /etc/qaboard/env.new /etc/qaboard/env
# The office's key: a failure here must not keep the board from starting.
/usr/local/sbin/qaboard-tunnel-key || echo "qaboard-config: the tunnel's key was not read" >&2
# What every proxied location shares (the board's and the local server's): websockets, long requests, no buffering.
cat > /etc/nginx/qaboard-proxy.conf <<'CONF'
# Made by qaboard-config: never edit by hand.
proxy_http_version 1.1;
proxy_set_header Host $host;
proxy_set_header X-Forwarded-Proto https;
proxy_set_header X-Origin-Verify "";
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection $connection_upgrade;
proxy_buffering off;
proxy_request_buffering off;
proxy_read_timeout 3600s;
proxy_send_timeout 3600s;
CONF
cat > /etc/nginx/conf.d/qaboard.conf <<CONF
# Made by qaboard-config from Secrets Manager: never edit by hand.
map \$http_x_qa_key \$qa_key { "" "$KEY"; default \$http_x_qa_key; }
map \$http_upgrade \$connection_upgrade { default upgrade; "" close; }
# Typing in the web terminal: only with the admin key in the address or the cookie the board gives for it, which the
# board checks. Behind nginx every request comes from 127.0.0.1, which the board would otherwise take for its own
# computer (and let type with the board's key alone, which nginx gives every allowed browser).
map "\$arg_admin\$cookie_qaboard_term_rw" \$term_rw_asked { "" 0; default 1; }
# The viewer's own address: the last one CloudFront put in X-Forwarded-For (any before it the viewer could write).
map \$http_x_forwarded_for \$viewer_ip { "~(?<last>[^,[:space:]]+)[[:space:]]*\$" \$last; default \$remote_addr; }
# Logged without the query string, where the board's old links carry its key.
log_format qaboard '\$time_iso8601 "\$request_method \$uri" \$status \$body_bytes_sent \$request_time';
server {
    listen 8080 default_server;
    client_max_body_size 150m;
    access_log /var/log/nginx/qaboard.log qaboard;
    if (\$http_x_origin_verify != "$ORIGIN") { return 403; }
    location /terminal/rw {
        if (\$term_rw_asked = 0) { return 403 "Typing in the terminal needs the board's admin key.\n"; }
        proxy_pass http://127.0.0.1:8787;
        include /etc/nginx/qaboard-proxy.conf;
        proxy_set_header X-QA-Key \$qa_key;
    }
    location / {
        proxy_pass http://127.0.0.1:8787;
        include /etc/nginx/qaboard-proxy.conf;
        proxy_set_header X-QA-Key \$qa_key;
    }
}
CONF
# The local address's browser login (QA board #222), from Secrets Manager's {"user":…,"password":…}, hashed for nginx.
if [ -n "$LOCAL_ADDRESS" ] && [ -n "${LOCAL_LOGIN_SECRET:-}" ]; then
  LOGIN=$(secret "$LOCAL_LOGIN_SECRET")
  LUSER=$(printf '%s' "$LOGIN" | python3 -c 'import json,sys;print(json.load(sys.stdin)["user"])')
  LPASS=$(printf '%s' "$LOGIN" | python3 -c 'import json,sys;print(json.load(sys.stdin)["password"])')
  printf '%s:%s\n' "$LUSER" "$(printf '%s' "$LPASS" | openssl passwd -apr1 -stdin)" > /etc/nginx/qaboard-local.htpasswd.new
  chown root:nginx /etc/nginx/qaboard-local.htpasswd.new; chmod 640 /etc/nginx/qaboard-local.htpasswd.new
  mv -f /etc/nginx/qaboard-local.htpasswd.new /etc/nginx/qaboard-local.htpasswd
  # The cookie that stands for the login once given (below): made from the password, so a new password ends it too;
  # 32 characters (128 bits), as a longer key no longer fits nginx's map at its default map_hash_bucket_size (64).
  LCOOKIE=$(printf 'local-cookie:%s' "$LPASS" | sha256sum | cut -c1-32)
fi
# Without a login to make it from, a random one nobody has: the browser login is then the only way in.
LCOOKIE=${LCOOKIE:-$(openssl rand -hex 16)}
# The local server through the tunnel, at its own name: never given the board's key (it has no use for it, and its
# logs needn't hold it); the viewer's address and https said so that its logins count and mark them as it should.
# Once the browser login is given, a cookie (30 days, renewed by each answer) lets the browser in without it: Chrome
# forgets a Basic login whenever an answer is 401 without a Basic challenge, which the FFF site's own "not signed in"
# answers are (data/account/me on every page), so without it the login box came back again and again.
if [ -n "$LOCAL_ADDRESS" ]; then
  cat >> /etc/nginx/conf.d/qaboard.conf <<CONF
map \$cookie_fff_local \$local_login { "$LCOOKIE" off; default "FFF local server"; }
server {
    listen 8080;
    server_name $LOCAL_ADDRESS;
    client_max_body_size 150m;
    access_log /var/log/nginx/qaboard-local.log qaboard;
    if (\$http_x_origin_verify != "$ORIGIN") { return 403; }
    auth_basic \$local_login;
    auth_basic_user_file /etc/nginx/qaboard-local.htpasswd;
    location / {
        proxy_pass http://127.0.0.1:$LOCAL_PORT;
        add_header Set-Cookie "fff_local=$LCOOKIE; Max-Age=2592000; Path=/; Secure; HttpOnly; SameSite=Lax";
        proxy_set_header Authorization "";
        include /etc/nginx/qaboard-proxy.conf;
        proxy_set_header X-QA-Key "";
        proxy_set_header X-Forwarded-Host \$host;
        proxy_set_header X-Forwarded-For \$viewer_ip;
        proxy_connect_timeout 5s;
        error_page 502 504 = @down;
    }
    location @down {
        default_type text/plain;
        return 502 "The local server isn't answering: the office's tunnel is down, or the local server isn't running.\n";
    }
}
CONF
fi
chmod 600 /etc/nginx/conf.d/qaboard.conf
systemctl reload-or-restart --no-block nginx
EOF
chmod 700 /usr/local/sbin/qaboard-config

# The board, with its name, accent and largest document, its key from the environment; with the office tunnel, the web
# terminal: the two ttyd's of the office machine as the tunnel brings them to 127.0.0.1 (none there: the board says the
# terminal isn't running).
TERM_ARGS=
if [ -n "${TERM_SECRET:-}" ]; then
  TERM_ARGS=" --term-host 127.0.0.1 --term-rw-port ${TERM_RW_PORT:-7781} --term-ro-port ${TERM_RO_PORT:-7782} --term-credential \${QABOARD_TERM_CREDENTIAL} --admin-key \${QABOARD_ADMIN_KEY}"
fi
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
ExecStart=$PY -u /opt/qaboard/server/qaboard.py serve --host 127.0.0.1 --port 8787 --db /var/lib/qaboard/qaboard.db --max-doc-mb $MAX_DOC_MB --name "$BOARD_NAME" --accent "$BOARD_ACCENT" --key \${QABOARD_KEY}$TERM_ARGS
Restart=always
RestartSec=5
MemoryMax=1500M

[Install]
WantedBy=multi-user.target
EOF

# The tunnel login (README "The office tunnel"): sshd, reached only through Systems Manager (AWS-StartSSHSession; the
# security group lets nothing in on 22), lets the user tunnel log in with the office's key alone and do nothing but
# listen on 127.0.0.1's three ports: no shell, no session, no forwarding out. Dead tunnels are dropped after 90 s, so the
# office's next try can listen again.
if [ -n "${TUNNEL_KEY_PARAM:-}" ]; then
  id tunnel >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /sbin/nologin \
    --comment 'QA board office tunnel' tunnel
  usermod -p '*' tunnel   # no password, but not "locked" (which sshd would refuse even with a key)
  install -d -m 755 -o root -g root /etc/ssh/qaboard-tunnel
  [ -e /etc/ssh/qaboard-tunnel/authorized_keys ] || install -m 644 -o root -g root /dev/null /etc/ssh/qaboard-tunnel/authorized_keys
  sed -i '/^# qaboard-tunnel begin/,/^# qaboard-tunnel end/d' /etc/ssh/sshd_config
  cat >> /etc/ssh/sshd_config <<EOF
# qaboard-tunnel begin (written by the QA board's configure.sh: never edit by hand)
Match User tunnel
    AuthorizedKeysFile /etc/ssh/qaboard-tunnel/authorized_keys
    AuthenticationMethods publickey
    AllowTcpForwarding remote
    PermitListen 127.0.0.1:${TERM_RW_PORT:-7781} 127.0.0.1:${TERM_RO_PORT:-7782} 127.0.0.1:${LOCAL_PORT:-13100}
    PermitOpen none
    GatewayPorts no
    AllowAgentForwarding no
    AllowStreamLocalForwarding no
    X11Forwarding no
    PermitTTY no
    PermitTunnel no
    MaxSessions 0
    ForceCommand /sbin/nologin
    ClientAliveInterval 30
    ClientAliveCountMax 3
# qaboard-tunnel end
EOF
  if sshd -t; then
    systemctl enable sshd
    systemctl reload-or-restart sshd
  else   # left out, and the rest still done: the board must start without its tunnel
    sed -i '/^# qaboard-tunnel begin/,/^# qaboard-tunnel end/d' /etc/ssh/sshd_config
    echo "configure.sh: sshd refused the tunnel's settings: no tunnel login" >&2
  fi
fi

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

# Started (or restarted, when run again: a few seconds without the board), nginx's settings rewritten by qaboard-config.
systemctl daemon-reload
systemctl enable nginx qaboard qaboard-backup.timer
systemctl restart qaboard
systemctl start nginx
systemctl start qaboard-backup.timer
