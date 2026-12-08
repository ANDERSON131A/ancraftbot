#!/usr/bin/env bash
# start.sh — 啟動 bot(前景執行,Ctrl+C 優雅離開)
# 用法: sh start.sh
#
# Exit code 契約(index.mjs 慣例):
#   exit 0 = 正常停止 · exit 1 = 非預期錯誤(套件未安裝、缺少 token、登入失敗、啟動失敗、關機保險絲)
# 長期部署建議交給程序監督器(pm2 / systemd / tmux 迴圈),依上述契約設定重啟規則
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
    echo "[start] 找不到 node,請先安裝 Node.js(20 以上)"; exit 1
fi
if [ ! -d node_modules/up70 ]; then
    echo "[start] 內核套件尚未安裝,自動執行 sh sync-core.sh …"
    sh sync-core.sh
elif [ ! -d node_modules/discord.js ]; then
    echo "[start] 依賴未安裝,自動執行 npm install …"
    npm install
fi

echo "[start] 啟動中(node index.mjs)— Ctrl+C 離開"
node index.mjs
