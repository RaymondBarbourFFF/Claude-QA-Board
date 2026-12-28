#!/usr/bin/env bash
# board-tunnel.sh: the office tunnel to the QA board's server in AWS (infra/office/README.md). It keeps one ssh login,
# as the server's user tunnel, through a Systems Manager session (AWS-StartSSHSession: no port is open on the server),
# that brings three of this machine's ports to the server's 127.0.0.1, where the board and its nginx reach them:
#   7781, 7782   the web terminal's ttyd's (typing, watching), served by the board at /terminal/rw/ and /terminal/ro/
#   13100        the FFF local server (here on LOCAL_PORT), at https://<localAddress>/
# Nothing here changes: the terminal and local server keep their own addresses on this machine and the LAN.
#
#   board-tunnel.sh [run]    the loop (crontab @reboot): reconnects 10 s after the tunnel ends; one at a time (flock)
#   board-tunnel.sh stop     stops the loop and its tunnel (until the next run or reboot)
#   board-tunnel.sh status   whether it runs, and the log's end
#
# Its settings are board-tunnel.conf beside it (board-tunnel.conf.example says what each is); its log board-tunnel.log,
# moved to board-tunnel.log.1 past 2 MB.
set -u
DIR=$(cd "$(dirname "$0")" && pwd)
CONF=${BOARD_TUNNEL_CONF:-$DIR/board-tunnel.conf}
LOG=$DIR/board-tunnel.log
PIDFILE=$DIR/board-tunnel.pid
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"

case "${1:-run}" in
  stop)
    pid=$(cat "$PIDFILE" 2>/dev/null) || { echo "not running"; exit 0; }
    if kill -0 "$pid" 2>/dev/null; then
      kids=$(pgrep -P "$pid")
      kill "$pid" $kids 2>/dev/null
      echo "$(date -Is) stopped by hand" >> "$LOG"
      echo "stopped"
    else
      echo "not running"
    fi
    rm -f "$PIDFILE"
    exit 0 ;;
  status)
    pid=$(cat "$PIDFILE" 2>/dev/null)
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      if pgrep -P "$pid" -x ssh >/dev/null; then echo "running (loop $pid), ssh connected or connecting"; else echo "running (loop $pid), waiting to reconnect"; fi
    else
      echo "not running"
    fi
    tail -n 5 "$LOG" 2>/dev/null
    exit 0 ;;
  run) ;;
  *) echo "usage: $0 [run|stop|status]" >&2; exit 2 ;;
esac

# shellcheck source=/dev/null
. "$CONF"
: "${INSTANCE_ID:?board-tunnel.conf: INSTANCE_ID}" "${KEY:?board-tunnel.conf: KEY}"
LOCAL_PORT=${LOCAL_PORT:-3100}
PROFILE=${PROFILE:-qaboard-tunnel}
REGION=${REGION:-us-east-1}

exec 9>"$DIR/.board-tunnel.lock"
flock -n 9 || exit 0
echo $$ > "$PIDFILE"
trap 'kill $(jobs -p) 2>/dev/null; rm -f "$PIDFILE"; exit 0' TERM INT

while true; do
  [ -f "$LOG" ] && [ "$(stat -c %s "$LOG")" -gt 2000000 ] && mv -f "$LOG" "$LOG.1"
  echo "$(date -Is) connecting to $INSTANCE_ID" >> "$LOG"
  # Its own key and known hosts (an instance's own entry: a new server is a new id); the lock's descriptor closed, so a
  # leftover ssh never holds it. ExitOnForwardFailure: if a port is still held by a tunnel the server hasn't yet seen
  # die (it drops dead ones after 90 s), this one ends and the loop tries again.
  ssh -N -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes \
    -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
    -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$DIR/known_hosts" \
    -o ProxyCommand="aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=22 --profile $PROFILE --region $REGION" \
    -R 127.0.0.1:7781:127.0.0.1:7781 \
    -R 127.0.0.1:7782:127.0.0.1:7782 \
    -R 127.0.0.1:13100:127.0.0.1:"$LOCAL_PORT" \
    tunnel@"$INSTANCE_ID" >> "$LOG" 2>&1 9>&- &
  wait $!
  rc=$?
  echo "$(date -Is) the tunnel ended (ssh exit $rc): again in 10 s" >> "$LOG"
  sleep 10 9>&- &
  wait $!
done
