// paths.mjs — 啟動殼與 host 共用的路徑解析(皆為絕對路徑,不受工作目錄影響)
// 內核的預設值是相對於工作目錄的(./tempjson、./plugins、./plugins.d)。本 repo 的啟動殼會先切換到
// repo 根目錄(.env 的位置只能相對於工作目錄),路徑仍然明確算出來交給內核 ——
// 測試與其他呼叫端不必切換工作目錄就能組裝

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// repo 根目錄(本檔位於 <repo>/src/host/,往上兩層)
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// 內核套件的安裝位置:第一方插件(plugins.d/)隨套件發佈,組裝時以絕對路徑交給內核。
// 以套件自己的 package.json 定位 —— 套件的內部路徑只出現在 src/core/。
// 套件未安裝時回傳 null:啟動殼據此給出下一步,而不是讓「模組找不到」的堆疊淹沒使用者
export function coreRoot() {
    try {
        return path.dirname(createRequire(import.meta.url).resolve('up70/package.json'));
    } catch {
        return null;
    }
}

// 內核套件的打包來源(vendor/up70-build.json,由 sh sync-core.sh 寫入):version、sha、dirty、packedAt。
// 版本號在發佈前不會變,「現在跑的是哪一版內核」以這份紀錄為準;沒有紀錄(日後改以版號依賴)回 null
export function coreBuild() {
    try {
        return JSON.parse(fs.readFileSync(path.join(ROOT, 'vendor', 'up70-build.json'), 'utf8'));
    } catch {
        return null;
    }
}

const pick = (override, env, name, fallback) => (override ?? env[name]) || fallback;

// 運行期資料目錄:選項 > UP70_DATA_DIR > <repo>/tempjson
export function dataDir(override, env = process.env) {
    return pick(override, env, 'UP70_DATA_DIR', path.join(ROOT, 'tempjson'));
}

// 使用者插件目錄:選項 > UP70_PLUGINS_DIR > <repo>/plugins
export function pluginsDir(override, env = process.env) {
    return pick(override, env, 'UP70_PLUGINS_DIR', path.join(ROOT, 'plugins'));
}

// 第一方插件目錄:選項 > UP70_PLUGINS_D_DIR > 內核套件裡的 plugins.d(第一方插件隨套件發佈)。
// 套件未安裝時回傳 undefined:交給內核沿用它自己的預設值
export function firstPartyDir(override, env = process.env) {
    const core = coreRoot();
    return pick(override, env, 'UP70_PLUGINS_D_DIR', core ? path.join(core, 'plugins.d') : undefined);
}

// 本 repo 的功能插件目錄(進版控):選項 > 環境變數 > <repo>/src/features。
// 載入順序 = 內核第一方 → 本 repo 的功能 → 使用者插件,三者 id 衝突時後載入者報錯、不覆蓋
export function featuresDir(override, env = process.env) {
    return pick(override, env, 'BOT_FEATURES_DIR', path.join(ROOT, 'src', 'features'));
}
