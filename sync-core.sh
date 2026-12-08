#!/usr/bin/env bash
# sync-core.sh — 以本機的 up70 原始碼打包成套件並安裝(不連網、不發佈)
# 用法: sh sync-core.sh [up70 原始碼路徑]        預設 ../up70,也可用環境變數 UP70_SRC 指定
#
# 做的事:npm pack(純本機)→ 移除已安裝的舊套件 → 安裝新 tarball → 記下打包來源。
# 版本號在發佈前不會變(目前 up70@1.0.0),「現在跑的是哪一版內核」只記在 vendor/up70-build.json;
# npm 對同名的 file: 依賴不會重新解壓,所以先移除再安裝。
# npm pack 只排除版控外的東西:金鑰(.env)、使用者插件(plugins/)與生產資料(tempjson/)不會進 tarball;
# 內核的測試、工具與文件會一併進套件(內核補上 files 白名單後自然變小)。
#
# Exit code 契約:0 = 完成 · 1 = 失敗(找不到來源、不是 up70、打包或安裝失敗)
set -e
cd "$(dirname "$0")"

SRC="${1:-${UP70_SRC:-../up70}}"
if [ ! -f "$SRC/package.json" ]; then
    echo "[sync-core] 找不到 up70:$SRC(用法:sh sync-core.sh [up70 原始碼路徑],或設 UP70_SRC)"; exit 1
fi
# 給 node 用的路徑一律是 Windows 風格(E:/…):Git Bash 的 /e/… 只有殼層自己看得懂
SRC_WIN=$(cygpath -m "$SRC" 2>/dev/null || echo "$SRC")

name=$(node -p "require(process.argv[1]).name" "$SRC_WIN/package.json")
if [ "$name" != "up70" ]; then
    echo "[sync-core] $SRC 不是 up70(套件名稱:$name)"; exit 1
fi
version=$(node -p "require(process.argv[1]).version" "$SRC_WIN/package.json")

echo "[sync-core] 打包 $SRC(up70@$version)…"
mkdir -p vendor
rm -f vendor/up70-*.tgz
tgz=$(npm pack "$SRC_WIN" --pack-destination vendor --loglevel=error)
if [ ! -f "vendor/$tgz" ]; then
    echo "[sync-core] 打包失敗:找不到 vendor/$tgz"; exit 1
fi

rm -rf node_modules/up70
npm install --prefer-offline --no-audit --no-fund --save-exact "./vendor/$tgz" --loglevel=error

# 打包來源:commit 與工作樹狀態(打包的是工作樹,未提交的變更也會進 tarball)
sha=$(git -C "$SRC" rev-parse --short HEAD 2>/dev/null || echo unknown)
dirty=$(git -C "$SRC" status --porcelain 2>/dev/null | grep -c . || true)
node -e "
const fs = require('node:fs');
const [version, sha, dirty, tarball] = process.argv.slice(1);
fs.writeFileSync('vendor/up70-build.json', JSON.stringify({
    version, sha, dirty: Number(dirty) > 0, tarball, packedAt: new Date().toISOString()
}, null, 4) + '\n');
" "$version" "$sha" "$dirty" "$tgz"

echo "[sync-core] up70@$version 已安裝 → node_modules/up70(打包自 commit $sha,工作樹$([ "$dirty" -eq 0 ] && echo 乾淨 || echo 含未提交的變更))"
