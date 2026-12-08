#!/usr/bin/env bash
# dryrun.sh — 半實連彩排:真實 .env、真登入、真收訊息與歷史,但「對平台零寫入」
# 用法: sh dryrun.sh        (Ctrl+C 結束)
#
# 政策(與 up70 的 dry run 同一條):對外部只讀。回覆、指令回應與刪除一律攔下,改為終端機呈現。
# 作法:
#   BOT_DRY_RUN=1   所有接入層以唯讀組裝
#   UP70_DRY_RUN=1  內核的第一方傳輸插件據此不啟動
#   資料目錄與使用者插件目錄都用隔離的複本 —— 生產資料零接觸,彩排完即丟
# 保證範圍:平台零寫入由接入層自己保證(有測試釘住)。插件自己的對外請求不在此保證內 ——
#   up70 的唯讀網路守衛(test/_net-readonly.mjs)沒有隨行;彩排時建議讓 plugins/ 維持空白,
#   或只放確定唯讀的插件
set -e
cd "$(dirname "$0")"

if [ ! -d node_modules/up70 ]; then
    echo "[dryrun] 內核套件尚未安裝:請先執行 sh sync-core.sh"; exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/data" "$work/plugins"
# 插件目錄:與 PluginLoader 的掃描同規則(頂層、.mjs/.js、不遞迴)
if [ -d plugins ]; then
    find plugins -maxdepth 1 \( -name '*.mjs' -o -name '*.js' \) -exec cp {} "$work/plugins/" \;
fi

echo "[dryrun] 彩排:真實 .env、真登入、真收訊息;資料與插件目錄為隔離複本;對平台零寫入"
BOT_DRY_RUN=1 UP70_DRY_RUN=1 UP70_DATA_DIR="$work/data" UP70_PLUGINS_DIR="$work/plugins" node index.mjs
