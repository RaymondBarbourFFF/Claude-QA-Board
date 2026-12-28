# The QA board's server (infra/README.md, lib/qaboard-stack.ts): the first part of its user data, run once at its first
# boot after lib/qaboard-stack.ts has set REGION, VOLUME_ID, BUCKET, the secrets' names, BOARD_REPO, BOARD_REF and the
# board's settings; server/configure.sh follows it in the same user data. Amazon Linux 2023, ARM. This part sets up
# what is done once:
#   - the packages, and security updates installed daily (dnf-automatic);
#   - the data disk (its own EBS volume, kept if the server is replaced) at /var/lib/qaboard: qaboard.db and docs/;
#   - the board's code, this repository at BOARD_REF in /opt/qaboard.
# configure.sh then writes the settings, the scripts and the services, and can be run again on a running server (the
# stack's Systems Manager document <stackName>-configure), as user data never is.
set -euxo pipefail

dnf install -y git nginx dnf-automatic cronie-noanacron || dnf install -y git nginx dnf-automatic
dnf install -y python3.12 || dnf install -y python3.11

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

