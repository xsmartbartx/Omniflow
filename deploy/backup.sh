#!/usr/bin/env bash
# Consistent backup of a docker-compose OmniFlow install (safe while it is running).
#
#   deploy/backup.sh [destination-dir]          # default: ./backups
#
# Schedule it (crontab -e):   17 2 * * *  cd /srv/omniflow && deploy/backup.sh /srv/backups
# The snapshot contains everything EXCEPT the master key. Keep OMNIFLOW_MASTER_KEY somewhere safe and
# separate — without it, stored secrets in a backup cannot be decrypted.
set -euo pipefail

dest="${1:-./backups}"
keep="${KEEP:-14}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$dest"

# 1. snapshot inside the container (VACUUM INTO: consistent, no downtime)
docker compose exec -T omniflow omniflow admin backup "/data/backups/omniflow-$stamp.db"

# 2. copy it out of the volume
docker compose cp "omniflow:/data/backups/omniflow-$stamp.db" "$dest/omniflow-$stamp.db"
for part in artifacts files; do # stored step outputs, and what file-* steps wrote
  if docker compose exec -T omniflow test -d "/data/backups/omniflow-$stamp.db.$part"; then
    docker compose cp "omniflow:/data/backups/omniflow-$stamp.db.$part" "$dest/omniflow-$stamp.db.$part"
  fi
done

# 3. verify the copy before trusting it, then prune old snapshots on both sides
docker compose exec -T omniflow omniflow admin verify-audit >/dev/null
docker compose exec -T omniflow sh -c "ls -1dt /data/backups/omniflow-*.db 2>/dev/null | tail -n +3 | while read -r f; do rm -rf \"\$f\" \"\$f.artifacts\" \"\$f.files\"; done"
ls -1dt "$dest"/omniflow-*.db 2>/dev/null | tail -n +$((keep + 1)) | while read -r old; do rm -rf "$old" "$old.artifacts" "$old.files"; done

echo "backup written: $dest/omniflow-$stamp.db"
