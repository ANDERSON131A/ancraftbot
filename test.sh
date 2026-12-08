#!/usr/bin/env bash
# test.sh — 完整測試:單元套件(node:test,零網路守衛 + 資料目錄隔離)+ E2E 煙霧
# 用法: sh test.sh
set -e
cd "$(dirname "$0")"

if [ ! -d node_modules/up70 ]; then
    echo "[test] 內核套件尚未安裝:請先執行 sh sync-core.sh"; exit 1
fi

echo "[test] 單元套件(node:test,零網路守衛開啟,資料目錄隔離)..."
node --test test/

echo "[test] E2E 煙霧(mock-cli 平台:終端機接入 + 第一方指令插件;資料目錄與插件目錄隔離,不動真實 tempjson)..."
# 使用者插件目錄指向空目錄:E2E 不受本機 plugins/ 內容影響
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/plugins"
code=0
out=$(printf '#general alice:你好\n!ping\n/quit\n' \
    | BOT_PLATFORMS=mock-cli UP70_DATA_DIR="$tmp/data" UP70_PLUGINS_DIR="$tmp/plugins" node index.mjs 2>&1) || code=$?

fail=0
check(){ if echo "$out" | grep -q -- "$2"; then echo "  PASS  $1"; else echo "  FAIL  $1"; fail=1; fi; }

if [ "$code" -eq 0 ]; then echo "  PASS  優雅關機(exit 0)"; else echo "  FAIL  結束碼 $code"; fail=1; fi
# 插件:內核第一方(commands、transport)+ 功能目錄裡的每一支。期望值從功能目錄算出來,功能每多一支不必改這裡
# (只用 shell 內建:不以 ls | xargs | sed 接管線,那種寫法在某些環境的管線輸出下會卡住)
features=""
for file in src/features/*.mjs; do
    name=${file##*/}
    features="$features${features:+ }${name%.mjs}"
done
count=0
for name in $features; do count=$((count + 1)); done
expected=$(( 2 + count ))
loaded=$(echo "$out" | grep -a "個插件:" | head -1)
ids=${loaded#*個插件:}
check "插件數 = 內核第一方 2 支 + 功能目錄 $count 支" "已載入 $expected 個插件:"
for id in commands transport $features; do
    case ", $ids," in
        *", $id,"*) echo "  PASS  插件已載入: $id" ;;
        *) echo "  FAIL  插件未載入: $id"; fail=1 ;;
    esac
done
check "指令分流: !ping"             "Pong"
check "對話經接入層進入內核"        "box \[TALK\]"
check "組裝日誌"                    "\[host\] 已上線:mock-cli"
archived=$(UP70_DATA_DIR="$tmp/data" node --input-type=module -e "
import { ContextBoxFile } from './src/core/index.mjs';
const { topics } = await ContextBoxFile.loadTopics('general', { dataDir: process.env.UP70_DATA_DIR });
console.log(topics.flatMap(t => t.msgs.map(m => String(m.content))).includes('你好') ? 'ARCHIVED' : 'MISSING');
" 2>&1)
if echo "$archived" | grep -q "^ARCHIVED"; then echo "  PASS  輸入已歸檔(隔離目錄)"; else echo "  FAIL  歸檔檢查: $archived"; fail=1; fi

if [ "$fail" -eq 0 ]; then echo "[test] 全部通過 ✓"; else echo "[test] 有項目失敗 ✗"; echo "$out" | tail -15; exit 1; fi
