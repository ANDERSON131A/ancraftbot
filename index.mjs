// index.mjs — 啟動殼(薄)
// 組裝與生命週期收斂於 src/host/boot.mjs(boot),本檔僅負責:
//   1. 切換到 repo 根目錄(.env 只能相對於工作目錄載入),首次啟動以 .env.example 建立 .env,載入 .env
//   2. 內核套件就緒檢查 → 依 BOT_PLATFORMS 組裝
//   3. 綁定作業系統訊號與接入層的 close 事件至確定性關機與結束碼契約
// 執行:node index.mjs(任何工作目錄皆可)
//
// 進程壽命契約(與內核的 index.js 一致,監督器對照):
//   exit 0 = 正常停止 · exit 1 = 非預期錯誤(套件未安裝、缺少 token、登入失敗、啟動失敗、關機卡死保險絲)
//   關閉流程具防重入保護:SIGINT、SIGTERM 與接入層的 close 導向同一個 shutdown,重複訊號只進一次

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { coreRoot, coreBuild } from './src/host/paths.mjs';

// .env 與預設資料目錄都以 repo 根目錄為準(本檔位於 repo 根目錄)
process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url))));

const core = coreRoot();
if (!core) {
    console.error('[host] 找不到內核套件 up70:請先執行 sh sync-core.sh');
    process.exit(1);
}
// 版本號在內核發佈前不會變:啟動時記下這份套件打包自哪個 commit
const build = coreBuild();
if (build) console.log(`[host] 內核套件:up70@${build.version}(打包自 commit ${build.sha}${build.dirty ? ',含未提交的變更' : ''};${build.packedAt})`);

// 首次啟動:.env 不存在時以 .env.example 建立初值(本 repo 的欄位:平台設定 + 內核設定)。
// 之後的載入與修復都交給內核的 envBootstrap;wx 旗標保證既有的 .env 永不被覆寫
try {
    fs.writeFileSync('.env', fs.readFileSync('.env.example'), { mode: 0o600, flag: 'wx' });
    console.log('[host] 已以 .env.example 建立 .env:請填入 DISCORD_BOT_TOKEN 後重新啟動');
} catch (error) {
    if (error.code !== 'EEXIST') throw error;
}

await import('./src/core/env.mjs');                        // 第一個載入:.env 在任何內核模組求值前就緒
const { boot } = await import('./src/host/boot.mjs');
const { parsePlatformList } = await import('./src/host/platforms.mjs');

const FUSE_MS = 8000;                                     // 關機保險絲:與內核的 index.js 同一契約

async function main() {
    const app = await boot({ platforms: parsePlatformList(process.env.BOT_PLATFORMS) });
    if (app.dryRun || app.adapters.some(adapter => adapter.dryRun)) {
        console.log('[host] ══ DRY RUN ══ 對平台只讀:回覆、指令回應與刪除只印在終端機,不會送出');
    }

    // 優雅關閉(SIGINT / SIGTERM 同一出口;防重入;保險絲只接手關機卡死的情形)
    let stopping = false;
    async function shutdown(signal) {
        if (stopping) return;
        stopping = true;
        console.log(`\n[host] 收到 ${signal},關閉中…`);
        const fuse = setTimeout(() => {
            console.error('[host] 關機逾時,強制結束');
            process.exit(1);
        }, FUSE_MS);
        try {
            await app.stop(signal);
            clearTimeout(fuse);
            process.exit(0);
        } catch (error) {
            clearTimeout(fuse);
            console.error(`[host] 關機收尾失敗(${error.code ?? error.name})`);
            process.exit(1);
        }
    }
    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    // 接入層發出 close = 這個平台的世界結束了(終端機輸入結束、/quit):同一條優雅關機路
    for (const adapter of app.adapters) {
        if (typeof adapter.on === 'function') adapter.on('close', () => void shutdown(`${adapter.platform} 關閉`));
    }
}

main().catch(error => {
    // 登入或啟動失敗:訊息可能含設定的線索,日誌只留內容本身
    console.error(`[host] 啟動失敗:${error?.message ?? error}`);
    process.exit(1);
});
