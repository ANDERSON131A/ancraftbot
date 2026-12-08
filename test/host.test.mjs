// host.test.mjs — host 的組裝測試:平台登記、兩段式啟動、多平台同時掛載、歷史提供者、路徑
// 全程離線:Discord 以假 client 取代,mock-cli 直接重用內核隨附的接入層

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { boot } from '../src/host/boot.mjs';
import { composeHistory } from '../src/host/history.mjs';
import { parsePlatformList, loadPlatform, PLATFORMS } from '../src/host/platforms.mjs';
import { ROOT, coreRoot, coreBuild, dataDir, firstPartyDir, featuresDir, pluginsDir } from '../src/host/paths.mjs';
import { createKernel, ContextBoxFile, MockCliCatch } from '../src/core/index.mjs';
import DiscordCatch from '../src/platforms/discord/DiscordCatch.mjs';
import { PUBLIC_SERVICES } from '../src/host/boot.mjs';
import { BOT, ECHO_PLUGIN_SOURCE, captureLogs, fakeMessage, fakePlatform } from './_fakes.mjs';

const noop = () => {};

// ── 隔離:每個測試自己的資料目錄與插件目錄(只載 echo),結束時全部關機、全部清除 ──
const dirs = [];
const apps = [];
after(async () => {
    for (const app of apps) { try { await app.kernel.stop('test'); } catch { /* 測試結束時的重複關機可忽略 */ } }
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});
function workspace() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-host-data-'));
    const pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-host-plug-'));
    const featuresDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-host-feat-'));   // 功能插件目錄:隔離為空(功能插件在自己的測試檔)
    dirs.push(dataDir, pluginsDir, featuresDir);
    fs.writeFileSync(path.join(pluginsDir, 'echo.mjs'), ECHO_PLUGIN_SOURCE);
    return {
        paths: { dataDir, pluginsDir, featuresDir, firstPartyDir: path.join(coreRoot(), 'plugins.d') },
        // 前綴相關的環境變數顯式歸零,指令行為不受本機環境影響
        kernelOptions: { logLevel: 'silent', config: { ...process.env, UP70_COMMAND_PREFIX: undefined, UP70_ADMIN_PREFIX: undefined } }
    };
}
async function settle(app) {
    await app.kernel.gateway.whenIdle();
    await app.kernel.hub.drain();
}

// 把訊息與回覆都收到列表裡的接入層:只需要 platform 與 newMessage 事件
function fakeAdapter(platform, { history = null } = {}) {
    const adapter = new EventEmitter();
    adapter.platform = platform;
    adapter.closed = 0;
    adapter.close = async () => { adapter.closed++; };
    if (history) {
        const provider = { fetchRecentMessages: history };     // getHistoryProvider 每次回傳同一個物件,據以驗證「原樣沿用」
        adapter.getHistoryProvider = () => provider;
    }
    return adapter;
}

// ── 登記表 ───────────────────────────────────────────────────
test('平台清單:逗號或空格分隔、去重;空字串 = 預設平台(discord)', () => {
    assert.deepEqual(parsePlatformList('discord, mock-cli'), ['discord', 'mock-cli']);
    assert.deepEqual(parsePlatformList(' mock-cli  discord mock-cli '), ['mock-cli', 'discord']);
    assert.deepEqual(parsePlatformList(''), ['discord']);
    assert.deepEqual(parsePlatformList(undefined), ['discord']);
});

test('登記表:已登記的名稱載入對應的接入層;未登記的名稱明確失敗(UNKNOWN_PLATFORM)', async () => {
    assert.deepEqual(Object.keys(PLATFORMS).sort(), ['discord', 'mock-cli']);
    assert.equal(await loadPlatform('mock-cli'), MockCliCatch, 'mock-cli 直接重用內核隨附的接入層');
    assert.equal(await loadPlatform('discord'), DiscordCatch);
    await assert.rejects(loadPlatform('telegram'), { code: 'UNKNOWN_PLATFORM', message: /未登記的平台「telegram」/ });
});

// ── 路徑 ─────────────────────────────────────────────────────
test('路徑:資料目錄與插件目錄 → 選項 > 環境變數 > repo 根目錄下的預設', () => {
    assert.equal(dataDir(undefined, { UP70_DATA_DIR: '/x/data' }), '/x/data');
    assert.equal(dataDir('/opt/data', { UP70_DATA_DIR: '/x/data' }), '/opt/data');
    assert.equal(dataDir(undefined, {}), path.join(ROOT, 'tempjson'));
    assert.equal(pluginsDir(undefined, { UP70_PLUGINS_DIR: '/x/plugins' }), '/x/plugins');
    assert.equal(pluginsDir('/opt/plugins', {}), '/opt/plugins');
    assert.equal(pluginsDir(undefined, {}), path.join(ROOT, 'plugins'));
    // 第一方插件目錄:選項 > 環境變數 > 內核套件裡的 plugins.d
    assert.equal(firstPartyDir('/opt/plugins.d', {}), '/opt/plugins.d');
    assert.equal(firstPartyDir(undefined, { UP70_PLUGINS_D_DIR: '/x/plugins.d' }), '/x/plugins.d');
    assert.equal(firstPartyDir(undefined, {}), path.join(coreRoot(), 'plugins.d'));
    // 功能插件目錄:選項 > 環境變數 > <repo>/src/features
    assert.equal(featuresDir('/opt/features', {}), '/opt/features');
    assert.equal(featuresDir(undefined, { BOT_FEATURES_DIR: '/x/features' }), '/x/features');
    assert.equal(featuresDir(undefined, {}), path.join(ROOT, 'src', 'features'));
});

test('內核套件:以套件自己的 package.json 定位,第一方插件在套件裡;打包來源有紀錄', () => {
    const core = coreRoot();
    assert.ok(core, '套件已安裝(sh sync-core.sh)');
    assert.ok(fs.existsSync(path.join(core, 'plugins.d', 'commands.mjs')), '第一方指令插件隨套件發佈');
    assert.ok(!fs.existsSync(path.join(core, 'plugins')), '使用者插件不隨套件發佈');
    const build = coreBuild();
    assert.ok(build && typeof build.version === 'string' && typeof build.sha === 'string', 'vendor/up70-build.json 記著版本與 commit');
    assert.equal(Number.isNaN(Date.parse(build.packedAt)), false);
    assert.equal(build.version, JSON.parse(fs.readFileSync(path.join(core, 'package.json'), 'utf8')).version, '紀錄的版本與安裝的套件一致');
});

// ── 組裝的生命週期 ────────────────────────────────────────────
test('組裝:至少要點名一個平台;接入層的 platform 與登記鍵不符時明確失敗', async () => {
    await assert.rejects(boot({ platforms: [], log: noop }), /至少要點名一個平台/);
    const { paths, kernelOptions } = workspace();
    class Mislabeled { constructor() { this.platform = 'actually-other'; } }
    await assert.rejects(
        boot({ platforms: ['expected'], loadPlatform: async () => Mislabeled, paths, kernelOptions, log: noop }),
        /平台「expected」的接入層回報的名稱是「actually-other」/
    );
});

test('組裝失敗的收尾:登入失敗時,已登入的接入層被關閉,錯誤原樣拋回', async () => {
    const { paths, kernelOptions } = workspace();
    const closed = [];
    class First {
        constructor() { this.platform = 'first'; }
        async login() { this.botId = '1'; return '1'; }
        async close() { closed.push('first'); }
    }
    class Second {
        constructor() { this.platform = 'second'; }
        async login() { throw new Error('token 無效'); }
        async close() { closed.push('second'); }
    }
    await assert.rejects(
        boot({ platforms: ['first', 'second'], loadPlatform: async name => ({ first: First, second: Second })[name], paths, kernelOptions, log: noop }),
        /token 無效/
    );
    assert.deepEqual(closed, ['first'], '還沒登入成功的接入層不需要收尾');
});

test('接入層既沒有 startListening 也沒有 connect:核心啟動之後明確失敗,並已收尾', async () => {
    const { paths, kernelOptions } = workspace();
    const closed = [];
    class Deaf {
        constructor() { this.platform = 'deaf'; }
        async close() { closed.push('deaf'); }
    }
    await assert.rejects(
        boot({ platforms: ['deaf'], loadPlatform: async () => Deaf, paths, kernelOptions, log: noop }),
        /必須提供 startListening\(\) 或 connect\(\)/
    );
    assert.deepEqual(closed, ['deaf']);
});

test('BOT_DRY_RUN:開啟時所有平台以唯讀組裝;未設定時接入層讀自己的環境變數', async () => {
    const { paths, kernelOptions } = workspace();
    const constructed = [];
    class Probe {
        constructor(options) { constructed.push(options); this.platform = 'probe'; }
        startListening() {}
    }
    for (const env of [{ BOT_DRY_RUN: '1' }, { BOT_DRY_RUN: 'true' }, {}]) {
        const app = await boot({ platforms: ['probe'], env, loadPlatform: async () => Probe, paths, kernelOptions, log: noop });
        apps.push(app);
        assert.equal(app.dryRun, env.BOT_DRY_RUN !== undefined);
    }
    assert.deepEqual(constructed, [{ dryRun: true }, { dryRun: true }, {}]);
});

// ── 歷史提供者 ────────────────────────────────────────────────
test('歷史提供者:單一接入層時原樣沿用;多平台時依頻道的擁有者轉發;沒有擁有者的頻道回空', async () => {
    assert.equal(composeHistory([]), null, '沒有接入層提供歷史');
    assert.equal(composeHistory([fakeAdapter('a')]), null, '接入層沒有 getHistoryProvider 就沒有');

    const calls = [];
    const historyOf = platform => async (channelId, limit) => { calls.push([platform, channelId, limit]); return [{ id: `${platform}:${channelId}` }]; };
    const a = fakeAdapter('a', { history: historyOf('a') });
    const b = fakeAdapter('b', { history: historyOf('b') });
    assert.equal(composeHistory([a]), a.getHistoryProvider(), '單一接入層:同一個提供者');

    const logs = [];
    const provider = composeHistory([a, b], { log: line => logs.push(line) });
    a.emit('newMessage', { channel: { id: 'ca' } });
    b.emit('newMessage', { channel: { id: 7 } });                 // 頻道 id 一律以字串比對
    assert.deepEqual(await provider.fetchRecentMessages('ca', 5), [{ id: 'a:ca' }]);
    assert.deepEqual(await provider.fetchRecentMessages('7', 5), [{ id: 'b:7' }]);
    assert.deepEqual(await provider.fetchRecentMessages('nowhere', 5), [], '沒有擁有者的頻道:從空話題開始');
    assert.equal(logs.length, 1, '略過時留下紀錄');
    assert.deepEqual(calls, [['a', 'ca', 5], ['b', '7', 5]], '只問擁有該頻道的接入層');
});

// ── 多平台同時掛載(Discord 假平台 + mock-cli)────────────────
class QuietMockCli extends MockCliCatch {
    // 測試不開終端機輸入通道:訊息直接以 receiveMessage 送入
    async connect() { this.connected = true; }
}
function discordWith(fake) {
    return class extends DiscordCatch {
        constructor(options = {}) { super({ ...options, token: 'FAKE_TOKEN', clientFactory: () => fake.client }); }
    };
}

test('多平台:兩個接入層掛在同一顆內核上,各自的平台端點只認領自己平台的回覆', async () => {
    const fake = fakePlatform();
    const { paths, kernelOptions } = workspace();
    const app = await boot({
        platforms: ['discord', 'mock-cli'],
        paths, kernelOptions, log: noop,
        loadPlatform: async name => (name === 'discord' ? discordWith(fake) : QuietMockCli)
    });
    apps.push(app);
    const [discord, cli] = app.adapters;
    assert.equal(discord.botId, BOT, '登入在組裝期間完成');
    assert.equal(cli.connected, true);
    assert.equal(app.kernel.dataDir, paths.dataDir, '資料目錄以絕對路徑交給內核');
    const platforms = app.kernel.hub.list().filter(e => e.kind === 'platform').map(e => e.id).sort();
    assert.deepEqual(platforms, ['platform:discord', 'platform:mock-cli']);
    assert.deepEqual(app.plugins.map(p => p.id), ['commands', 'transport', 'echo'], '第一方插件自套件載入,使用者在後');

    const lines = await captureLogs(async () => {
        cli.receiveMessage({ id: 'general', name: 'general' }, cli.getUser('alice'), '終端機的問題');
        await settle(app);
        discord.onMessageCreate(fakeMessage({ content: 'Discord 的問題', channelId: 'c1' }));
        await settle(app);
    });
    // 回覆只回到發話的平台
    assert.deepEqual(fake.sent.map(sent => [sent.channelId, sent.content]), [['c1', '回:Discord 的問題']], 'Discord 的假 client 只收到 Discord 頻道的回覆');
    assert.ok(lines.includes('[general] echo: 回:終端機的問題'), '終端機的回覆印在終端機');
    assert.ok(!lines.some(line => line.startsWith('[c1]')), 'Discord 的回覆不會印到終端機平台');
});

test('多平台的冷啟動:歷史向「擁有該頻道的平台」拉取', async () => {
    const fake = fakePlatform({ messages: [
        { id: '702', author: { id: BOT, bot: true }, content: '先前的回覆', createdTimestamp: Date.now() - 500, reference: null },
        { id: '701', author: { id: 'alice', bot: false }, content: '先前的問題', createdTimestamp: Date.now() - 1000, reference: null }
    ] });
    const { paths, kernelOptions } = workspace();
    const app = await boot({
        platforms: ['discord', 'mock-cli'],
        paths, kernelOptions, log: noop,
        loadPlatform: async name => (name === 'discord' ? discordWith(fake) : QuietMockCli)
    });
    apps.push(app);
    const [discord, cli] = app.adapters;

    await captureLogs(async () => {
        cli.receiveMessage({ id: 'general', name: 'general' }, cli.getUser('bob'), '終端機的第一句話');
        await settle(app);
        discord.onMessageCreate(fakeMessage({ content: '即時的問題', channelId: 'cold' }));
        await settle(app);
    });
    await app.kernel.demuxer.flushAll();

    // Discord 的頻道:歷史 2 則(bot 回覆留作上下文)+ 即時 1 則 + 端點回覆 1 則
    const { topics } = await ContextBoxFile.loadTopics('cold', { dataDir: paths.dataDir });
    const all = topics.flatMap(t => t.msgs);
    assert.equal(all.length, 4);
    assert.equal(all.find(m => m.content === '先前的回覆')?.authorEndpoint, 'platform:discord');
    // mock-cli 的頻道:歷史來自它自己的接入層(空的),從即時訊息開始
    assert.ok(app.kernel.demuxer.listTopics('general').length >= 1);
});

test('單平台:Discord 單獨上線時,歷史提供者就是接入層自己交出來的那一個(與只接一個平台時完全相同)', async () => {
    const fake = fakePlatform();
    const { paths, kernelOptions } = workspace();
    const handedOver = [];                                     // 接入層每次交出的提供者物件
    class SpyDiscord extends discordWith(fake) {
        getHistoryProvider() { const provider = super.getHistoryProvider(); handedOver.push(provider); return provider; }
    }
    let given = null;
    const app = await boot({
        platforms: ['discord'],
        paths, kernelOptions, log: noop,
        loadPlatform: async () => SpyDiscord,
        createKernel: options => {
            given = options.historyProvider;
            return createKernel(options);
        }
    });
    apps.push(app);
    assert.ok(handedOver.includes(given), '內核拿到的是接入層交出的同一個物件,沒有經過包裝');
    assert.deepEqual(fake.sent, []);
});

test('第一方插件目錄未指定時,指向內核套件裡的 plugins.d(第一方插件隨套件發佈,呼叫端不必記得傳)', async () => {
    const { paths, kernelOptions } = workspace();
    delete paths.firstPartyDir;
    class Probe {
        constructor() { this.platform = 'probe'; }
        startListening() {}
    }
    const app = await boot({ platforms: ['probe'], loadPlatform: async () => Probe, paths, kernelOptions, log: noop });
    apps.push(app);
    assert.deepEqual(app.plugins.map(p => p.id), ['commands', 'transport', 'echo']);
});

test('BOT_DRY_RUN 對 Discord 生效:指令的回覆只印不送', async () => {
    const fake = fakePlatform();
    const { paths, kernelOptions } = workspace();
    const app = await boot({
        platforms: ['discord'], env: { BOT_DRY_RUN: '1' },
        paths, kernelOptions, log: noop,
        loadPlatform: async () => discordWith(fake)
    });
    apps.push(app);
    assert.equal(app.adapters[0].dryRun, true);
    await captureLogs(async () => {
        app.adapters[0].onMessageCreate(fakeMessage({ content: '!ping', channelId: 'cmd' }));
        await settle(app);
    });
    assert.deepEqual(fake.sent, []);
});

// ── 宿主服務、資料目錄的鎖、指令同步 ──────────────────────────
// 探針插件:把插件眼中的服務視圖寫進 store,並宣告一個指令、登記一個主控台模組
const PROBE_PLUGIN_SOURCE = `
    export default {
        id: 'probe', ancp: '1.0',
        async setup(ctx) {
            ctx.services.get('store').update('guilds/1', 'view', () => ({
                visible: ctx.services.list(), hub: ctx.services.get('hub') ?? null
            }));
            ctx.services.get('commands').declare('probe', null, [{ name: 'probe', description: '探針' }]);
            ctx.services.get('console').module('probe', { title: '探針', group: '測試' });
        }
    };
`;
class Probe {
    constructor() { this.platform = 'probe'; }
    startListening() {}
}

test('宿主服務:插件經 ctx.services 取得五個宿主服務,內核的內部服務仍然不可見', async () => {
    const { paths, kernelOptions } = workspace();
    fs.writeFileSync(path.join(paths.pluginsDir, 'probe.mjs'), PROBE_PLUGIN_SOURCE);
    const app = await boot({ platforms: ['probe'], paths, kernelOptions, loadPlatform: async () => Probe, log: noop });
    apps.push(app);
    assert.deepEqual(Object.keys(app.services).sort(), ['commands', 'console', 'events', 'schedule', 'store']);
    await app.services.store.settle('guilds/1');
    const view = app.services.store.read('guilds/1', 'view');
    assert.deepEqual([view.visible, view.hub], [[...PUBLIC_SERVICES], null],
        '白名單上的服務看得見;hub 是內核內部物件,對插件不存在');
    assert.equal(app.services.commands.find(null, 'probe').description, '探針');
    assert.equal(app.services.console.get('probe').title, '探針');
});

test('資料目錄的鎖:boot 取得、stop 釋放(防重入);啟動失敗的路徑也釋放', async () => {
    const { paths, kernelOptions } = workspace();
    const lock = path.join(paths.dataDir, 'bot.lock');
    const app = await boot({ platforms: ['probe'], paths, kernelOptions, loadPlatform: async () => Probe, log: noop });
    assert.equal(fs.existsSync(lock), true, '啟動之後鎖就在');
    const stopping = app.stop('test');
    assert.equal(app.stop('again'), stopping, '關機防重入:同一個 promise');
    await stopping;
    assert.equal(fs.existsSync(lock), false, '關機釋放鎖');

    class Fails {
        constructor() { this.platform = 'probe'; }
        async login() { throw new Error('登入失敗'); }
    }
    const failed = workspace();
    await assert.rejects(boot({ platforms: ['probe'], paths: failed.paths, kernelOptions: failed.kernelOptions, loadPlatform: async () => Fails, log: noop }), /登入失敗/);
    assert.equal(fs.existsSync(path.join(failed.paths.dataDir, 'bot.lock')), false, '失敗的路徑也釋放鎖');
});

test('指令同步:啟動後推送一次;之後的宣告變動合併後再推送;關機後不再推送', async () => {
    const { paths, kernelOptions } = workspace();
    fs.writeFileSync(path.join(paths.pluginsDir, 'probe.mjs'), PROBE_PLUGIN_SOURCE);
    class Syncing extends Probe {
        constructor() { super(); this.snapshots = []; }
        syncCommands(snapshot) { this.snapshots.push(snapshot); }
    }
    const app = await boot({ platforms: ['probe'], paths, kernelOptions, loadPlatform: async () => Syncing, log: noop, commandSyncDelayMs: 5 });
    const wait = () => new Promise(resolve => setTimeout(resolve, 40));
    await wait();
    assert.deepEqual(app.adapters[0].snapshots.map(snapshot => snapshot.global.map(decl => decl.name)), [['probe']],
        '插件在 setup 期間的宣告,啟動後合成一次推送');
    app.services.commands.declare('late', null, [{ name: 'late', description: '後來的' }]);
    app.services.commands.declare('late', '111', [{ name: '專屬', description: '伺服器專屬' }]);
    await wait();
    const last = app.adapters[0].snapshots.at(-1);
    assert.deepEqual(last.global.map(decl => decl.name), ['probe', 'late']);
    assert.deepEqual(Object.keys(last.guilds), ['111'], '伺服器專屬的宣告以伺服器 id 分組');
    assert.deepEqual(last.guilds['111'].map(decl => decl.name), ['專屬']);
    await app.stop('test');
    const count = app.adapters[0].snapshots.length;
    app.services.commands.undeclare('late', null);
    await wait();
    assert.equal(app.adapters[0].snapshots.length, count, '關機之後的變動不再推送');
});
