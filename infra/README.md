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
```

- `lib/qaboard-stack.ts`: the server, its data volume (kept if the server is replaced or the stack removed), its
  security group (8080 from CloudFront's origin-facing addresses only), daily snapshots (14 kept), the backups bucket,
  the two secrets, the certificate, distribution, VPC origin, WebACL and DNS record, and an alarm that moves the server
  to another host if its host fails. It looks up an existing VPC (with private subnets that reach the internet) and
  hosted zone, and reads the IP sets it allows; it changes none of them.
- `server/setup.sh`: the server's user data, run once at its first boot: the data volume, this repository's code at
  `ref`, nginx, the board's service, the nightly copy to the bucket and daily security updates (dnf-automatic). It is
  reached by Systems Manager only: no SSH, no key pair.
- The keys are in Secrets Manager: `<secretPrefix>/key` (the board's own key; made with a placeholder, its value put in
  once with `put-secret-value`) and `<secretPrefix>/origin-verify` (CloudFront's), read by the server each time the board
  starts. Nothing secret is in a file.

**Who gets in.** A browser from an address in one of the allowed IP sets needs no key: for FFF's board, the office's
fixed address (FFF's AdminIps, by ARN) and the addresses its admins register on tester.www-dev (an IP set FFF's site
keeps, its ARN in the parameter `/ffs/dev/admin-ip-set-arn`, read at each deploy; deploy after it exists). Claude sessions and
the board's watcher on changing addresses send the key, as `X-QA-Key` or `?key=`, which the board checks. The board's
web terminal can't reach a Claude Code machine from AWS: run it on the LAN board.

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

then restart the board on the server (below). `config/<name>.json` is git-ignored (it names the account and network);
the stack keeps a copy as the parameter `<secretPrefix>/deploy-config`. The server's image (`ami`, Amazon Linux 2023
ARM) is fixed in the settings, so a new image never replaces the server.

## Running it

The server's id is the stack output `QaBoardServer`.

- A shell: `aws ssm start-session --target <id>`.
- The board's log: `sudo journalctl -u qaboard -n 100`; nginx's `/var/log/nginx/qaboard.log` (no query strings).
- **Update the board's code**: `sudo qaboard-update` (the newest on main) or `sudo qaboard-update <commit>`.
- **New key**: `put-secret-value` as above, then `sudo systemctl restart qaboard`.
- **Backups**: the volume's snapshots (daily, 14 kept) and `s3://<QaBoardBackups>/nightly/qaboard.db` and
  `nightly/docs.tar.gz` (each night's kept 30 days), copied at 00:00 UTC by `qaboard-backup.timer`
  (`sudo systemctl start qaboard-backup` runs it at once).
- **Restore or copy a board in**: `sudo systemctl stop qaboard`; put `qaboard.db` (a copy made with sqlite's `.backup`)
  and `docs/` in `/var/lib/qaboard`; `sudo chown -R qaboard: /var/lib/qaboard`; `sudo systemctl start qaboard`.

## Cost

About $21 a month for a t4g.small: the server about $12, its disks and snapshots about $3, the WAF about $8 ($5 and
$1 a rule), the secrets $0.80, S3 and CloudFront pennies. There is no load balancer: the VPC origin reaches the server.
