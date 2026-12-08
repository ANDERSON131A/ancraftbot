// _app.mjs — 以宿主組裝一個測試實例(接入層 + 宿主服務 + 內核 + 指定的插件),零網路、各自獨立的資料目錄
// 接入層測試與功能插件測試共用:同一條組裝路徑,假 Discord client,功能目錄裡放測試寫的插件。
// 核心模組一律動態 import:測試檔可以先把 UP70_DATA_DIR 指到隔離目錄

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
export const CORE_ROOT = path.dirname(require.resolve('up70/package.json'));   // up70 套件的位置(第一方插件目錄在套件裡)
export const REPO_ROOT = path.join(CORE_ROOT, '..', '..');
export const repoUrl = relative => pathToFileURL(path.join(REPO_ROOT, relative)).href;   // 給測試寫的插件 import repo 裡的模組

export const apps = [];       // 本次建立的所有實例:收尾一律關機(一併釋放資料目錄的鎖)
export const tmpDirs = [];
export async function cleanupApps() {
    for (const app of apps) { try { await app.stop('selftest'); } catch { /* 測試結束時的重複關機可忽略 */ } }
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
}

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 等到管線完全靜止:閘門、歸檔、端點序列鏈,以及「動作回報再觸發一輪」也收尾(連續三輪沒有新的派發才算)
export async function settle(kernel) {
    const count = () => kernel.hub.deliveredCount + kernel.gateway.gates.askedCount;
    for (let quiet = 0; quiet < 3; quiet++) {
        await kernel.gateway.whenIdle();
        await kernel.hub.drain();
        const before = count();
        await new Promise(resolve => setImmediate(resolve));
        if (count() !== before) quiet = -1;
    }
}

// 開一個實例。plugins = { 檔名: 插件原始碼 }(寫成各自的 .mjs)
// realFeatures 決定功能目錄裡有沒有 repo 真正的功能插件(測試真的插件):
//   true          功能目錄用 repo 的 src/features(全部載入;功能自帶的頁面腳本也在);測試寫的插件改放進「使用者插件」目錄
//   [名稱, …]     只載入指定的幾支:功能目錄是獨立的空目錄,裡面放「轉出」該插件的檔案(測試寫的插件也放這裡)
//   falsy         不載入任何真的插件(預設):功能目錄只放測試寫的插件
//   dataDir       指定資料目錄(重新開機的測試:關掉一個實例後,以同一份資料再開一個);未指定時用這個實例自己的新目錄
// 回傳 { ...app, discord }:app 同 host/boot.mjs 的回傳
export async function bootApp(platform, plugins, { testGuildId = null, dryRun = false, commandSyncDelayMs = 5, env = process.env, realFeatures = false, dataDir = null } = {}) {
    const [{ boot }, { default: DiscordCatch }] = await Promise.all([
        import('../src/host/boot.mjs'), import('../src/platforms/discord/DiscordCatch.mjs')
    ]);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-app-'));
    tmpDirs.push(root);
    const all = realFeatures === true;
    const featuresDir = all ? path.join(REPO_ROOT, 'src', 'features') : path.join(root, 'features');
    const pluginsDir = path.join(root, 'plugins');
    fs.mkdirSync(featuresDir, { recursive: true });
    fs.mkdirSync(pluginsDir);
    for (const name of Array.isArray(realFeatures) ? realFeatures : []) {
        fs.writeFileSync(path.join(featuresDir, `${name}.mjs`), `export { default } from '${repoUrl(`src/features/${name}.mjs`)}';\n`);
    }
    // 進版控的功能目錄不寫入:全部載入時,測試寫的插件放進使用者插件目錄
    const own = all ? pluginsDir : featuresDir;
    for (const [name, source] of Object.entries(plugins)) fs.writeFileSync(path.join(own, `${name}.mjs`), source);
    class FakeDiscord extends DiscordCatch {
        constructor() { super({ token: 'FAKE_TOKEN', testGuildId, dryRun, clientFactory: () => platform.client }); }
    }
    const app = await boot({
        platforms: ['discord'],
        env,
        paths: { dataDir: dataDir ?? path.join(root, 'data'), pluginsDir, featuresDir, firstPartyDir: path.join(CORE_ROOT, 'plugins.d') },
        kernelOptions: { logLevel: 'silent', config: { ...process.env, ...env, UP70_COMMAND_PREFIX: undefined, UP70_ADMIN_PREFIX: undefined } },
        loadPlatform: async () => FakeDiscord,
        commandSyncDelayMs,
        log: () => {}
    });
    apps.push(app);
    // 等指令同步把宣告推送給平台(合併延遲)
    await sleep(commandSyncDelayMs * 4 + 10);
    return { ...app, discord: app.adapters[0], featuresDir, dataDir: dataDir ?? path.join(root, 'data') };
}

// 某頻道各話題的內容(新 → 舊依話題;話題內依先後)
export const topicEntries = (kernel, channelId) => kernel.demuxer.listTopics(channelId)
    .flatMap(topic => kernel.demuxer.getTopicContext(channelId, topic.topicId, 50));
