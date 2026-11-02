#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR=/var/backups/sensenova
CNF=/root/.backup.cnf
DB=sensenova_proxy

mkdir -p "$BACKUP_DIR"
TS=$(date +%Y%m%d_%H%M%S)
FILE="$BACKUP_DIR/sensenova_${TS}.sql.gz"

# 一致性快照(InnoDB), 跳过表空间权限, gzip 压缩
mysqldump --defaults-extra-file="$CNF" --single-transaction --no-tablespaces --quick --routines --events "$DB" | gzip -9 > "$FILE"

# 保留最近 7 天(每日一份, 约 7 份), 更早的删除
find "$BACKUP_DIR" -name 'sensenova_*.sql.gz' -mtime +6 -delete

echo "$(date -Iseconds) $FILE $(stat -c%s "$FILE") bytes" >> "$BACKUP_DIR/backup.log"
