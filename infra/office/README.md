# The office tunnel

`board-tunnel.sh` runs on the office machine (FFF's: "media", user claude, no sudo) and keeps one ssh login to the QA
board's server in AWS open, so that the board in AWS reaches two things that live in the office:

- the board's web terminal (the two ttyd's, 7781 typing and 7782 watching), served by the board at `/terminal/rw/` and
  `/terminal/ro/` (watching with the board's key, typing with the admin key too);
- the FFF local server (the container's 3100 here), at `https://<localAddress>/` (FFF: https://local.www-dev.funkyfriendsfactory.com/).

```
office: ssh -N -R 127.0.0.1:7781:… -R …:7782:… -R 127.0.0.1:13100:127.0.0.1:3100 tunnel@<server>
          │  ProxyCommand: aws ssm start-session --document-name AWS-StartSSHSession (IAM user QaBoardTunnel)
          ▼  (HTTPS out to Systems Manager: nothing is opened, here or on the server)
server: sshd, user tunnel (no shell, no session; may only listen on 127.0.0.1:7781, 7782, 13100)
          ◀── the board (--term-host 127.0.0.1 --term-rw-port 7781 --term-ro-port 7782)
          ◀── nginx's server block for <localAddress> ◀── CloudFront ◀── an admin's browser (the WAF's IP sets)
```

The local addresses don't change and stay the faster way in from the office: the terminal at
http://192.168.68.104:7781/terminal/rw/ and :7782/terminal/ro/, the local server at http://192.168.68.104:3100/ (and
http://127.0.0.1:3100/ on the machine, 13100 where a laptop forwards it). Through AWS, typing in the terminal goes to
Virginia and back: about 0.3 s slower per key.

While the tunnel is down, the board says the web terminal isn't running and the local server's address says "The local
server isn't answering"; nothing else is affected.

## Installing (once)

All in `~/docker/board-tunnel/` on the office machine. About 16 MB of disk: the Session Manager plugin (4.3 MB
download, 11 MB unpacked); the AWS CLI v2 is already installed (`/usr/local/bin/aws`; were it not, its user install,
`./aws/install -i ~/.local/aws-cli -b ~/.local/bin`, takes about 250 MB).

1. The scripts, from this folder:

   ```sh
   mkdir -p ~/docker/board-tunnel
   cp board-tunnel.sh board-tunnel.conf.example ~/docker/board-tunnel/
   chmod 755 ~/docker/board-tunnel/board-tunnel.sh
   ```

2. The Session Manager plugin, without sudo (the AWS CLI finds it on the PATH board-tunnel.sh sets):

   ```sh
   mkdir -p ~/.local/opt/session-manager-plugin ~/.local/bin
   curl -fsSLo /tmp/session-manager-plugin.deb \
     https://s3.amazonaws.com/session-manager-downloads/plugin/latest/ubuntu_64bit/session-manager-plugin.deb
   dpkg-deb -x /tmp/session-manager-plugin.deb ~/.local/opt/session-manager-plugin
   ln -sf ~/.local/opt/session-manager-plugin/usr/local/sessionmanagerplugin/bin/session-manager-plugin ~/.local/bin/
   rm /tmp/session-manager-plugin.deb
   ~/.local/bin/session-manager-plugin --version
   ```

3. The tunnel's own ssh key (used for nothing else); its public half is the board's config `tunnelPublicKey`
   (`config/fff.json`), deployed as the parameter `/qaboard/fff/tunnel-public-key`:

   ```sh
   ssh-keygen -t ed25519 -N '' -C qaboard-tunnel@media -f ~/.ssh/qaboard_tunnel
   cat ~/.ssh/qaboard_tunnel.pub
   ```

4. Its settings: `cp board-tunnel.conf.example board-tunnel.conf` and set `INSTANCE_ID` (the stack's output
   `QaBoardServer`).

5. The access key, by Raymond (below).

6. Started at each boot, and now:

   ```sh
   (crontab -l; echo '@reboot /home/claude/docker/board-tunnel/board-tunnel.sh >/dev/null 2>&1') | crontab -
   setsid nohup ~/docker/board-tunnel/board-tunnel.sh >/dev/null 2>&1 < /dev/null &
   ```

## The access key (Raymond)

The IAM user `QaBoardTunnel` (the stack's output `QaBoardTunnelUser`) may only start an SSH session on the board's
server and end its own sessions. Its access key is made by hand, never by the stack, and goes straight into the office
machine's `~/.aws/credentials` as the profile `qaboard-tunnel`: nothing is shown on the screen.

From a computer signed in to the ffs-dev account as an admin (`aws sso login --profile ffs-dev`) that can ssh to the
office machine:

```sh
aws iam create-access-key --user-name QaBoardTunnel --profile ffs-dev \
    --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text \
  | ssh claude@192.168.68.104 'read -r id secret && umask 077 &&
      aws configure set aws_access_key_id "$id" --profile qaboard-tunnel &&
      aws configure set aws_secret_access_key "$secret" --profile qaboard-tunnel &&
      aws configure set region us-east-1 --profile qaboard-tunnel && echo stored'
```

On the office machine itself, signed in there as an admin, the same without the ssh:

```sh
aws iam create-access-key --user-name QaBoardTunnel --profile ffs-dev \
    --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text \
  | sh -c 'read -r id secret && umask 077 &&
      aws configure set aws_access_key_id "$id" --profile qaboard-tunnel &&
      aws configure set aws_secret_access_key "$secret" --profile qaboard-tunnel &&
      aws configure set region us-east-1 --profile qaboard-tunnel && echo stored'
```

Check it (prints only the user's ARN): `aws sts get-caller-identity --profile qaboard-tunnel --query Arn --output text`.

**Rotating it** (a user can have two keys, so the tunnel never stops for long):

1. `aws iam list-access-keys --user-name QaBoardTunnel --profile ffs-dev` and note the old key's id.
2. Make the new one with the command above (it overwrites the profile).
3. `~/docker/board-tunnel/board-tunnel.sh stop`, then start it again (step 6 above), and check it (below).
4. `aws iam delete-access-key --user-name QaBoardTunnel --access-key-id <the old id> --profile ffs-dev`.

**A new ssh key**: make it (step 3), put its public half in `tunnelPublicKey`, deploy (a parameter change: the server
isn't touched), restart the board on the server (`sudo systemctl restart qaboard`, which reads it), then restart the
tunnel.

## Checking and stopping

- `~/docker/board-tunnel/board-tunnel.sh status`: whether it runs, and the log's last lines
  (`~/docker/board-tunnel/board-tunnel.log`, moved to `.log.1` past 2 MB). A tunnel that ends is tried again after 10 s;
  `Error: remote port forwarding failed` just after a break means the server hasn't yet dropped the dead one (it does
  within 90 s).
- From an admin's browser: https://local.www-dev.funkyfriendsfactory.com/ shows the local server (with its orange
  LOCAL mark), and the board's terminal tab shows the terminal.
- On the server (`aws ssm start-session --target <QaBoardServer>`): `sudo ss -ltnp | grep -E ':(7781|7782|13100) '`
  shows the three ports held by sshd, and `sudo journalctl -u sshd -n 20` the tunnel's logins.
- **Stopping it**: `~/docker/board-tunnel/board-tunnel.sh stop` (it starts again at the next boot unless the crontab
  line is removed: `crontab -e`). To shut it out from AWS instead: `aws iam update-access-key --user-name QaBoardTunnel
  --access-key-id <id> --status Inactive --profile ffs-dev`.
