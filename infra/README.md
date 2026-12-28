# The QA board in AWS

A small CDK app that runs a board on a server of its own in an AWS account, behind CloudFront, deployed on its own
(`npx cdk deploy`), apart from anything else in that account. The Funky Friends Factory board runs this way at
https://qaboard.www-dev.funkyfriendsfactory.com/ (its settings `config/fff.json`).

## How it fits together

```
browser / Claude session ──HTTPS──▶ CloudFront <address>
        WAF: the IP sets in allowIpSetArns and allowIpSetParameters (browsers need no key there), or a request carrying a key
             (X-QA-Key header or ?key=), at most 2000 in 5 minutes from one address; anyone else server/blocked.html
                         │  VPC origin (no public address anywhere), X-Origin-Verify: <Secrets Manager's key>
                         ▼
        the server (t4g.small, a private subnet): nginx :8080 refuses a request without X-Origin-Verify,
        gives one with no key the board's key, passes the rest on
                         ▼
        127.0.0.1:8787  server/qaboard.py (systemd service qaboard), its data on its own volume:
                         /var/lib/qaboard/qaboard.db and docs/
                         its web terminal: 127.0.0.1:7781 and 7782 ◀─┐
        <localAddress>: nginx's second server block ▶ 127.0.0.1:13100 ◀─┤ the office tunnel (sshd, user tunnel,
                                                                        │ through Systems Manager)
                                                  office machine: board-tunnel.sh (ttyd's, the FFF local server)
```

- `lib/qaboard-stack.ts`: the server, its data volume (kept if the server is replaced or the stack removed), its
  security group (8080 from CloudFront's origin-facing addresses only), daily snapshots (14 kept), the backups bucket,
  the two secrets, the certificate, distribution, VPC origin, WebACL and DNS record, and an alarm that moves the server
  to another host if its host fails. It looks up an existing VPC (with private subnets that reach the internet) and
  hosted zone, and reads the IP sets it allows; it changes none of them.
- `server/setup.sh` and `server/configure.sh`: the server's user data, run once at its first boot. setup.sh does what is
  done once: the packages and daily security updates (dnf-automatic), the data volume, this repository's code at `ref`.
  configure.sh does the rest, and can be run again on the running server (the Systems Manager document
  `<stackName>-configure`, below): nginx, the board's service, the tunnel login, qaboard-update and the nightly copy to
  the bucket. The server is reached by Systems Manager only: no port 22 open, no key pair.
- `office/`: the office end of the tunnel (`board-tunnel.sh`, its README).
- The keys are in Secrets Manager: `<secretPrefix>/key` (the board's own key; made with a placeholder, its value put in
  once with `put-secret-value`) and `<secretPrefix>/origin-verify` (CloudFront's), and with the tunnel
  `<secretPrefix>/term-credential` (the ttyd's `user:password`) and `<secretPrefix>/admin-key` (typing in the terminal),
  both made with placeholders too, read by the server each time the board starts. Nothing secret is in a file.

**Who gets in.** A browser from an address in one of the allowed IP sets needs no key: for FFF's board, the office's
fixed address (FFF's AdminIps, by ARN) and the addresses its admins register on tester.www-dev (an IP set FFF's site
keeps, its ARN in the parameter `/ffs/dev/admin-ip-set-arn`, read at each deploy; deploy after it exists). Claude sessions and
the board's watcher on changing addresses send the key, as `X-QA-Key` or `?key=`, which the board checks. The WAF lets a
key in only for the board's address: nothing behind the local server's address checks it, so that address is the IP
sets' alone.

## The office tunnel

With `tunnelPublicKey` in the settings (leave it, `tunnelUserName` and `localAddress` out for none), the office machine
(`office/README.md`) keeps an ssh login open to the server, as its user `tunnel`, through a Systems Manager session
(`AWS-StartSSHSession`: no port is opened on the server, nor at the office), and brings three of its ports to the
server's 127.0.0.1:

- 7781 and 7782, the web terminal's ttyd's: the board runs with `--term-host 127.0.0.1 --term-rw-port 7781
  --term-ro-port 7782 --term-credential … --admin-key …` and serves them at `/terminal/rw/` (typing: the admin key) and
  `/terminal/ro/` (watching: the board's key). nginx sends a request for `/terminal/rw` on only with the admin key in
  its address or the cookie the board gives for it: behind nginx every request comes from 127.0.0.1, which the board
  would otherwise take for its own computer and let type with the board's key alone.
- 13100, the FFF local server (`localAddress`, https://local.www-dev.funkyfriendsfactory.com/): a second distribution
  with its own certificate and DNS record, the same VPC origin, WAF and response headers, nothing cached; nginx's server
  block for that name passes it on with the viewer's Host, address (X-Forwarded-For) and `X-Forwarded-Proto: https`,
  websockets and an hour's timeout, and never the board's key. Its admin logs in with the password alone (the local
  server runs with `ADMIN_TWO_STEP=off`), so only the WAF's IP sets keep others out.

The pieces: the IAM user `tunnelUserName` (default `<stackName>Tunnel`; the output `QaBoardTunnelUser`) may only start a
session on this server with `AWS-StartSSHSession` (`ssm:SessionDocumentAccessCheck`: not even a shell) and end or
resume its own; its access key is made by hand (`office/README.md`), never by the stack. The office's public key is the
parameter `<secretPrefix>/tunnel-public-key` (from `tunnelPublicKey`; a value starting `PLACEHOLDER` lets no one in),
read into the tunnel login's `authorized_keys` at each start of the board (`restrict,port-forwarding` and a
`permitlisten` for each port), so a new key needs a deploy and `sudo systemctl restart qaboard`, never a new server.
sshd's `Match User tunnel` allows remote forwarding to those three ports alone, no session and no TTY, and drops a dead
tunnel after 90 s.

While the tunnel is down the board says the terminal isn't running, and the local server's address that it isn't
answering. Typing through AWS goes by Virginia: about 0.3 s slower per key than the office's own addresses
(http://192.168.68.104:7781/terminal/rw/, the local server at http://192.168.68.104:3100/), which stay, and stay the
faster way in from the office.

## Deploying

Needs Node 20+ and credentials for the account (`aws sso login --profile <profile>`; check `aws sts get-caller-identity`).

```sh
cd infra
npm install
cp config/example.json config/<name>.json     # or: aws ssm get-parameter --name <secretPrefix>/deploy-config
AWS_PROFILE=<profile> npm test                 # cdk synth (its lookups need the credentials) and the checks
AWS_PROFILE=<profile> npx cdk deploy -c config=<name>
aws secretsmanager put-secret-value --secret-id <secretPrefix>/key --secret-string '<the board key>'
```

then restart the board on the server (below), and with the tunnel put `<secretPrefix>/term-credential` and
`<secretPrefix>/admin-key` the same way. `config/<name>.json` is git-ignored (it names the account and network);
the stack keeps a copy as the parameter `<secretPrefix>/deploy-config`. The server's image (`ami`, Amazon Linux 2023
ARM) is fixed in the settings, so a new image never replaces the server.

## Running it

The server's id is the stack output `QaBoardServer`.

- A shell: `aws ssm start-session --target <id>`.
- **After a deploy that changes `server/configure.sh` or the settings it is given** (user data runs only at the first
  boot; a change to it stops and starts the server, which then runs as before): `aws ssm send-command --document-name
  <QaBoardConfigure> --document-version '$LATEST' --instance-ids <id>`, then `aws ssm get-command-invocation
  --command-id <its id> --instance-id <id>` to see it finish. It rewrites the settings, scripts and services and restarts
  the board (a few seconds); it leaves the disk and the board's code alone.
- The board's log: `sudo journalctl -u qaboard -n 100`; nginx's `/var/log/nginx/qaboard.log` (no query strings).
- **Update the board's code**: `sudo qaboard-update` (the newest on main) or `sudo qaboard-update <commit>`.
- **New key** (the board's, the terminal's credential or admin key): `put-secret-value` as above, then
  `sudo systemctl restart qaboard`.
- **Backups**: the volume's snapshots (daily, 14 kept) and `s3://<QaBoardBackups>/nightly/qaboard.db` and
  `nightly/docs.tar.gz` (each night's kept 30 days), copied at 00:00 UTC by `qaboard-backup.timer`
  (`sudo systemctl start qaboard-backup` runs it at once).
- **Restore or copy a board in**: `sudo systemctl stop qaboard`; put `qaboard.db` (a copy made with sqlite's `.backup`)
  and `docs/` in `/var/lib/qaboard`; `sudo chown -R qaboard: /var/lib/qaboard`; `sudo systemctl start qaboard`.

## Cost

About $22 a month for a t4g.small: the server about $12, its disks and snapshots about $3, the WAF about $8 ($5 and
$1 a rule; the local server's distribution shares it), the secrets $0.40 each ($1.60 with the tunnel), S3, CloudFront and
Systems Manager's sessions pennies. There is no load balancer: the VPC origin reaches the server.
