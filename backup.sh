#!/usr/bin/env bash
# backup.sh — 把運行期資料目錄打包成備份。
# 資料全是 JSON 檔(atomicWrite:任何時刻磁碟上只有完整的新版或舊版),線上備份也安全;
# 想要完全靜止的快照,先停機再備份也可以。
# 用法:sh backup.sh [輸出檔]   (資料目錄以 UP70_DATA_DIR 為準,預設 ./tempjson;輸出預設 backups/ 下的 zip)
set -e
cd "$(dirname "$0")"

data="${UP70_DATA_DIR:-tempjson}"
if [ ! -d "$data" ]; then
    echo "[backup] 資料目錄不存在:$data(還沒有任何運行資料,無東西可備份)"; exit 1
fi

mkdir -p backups
out="${1:-backups/ancraft-bot-$(date +%Y%m%d-%H%M%S).zip}"

# 單一行程鎖(bot.lock)與延遲落盤的暫存檔不進備份
if command -v zip >/dev/null 2>&1; then
    zip -r "$out" "$data" -x '*/bot.lock' '*/.tmp*' >/dev/null
elif [ -x /c/Windows/System32/tar.exe ]; then
    # Windows 內建的 bsdtar:依副檔名自動選 zip 格式
    /c/Windows/System32/tar.exe -a -cf "$out" --exclude '*/bot.lock' --exclude '*/.tmp*' "$data" >/dev/null
else
    out="${out%.zip}.tar.gz"
    tar -czf "$out" --exclude='*/bot.lock' --exclude='*/.tmp*' "$data"
fi

echo "[backup] 已備份 $data → $out($(du -h "$out" | cut -f1))"
echo "[backup] 還原:把壓縮檔裡的內容解回資料目錄(預設 ./tempjson)即可,檔案形狀與版本相容。"
