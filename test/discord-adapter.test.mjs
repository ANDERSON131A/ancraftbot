// discord-adapter.test.mjs — Discord 接入層測試:注入假 client,不登入、零網路、隔離資料目錄
// 執行:node --test test/(或 sh test.sh)
import './_no-net.mjs';      // 零網路守衛(必須排在任何核心模組之前)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { bootApp, cleanupApps, settle, sleep, topicEntries } from './_app.mjs';
import { BOT, ECHO_PLUGIN_SOURCE, captureLogs, captureWarnings, fakeChannel, fakeInteraction, fakeMember, fakeMessage, fakePlatform } from './_fakes.mjs';

// ── 隔離資料目錄(必須在載入任何核心模組之前)──────────────────────
const require = createRequire(import.meta.url);

const kernels = [];   // 本次直接建立的核心(非宿主組裝):收尾一律關機
after(async () => {
    for (const kernel of kernels) { try { await kernel.stop('selftest'); } catch { /* 測試結束時的重複關機可忽略 */ } }
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(plugDir, { recursive: true, force: true });
    await cleanupApps();
});

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-discord-selftest-'));
process.env.UP70_DATA_DIR = dataDir;
const plugDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-discord-selfplug-'));

// up70 套件的位置(第一方插件目錄在套件裡):與工作目錄無關
const CORE_ROOT = path.dirname(require.resolve('up70/package.json'));

const { createKernel, ContextBoxFile } = await import('../src/core/index.mjs');
const { default: DiscordCatch, parseChannelRange } = await import('../src/platforms/discord/DiscordCatch.mjs');
const { splitContent } = await import('../src/platforms/discord/discordClient.mjs');

// echo 插件:把人類訊息原樣回一則(模擬最簡單的對話端點)
fs.writeFileSync(path.join(plugDir, 'echo.mjs'), ECHO_PLUGIN_SOURCE);

async function boot(platform, { channels } = {}) {
    const discord = new DiscordCatch({ token: 'FAKE_TOKEN', channels, clientFactory: () => platform.client });
    await discord.login();
    const kernel = createKernel({
        dataDir,
        pluginsDir: plugDir,                              // 使用者插件:只載入本測試的 echo
        firstPartyDir: path.join(CORE_ROOT, 'plugins.d'),   // 第一方指令插件:指令不內建於內核
        logLevel: 'silent',
        // 前綴相關的環境變數顯式歸零,指令測試不受本機環境影響
        config: { ...process.env, UP70_COMMAND_PREFIX: undefined, UP70_ADMIN_PREFIX: undefined },
        historyProvider: discord.getHistoryProvider(), botId: discord.botId
    });
    kernel.attachAdapter(discord);
    await kernel.start();
    discord.startListening();
    kernels.push(kernel);
    return { discord, kernel };
}

// 把一則平台訊息送進內核,並等閘門、歸檔與端點序列鏈(含直接回覆)全部靜止
async function deliver(discord, kernel, message) {
    discord.onMessageCreate(message);
    await kernel.gateway.whenIdle();
    await kernel.hub.drain();
}

// 事件插件(功能插件的縮影):三個斜線指令、表單送出的回覆、按鈕的回應、釘選與加入活動的動作請求,
// 以及對人類訊息的發布。對外溝通只經 ctx.reply 與活動事件(帶 Discord 的 origin);
// 收到的活動事件與動作回報記在 globalThis.__demo,測試據此斷言
const DEMO_PLUGIN_SOURCE = `
    globalThis.__demo = { seen: [], reports: [] };
    let seq = 0;
    const requestId = () => 'req-' + (++seq);
    const discord = channelId => ({ platform: 'discord', channelId });
    export default {
        id: 'demo', ancp: '1.0',
        async setup(ctx) {
            ctx.services.get('commands').declare('demo', null, [
                { name: 'rules', description: '伺服器規則', visibility: 'public' },
                { name: 'ticket', description: '開工單' },
                { name: 'flow', description: '執行流程', options: [{ name: 'name', description: '流程名稱', type: 'string', autocomplete: true }, { name: 'input', description: '輸入', type: 'string' }] }
            ]);
            ctx.registerGate({
                id: 'slash',
                peek: message => ['command', 'autocomplete', 'modal'].includes(message.meta?.interaction?.type),
                async handle(message) {
                    const ix = message.meta.interaction;
                    if (ix.type === 'autocomplete') return ctx.reply(message, 'faq|常見問答\\nweather|天氣');
                    if (ix.type === 'modal') return ctx.reply(message, '收到:' + ix.fields.subject);
                    if (ix.name === 'rules') return ctx.reply(message, '請對彼此友善');
                    await ctx.emitActivity(message.channel.id, { id: requestId(), activity: 'modal', target: ix.id, origin: discord(message.channel.id),
                        meta: { title: '開工單', customId: 'ticket:open', fields: [{ customId: 'subject', label: '主旨' }] } });
                }
            });
            ctx.registerEndpoint({ id: 'main', activities: true, deliver: (channelId, topicId, entries) => {
                for (const entry of entries) {
                    globalThis.__demo.seen.push(entry);
                    if (entry.activity === 'action.done' || entry.activity === 'action.failed') { globalThis.__demo.reports.push(entry); continue; }
                    if (entry.authorEndpoint !== undefined) continue;
                    if (entry.activity === 'button' || entry.activity === 'select') {
                        void ctx.emitActivity(channelId, { id: requestId(), activity: 'respond', target: entry.meta.component.interactionId, origin: discord(channelId), meta: { text: '已登記' } });
                    } else if (entry.activity === 'pin') {
                        void ctx.emitActivity(channelId, { id: requestId(), activity: 'roles.set', target: '501', origin: discord(channelId), meta: { add: ['202'] } });
                    } else if (entry.activity === 'join') {
                        void ctx.emitActivity(channelId, { id: requestId(), activity: 'publish', origin: discord(channelId) });
                    } else if (entry.kind !== 'activity') {
                        void ctx.emitActivity(channelId, { id: requestId(), activity: 'publish', origin: discord(channelId), content: '每週六 20:00 見' });
                    }
                }
            } });
        }
    };
`;

const topicsOf = (kernel, channelId) => kernel.demuxer.listTopics(channelId)
    .map(topic => ({ topicId: topic.topicId, ids: kernel.demuxer.getTopicContext(channelId, topic.topicId, 50).map(e => e.id) }));

// ── 契約對照 ────────────────────────────────────────────────
test('toStandard:平台訊息 → StandardMessage(id、replyToId、isBot、權限名稱映射、所屬伺服器)', () => {
    const { client } = fakePlatform();
    const discord = new DiscordCatch({ token: 'FAKE_TOKEN', clientFactory: () => client });
    const message = fakeMessage({ content: '想在陽台種薄荷', permissions: ['Administrator', 'ManageMessages'], roles: ['園藝'], referenceId: '555' });

    const std = discord.toStandard(message);
    assert.equal(std.platform, 'discord');
    assert.equal(std.id, message.id);
    assert.equal(std.replyToId, '555', '回覆的訊息以 replyToId 帶入(reply 鏈)');
    assert.equal(std.author.isBot, false);
    assert.deepEqual(std.author.permissions, ['ADMINISTRATOR', 'MANAGE_MESSAGES'], '指令插件據此判斷權限的名稱');
    assert.deepEqual(std.author.roles, ['園藝']);
    assert.equal(std.hasPermission('ADMINISTRATOR'), true);
    assert.deepEqual([std.channel.id, std.channel.name], ['c1', 'general']);
    assert.deepEqual(std.meta, {
        guildId: '800', guildName: '測試伺服器', guildOwnerId: '1', memberRoles: ['role-園藝'], authorTag: 'alice'
    }, 'meta 帶所屬伺服器、擁有者、成員的身分組 id 與作者名(語音代念的「xxx說」):插件據此取設定、判斷誰能管理哪個模組');
    // 訊息是純資料:回覆與平台動作都不靠訊息上掛函數,而是平台端點認領 entry 後執行
    assert.equal(std.reply, undefined, '訊息上沒有回覆閉包');
    assert.equal(std.channel.deleteMessages, undefined, '訊息上沒有刪除閉包');
    assert.deepEqual(Object.keys(std.channel), ['id', 'name']);

    const plain = discord.toStandard(fakeMessage({ content: '沒有回覆對象' }));
    assert.equal(plain.replyToId, undefined);
    assert.equal(discord.toStandard(fakeMessage({ content: '私訊', guildId: null })).meta, null, '私訊沒有伺服器');
    assert.equal(discord.toStandard({ id: '1', channel: { id: 'c1' } }), null, '系統訊息(無 author)不轉換');
});

test('讀取範圍:DISCORD_CHANNELS 以頻道 ID 或名稱設定白名單;未設定 = 全部頻道', () => {
    assert.deepEqual([...parseChannelRange('123, general, #tea')], ['123', 'general', 'tea']);
    assert.deepEqual([...parseChannelRange('')], []);
    assert.deepEqual([...parseChannelRange(undefined)], []);

    const { client } = fakePlatform();
    const scoped = new DiscordCatch({ token: 'FAKE_TOKEN', channels: 'c1, #tea', clientFactory: () => client });
    const seen = [];
    scoped.on('newMessage', m => seen.push(m.channel.id));
    scoped.onMessageCreate(fakeMessage({ content: '範圍內:ID 命中', channelId: 'c1' }));
    scoped.onMessageCreate(fakeMessage({ content: '範圍內:名稱命中', channelId: 'c9', channelName: 'tea' }));
    scoped.onMessageCreate(fakeMessage({ content: '範圍外', channelId: 'c2', channelName: 'secret' }));
    assert.deepEqual(seen, ['c1', 'c9'], '範圍外的頻道不進入內核');

    const open = new DiscordCatch({ token: 'FAKE_TOKEN', clientFactory: () => client });
    const all = [];
    open.on('newMessage', m => all.push(m.channel.id));
    open.onMessageCreate(fakeMessage({ content: '未設定範圍', channelId: 'c2' }));
    assert.deepEqual(all, ['c2']);
});

// ── 經過真實內核的端到端(假平台;每個測試用自己的頻道,互不干擾)──────────
test('指令(第一方指令插件,經接入層端到端):!ping 的回覆由平台端點送回並引用原訊息;管理指令:權限映射後管理員通過並呼叫批次刪除,一般使用者被擋;指令話語不歸檔', async () => {
    const platform = fakePlatform();
    const { discord, kernel } = await boot(platform);
    assert.deepEqual(kernel.plugins.list().map(p => p.id), ['commands', 'transport', 'echo'], '第一方插件(指令、傳輸)先於使用者插件載入');

    const ping = fakeMessage({ content: '!ping', channelId: 'cmd' });
    await deliver(discord, kernel, ping);
    assert.deepEqual(platform.sent, [{ channelId: 'cmd', content: '🏓 Pong!', referenceId: ping.id }],
        '指令回覆經平台端點送出(ctx.reply),並以訊息引用指向觸發指令的訊息');

    await deliver(discord, kernel, fakeMessage({ content: ';sudo purge 5', authorId: 'alice', channelId: 'cmd' }));
    assert.equal(platform.sent.at(-1)?.content, '❌ 需要管理員權限', '一般使用者被擋');
    assert.equal(platform.deleted.length, 0, '被擋的 purge 不產生任何平台動作');

    const admin = fakeMessage({ content: ';sudo purge 5', authorId: 'admin', permissions: ['Administrator'], channelId: 'cmd' });
    await deliver(discord, kernel, admin);
    assert.deepEqual(platform.deleted, [{ channelId: 'cmd', count: 5 }],
        '管理員通過(平台權限名映射為 ADMINISTRATOR):purge 以活動事件送達平台端點,由它呼叫批次刪除');
    assert.equal(platform.sent.at(-1)?.content, '🗑️ 已清除 5 條訊息');

    // 指令話語(!ping、;sudo …)不歸檔;頻道裡只有 purge 活動事件(話題的上下文,對歸屬靜默)
    const archived = kernel.demuxer.listTopics('cmd')
        .flatMap(t => kernel.demuxer.getTopicContext('cmd', t.topicId, 50));
    assert.deepEqual(archived.map(e => [e.kind, e.activity, e.target]), [['activity', 'purge', admin.id]]);
    await kernel.stop();
});

test('對話:訊息歸檔 → 端點回覆經平台端點送回頻道,並以訊息引用指向原訊息', async () => {
    const platform = fakePlatform();
    const { discord, kernel } = await boot(platform);
    assert.equal(platform.client.listening, true, '核心就緒後才開始監聽');

    const hello = fakeMessage({ content: '想在陽台種薄荷', channelId: 'talk' });
    await deliver(discord, kernel, hello);

    assert.deepEqual(platform.sent, [{ channelId: 'talk', content: '回:想在陽台種薄荷', referenceId: hello.id }]);
    await kernel.demuxer.flushAll();                      // 平時由 300ms 防抖落盤;測試直接寫入
    const { topics } = await ContextBoxFile.loadTopics('talk', { dataDir });
    assert.equal(topics.length, 1);
    assert.equal(topics[0].msgs.length, 2, '人類訊息與端點回覆都在話題裡');
    assert.deepEqual(topics[0].msgs[0].origin, { platform: 'discord', channelId: 'talk' });

    // 回覆某一則訊息 → reply 鏈把後續訊息帶進同一話題
    const answer = fakeMessage({ content: '我也想種', authorId: 'bob', referenceId: hello.id, channelId: 'talk' });
    await deliver(discord, kernel, answer);
    await kernel.demuxer.flushAll();
    const { topics: after } = await ContextBoxFile.loadTopics('talk', { dataDir });
    assert.equal(after[0].msgs.length, 4, '回覆進入原話題(人類 + 端點回覆 + 回覆 + 其端點回覆)');
    await kernel.stop();
    assert.equal(platform.client.closed, true, '關機時切斷與平台的連線');
});

test('冷啟動:歷史提供者回傳新契約形狀(新→舊、origin、isBot);bot 舊回覆留作上下文、其他機器人略過', async () => {
    const now = Date.now();
    const platform = fakePlatform({ messages: [
        { id: '703', author: { id: '777', bot: true },  content: '我是別的機器人', createdTimestamp: now - 300, reference: null },                       // 新
        { id: '702', author: { id: BOT, bot: true },    content: '薄荷很好種',     createdTimestamp: now - 200, reference: { messageId: '701', type: 0 } },
        { id: '701', author: { id: 'alice', bot: false }, content: '想在陽台種薄荷', createdTimestamp: now - 100, reference: null }                      // 舊
    ]});
    const { discord, kernel } = await boot(platform);

    const history = await discord.getHistoryProvider().fetchRecentMessages('cold', 100);
    assert.deepEqual(history, [
        { id: '702', authorId: BOT, content: '薄荷很好種', timestamp: now - 200, replyToId: '701', origin: { platform: 'discord', channelId: 'cold' }, isBot: true },
        { id: '701', authorId: 'alice', content: '想在陽台種薄荷', timestamp: now - 100, replyToId: null, origin: { platform: 'discord', channelId: 'cold' }, isBot: false }
    ], '新→舊;其他機器人略過;bot 回覆標記 isBot 並帶 replyToId');

    // 第一則即時訊息觸發冷啟動:歷史只還原結構(端點不對歷史回覆)
    await deliver(discord, kernel, fakeMessage({ content: '無人機圖傳訊號斷線', authorId: 'bob', channelId: 'cold' }));

    assert.deepEqual(platform.sent.map(s => s.content), ['回:無人機圖傳訊號斷線'], '端點只回覆即時訊息');
    await kernel.demuxer.flushAll();
    const { topics } = await ContextBoxFile.loadTopics('cold', { dataDir });
    const all = topics.flatMap(t => t.msgs);
    assert.equal(all.length, 4, '歷史 2 則 + 即時 1 則 + 端點回覆 1 則');
    const mint = all.find(m => m.content === '薄荷很好種');
    assert.equal(mint.authorEndpoint, 'platform:discord', 'bot 舊回覆以非人類 entry 留作上下文');
    assert.equal(mint.replyToId, '701');
    await kernel.stop();
});

test('機器人內容:bot 自己發的訊息標記 isBot,核心忽略', async () => {
    const platform = fakePlatform();
    const { discord, kernel } = await boot(platform);

    await deliver(discord, kernel, fakeMessage({ content: 'bot 自己的回覆殘影', authorId: BOT, isBot: true, channelId: 'botself' }));

    assert.deepEqual(kernel.demuxer.listTopics('botself'), [], '不進話題');
    assert.deepEqual(platform.sent, [], '也不觸發端點');
    await kernel.stop();
});

// ── 斜線指令、自動完成、表單(經宿主組裝:指令宣告 → 註冊 → 互動進管線)──────
test('指令同步:宿主推送的快照更新互動登記表並向平台註冊;設定了測試伺服器就一併帶上;dry run 只印不註冊', async () => {
    const platform = fakePlatform();
    const discord = new DiscordCatch({ token: 'FAKE_TOKEN', testGuildId: '800', clientFactory: () => platform.client });
    await discord.login();
    const snapshot = { global: [{ name: 'rules', description: '伺服器規則' }], guilds: { '800': [{ name: 'extra', description: '專屬' }] } };

    assert.deepEqual(await discord.syncCommands(snapshot), { global: 1, guilds: [1] });
    assert.deepEqual(platform.registered, [{ snapshot, testGuildId: '800' }], '平台據快照註冊,並知道測試伺服器是哪個');
    assert.equal(discord.interactions.commands.find('800', 'rules').name, 'rules', '登記表據此決定哪些互動要進管線');
    assert.equal(discord.interactions.commands.find('999', 'rules').name, 'rules', '別的伺服器看得到全域的');
    assert.equal(discord.interactions.commands.find('999', 'extra'), null, '專屬的別的伺服器看不到');
    await discord.close();

    const muted = fakePlatform();
    const dry = new DiscordCatch({ token: 'FAKE_TOKEN', dryRun: true, clientFactory: () => muted.client });
    await dry.login();
    const lines = await captureLogs(() => dry.syncCommands(snapshot));
    assert.deepEqual(muted.registered, [], 'dry run 不註冊(註冊是對平台的寫入)');
    assert.deepEqual(lines, ['[dry-run] (未註冊)指令:全域 1 個、專屬 1 個伺服器共 1 個']);
    await dry.close();
});

test('斜線指令(經宿主組裝端到端):已宣告的指令進管線、由閘門認領;回覆經互動表送出,可見性來自指令的宣告;未宣告的指令不進管線', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_PLUGIN_SOURCE });
    await sleep(30);                                     // 指令同步(合併延遲 5ms)
    assert.deepEqual(platform.registered[0].snapshot.global.map(decl => decl.name), ['rules', 'ticket', 'flow'], '宿主把插件的宣告推送給平台註冊');

    const rules = fakeInteraction({ kind: 'command', name: 'rules', userId: 'u7', permissions: ['ManageMessages'] });
    await app.discord.onInteraction(rules);
    await settle(app.kernel);
    assert.deepEqual(platform.interactions, [{ method: 'reply', id: rules.id, content: '請對彼此友善', ephemeral: false }], '宣告 public:回覆是公開的');

    // 閘門收到的訊息:內容是指令的文字形、meta 帶伺服器與互動細節、作者帶權限
    const unknown = fakeInteraction({ kind: 'command', name: 'nope', userId: 'u7' });
    await app.discord.onInteraction(unknown);
    await settle(app.kernel);
    assert.deepEqual(platform.interactions.at(-1), { method: 'reply', id: unknown.id, content: '這個指令目前無法使用。', ephemeral: true }, '沒有插件宣告的指令:回覆說明、不進管線');
    assert.equal(app.kernel.gateway.gates.claimedCount, 1, '只有已宣告的指令進了管線');
    await app.stop();
});

test('自動完成:正在輸入的欄位進管線,閘門回覆的文字就是選項清單(值|名稱,一行一個)', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_PLUGIN_SOURCE });
    await sleep(30);

    const typed = fakeInteraction({ kind: 'autocomplete', name: 'flow', subcommand: 'run', args: { name: 'fa', input: '你好' }, focused: 'name' });
    await app.discord.onInteraction(typed);
    await settle(app.kernel);
    assert.deepEqual(platform.interactions, [{ method: 'choices', id: typed.id, choices: [{ name: '常見問答', value: 'faq' }, { name: '天氣', value: 'weather' }] }]);
    assert.deepEqual(globalThis.__demo.seen, [], '自動完成不歸檔:插件端點什麼都沒收到');
    assert.equal(app.kernel.gateway.gates.claimedCount, 1);
    await app.stop();
});

test('表單:閘門以 modal 動作請求跳出表單(活動進了話題,平台端點交給動作表執行);表單送出是新的互動,由閘門依 customId 認領並回覆', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_PLUGIN_SOURCE });
    await sleep(30);

    const ticket = fakeInteraction({ kind: 'command', name: 'ticket', channelId: 'c2', userId: 'u7' });
    await app.discord.onInteraction(ticket);
    await settle(app.kernel);
    assert.deepEqual(platform.interactions, [{ method: 'modal', id: ticket.id, spec: { title: '開工單', customId: 'ticket:open', fields: [{ customId: 'subject', label: '主旨' }] } }],
        '活動登記的頻道與派發頻道一致 → 執行;沒有回報(modal 不需要結果)');
    assert.deepEqual(topicEntries(app.kernel, 'c2').map(e => [e.activity, e.target]), [['modal', ticket.id]], '請求本身留在話題裡');
    assert.deepEqual(globalThis.__demo.reports, []);

    const submit = fakeInteraction({ kind: 'modal', name: null, customId: 'ticket:open', fields: [{ customId: 'subject', value: '螢幕壞了' }], channelId: 'c2', userId: 'u7' });
    await app.discord.onInteraction(submit);
    await settle(app.kernel);
    assert.deepEqual(platform.interactions.at(-1), { method: 'reply', id: submit.id, content: '收到:螢幕壞了', ephemeral: true }, '表單送出沒有指令宣告可比對:預設只有執行者看得到');
    assert.equal(app.discord.interactions.size(), 2, '兩個互動都還在憑證時效內(可追加回覆)');
    await app.stop();
});

test('按鈕、下拉:先向平台確認互動,再以活動事件進管線;端點以 respond 回應 —— 追加一則,預設只有本人看得到', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_PLUGIN_SOURCE });
    await sleep(30);

    const press = fakeInteraction({ kind: 'button', customId: 'idea:1:vote', messageId: 'm-9', channelId: 'c3', userId: 'u7', roles: ['202'] });
    await app.discord.onInteraction(press);
    await settle(app.kernel);
    assert.deepEqual(platform.interactions, [
        { method: 'deferUpdate', id: press.id },
        { method: 'followUp', id: press.id, content: '已登記', ephemeral: true }
    ]);
    const archived = topicEntries(app.kernel, 'c3');
    const button = archived.find(e => e.activity === 'button');
    assert.deepEqual([button.target, button.authorId, button.content], ['m-9', 'u7', 'button idea:1:vote'], '對象是所在的訊息、動作者是按下的成員');
    assert.deepEqual(button.meta, {
        guildId: '800', guildName: '測試伺服器', guildOwnerId: '1',
        component: { customId: 'idea:1:vote', values: [], interactionId: press.id, memberRoles: ['202'], permissions: [] }
    });
    assert.deepEqual(button.origin, { platform: 'discord', channelId: 'c3' }, '活動 entry 帶著發生的頻道');
    assert.deepEqual(archived.map(e => [e.activity, e.authorEndpoint ?? null]), [['button', null], ['respond', 'demo:main']], '人的按下與端點的回應都在話題裡,順序如發生');

    const pick = fakeInteraction({ kind: 'select', customId: 'roles:1', values: ['203', '202'], messageId: 'm-10', channelId: 'c3', userId: 'u8' });
    await app.discord.onInteraction(pick);
    await settle(app.kernel);
    assert.deepEqual(platform.interactions.slice(-2), [
        { method: 'deferUpdate', id: pick.id },
        { method: 'followUp', id: pick.id, content: '已登記', ephemeral: true }
    ]);
    const select = topicEntries(app.kernel, 'c3').find(e => e.activity === 'select');
    assert.equal(select.content, 'select roles:1 203, 202');
    assert.deepEqual(select.meta.component.values, ['203', '202']);
    await app.stop();
});

test('動作回報:成功的 publish → action.done(帶訊息 id);平台拒絕 → action.failed(平台錯誤碼);驗證失敗 → action.failed(VALIDATION);都落在請求所在的話題', async () => {
    const platform = fakePlatform({ channelGuilds: { c4: '800' }, failAt: { setRoles: 50013 } });
    const app = await bootApp(platform, { demo: DEMO_PLUGIN_SOURCE });
    await sleep(30);
    const T1 = Date.parse('2026-12-07T10:00:00.000Z');

    // 釘選活動 → 端點請求 roles.set → 平台拒絕
    await app.discord.onActivity('channelPinsUpdate', fakeChannel({ id: 'c4', name: 'board' }), T1);
    await settle(app.kernel);
    // 人類訊息 → 端點請求 publish → 成功
    app.discord.onMessageCreate(fakeMessage({ content: '大家好', channelId: 'c4', channelName: 'board' }));
    await settle(app.kernel);
    // 成員加入 → 端點請求 publish 卻沒有文字 → 驗證失敗
    await app.discord.onActivity('guildMemberAdd', fakeMember({ id: 'u7', systemChannelId: 'c4', systemChannelName: 'board' }));
    await settle(app.kernel);

    assert.deepEqual(platform.roleChanges, [{ guildId: '800', userId: '501', add: ['202'], remove: [], reason: undefined }], '伺服器由頻道推得');
    assert.deepEqual(platform.published, [{ channelId: 'c4', payload: { content: '每週六 20:00 見', embed: null, components: [], mentions: [] } }], '驗證失敗的 publish 不會送出');

    const archived = topicEntries(app.kernel, 'c4');
    const [published, invalid] = archived.filter(e => e.activity === 'publish');
    const roles = archived.find(e => e.activity === 'roles.set');
    assert.deepEqual(globalThis.__demo.reports.map(e => [e.activity, e.target, e.meta]), [
        ['action.failed', roles.id, { guildId: '800', verb: 'roles.set', error: '缺少權限', code: 'UPSTREAM', platformCode: 50013 }],
        ['action.done', published.id, { guildId: '800', verb: 'publish', result: { messageId: '8000000000000001' } }],
        ['action.failed', invalid.id, { guildId: '800', verb: 'publish', error: 'publish:缺少文字(meta.text 或 content)', code: 'VALIDATION', platformCode: null }]
    ], '回報的對象是請求活動的 id,插件據此對上是哪一個請求');
    const topics = topicsOf(app.kernel, 'c4');
    for (const report of globalThis.__demo.reports) {
        const home = topics.find(topic => topic.ids.includes(report.id));
        assert.ok(home.ids.includes(report.target), `${report.activity} 與它的請求落在同一個話題`);
    }
    await app.stop();
});

test('動作回報(thread.open):討論串開好後回報 action.done,帶新討論串的頻道 id;thread.edit 成功不回報、失敗才回報', async () => {
    const platform = fakePlatform({ channelGuilds: { 105: '800' } });
    const app = await bootApp(platform, {});
    const request = (id, activity, target, meta) => ({
        id, authorId: 'tickets', content: activity, timestamp: Date.now(), authorEndpoint: 'tickets:main',
        origin: { platform: 'discord', channelId: '105' }, kind: 'activity', activity, target, meta
    });
    const opened = await app.discord.runAction(request('req-1', 'thread.open', null, { parent: '105', name: '工單 #1', invite: ['202'], text: '你好' }), '105');
    assert.deepEqual([opened.status, opened.result], ['done', { channelId: '7000000000000001' }]);
    await settle(app.kernel);
    const archived = topicEntries(app.kernel, '105');
    const report = archived.find(e => e.activity === 'action.done');
    assert.deepEqual([report.target, report.meta], ['req-1', { guildId: '800', verb: 'thread.open', result: { channelId: '7000000000000001' } }], '回報的對象是請求活動的 id');
    assert.deepEqual(platform.threads, [{ id: '7000000000000001', parent: '105', name: '工單 #1', invite: ['202'], text: '你好', locked: false }]);

    assert.equal((await app.discord.runAction(request('req-2', 'thread.edit', '7000000000000001', { locked: true }), '105')).status, 'done');
    assert.equal(platform.threads[0].locked, true);
    await settle(app.kernel);
    assert.equal(topicEntries(app.kernel, '105').filter(e => e.activity === 'action.done').length, 1, 'thread.edit 成功不回報');

    const failed = await app.discord.runAction(request('req-3', 'thread.edit', '999', { locked: false }), '105');
    assert.deepEqual([failed.status, failed.platformCode], ['failed', 10003]);
    await settle(app.kernel);
    const failure = topicEntries(app.kernel, '105').find(e => e.activity === 'action.failed');
    assert.deepEqual([failure.target, failure.meta.verb, failure.meta.error, failure.meta.platformCode], ['req-3', 'thread.edit', '討論串不存在', 10003]);
    await app.stop();
});

test('互動已過期:互動表回 false → 回覆改以一般訊息送回頻道(不引用互動),內容不遺失', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_PLUGIN_SOURCE });
    await sleep(30);
    const rules = fakeInteraction({ kind: 'command', name: 'rules' });
    await app.discord.onInteraction(rules);
    app.discord.interactions.close();                     // 模擬憑證到期:等待回覆的互動表清空
    await settle(app.kernel);
    assert.deepEqual(platform.interactions, []);
    assert.deepEqual(platform.sent, [{ channelId: 'c1', content: '請對彼此友善', referenceId: null }]);
    await app.stop();
});

// ── 純函式 ───────────────────────────────────────────────────
test('splitContent:超過長度上限的內容在換行或空格處切塊', () => {
    assert.deepEqual(splitContent('短訊息'), ['短訊息']);
    assert.deepEqual(splitContent(''), []);
    const long = ('a'.repeat(1500) + '\n') + 'b'.repeat(1500);
    const chunks = splitContent(long);
    assert.equal(chunks.length, 2);
    assert.ok(chunks.every(c => c.length <= 2000));
    assert.equal(chunks.join(''), long);
    const huge = 'x'.repeat(4500);
    assert.deepEqual(splitContent(huge).map(c => c.length), [2000, 2000, 500], '沒有可斷處就硬切');
});

// ── dry run(半實連唯讀)──────────────────────────────────────
test('DISCORD_DRY_RUN:環境變數開啟唯讀模式;未設 = 真送(預設)', () => {
    const prev = process.env.DISCORD_DRY_RUN;
    try {
        const mk = () => new DiscordCatch({ token: 'FAKE_TOKEN', clientFactory: () => fakePlatform().client });
        process.env.DISCORD_DRY_RUN = '1';
        assert.equal(mk().dryRun, true);
        process.env.DISCORD_DRY_RUN = 'true';
        assert.equal(mk().dryRun, true, 'true 字樣也算開');
        delete process.env.DISCORD_DRY_RUN;
        assert.equal(mk().dryRun, false, '預設關 = 真送');
    } finally {
        if (prev === undefined) delete process.env.DISCORD_DRY_RUN;
        else process.env.DISCORD_DRY_RUN = prev;
    }
});

test('dry run:平台端點的送出、指令的直接回覆與 purge 活動全部只印不送;登入與歷史不受影響', async () => {
    const platform = fakePlatform();
    const discord = new DiscordCatch({ token: 'FAKE_TOKEN', dryRun: true, clientFactory: () => platform.client });
    await discord.login();

    const registered = [];
    discord.registerTo({ register: ep => { registered.push(ep); return ep; } });
    assert.equal(registered.length, 1);
    const endpoint = registered[0];

    // 對話的回覆(端點寫進話題的 entry):符合認領條件(origin.platform 相符、非人類作者)在 dry run 下只印
    await endpoint.deliver('chan', 't1', [{
        id: 'x1', authorId: 'echo', content: '回:想在陽台種薄荷', authorEndpoint: 'echo:main',
        origin: { platform: 'discord', channelId: 'chan' }, replyToId: 'm1'
    }]);
    // 指令的直接回覆(ctx.reply → deliverDirect → 平台端點):同一條送出路徑
    await endpoint.deliver('chan', null, [{
        id: 'r1', authorId: 'commands', content: '🏓 Pong!', authorEndpoint: 'commands:reply',
        origin: { platform: 'discord', channelId: 'chan' }, replyToId: 'm2'
    }]);
    // purge 活動:非 dry run 時會呼叫平台的批次刪除
    await endpoint.deliver('chan', 't1', [{
        id: 'a1', authorId: 'commands', content: 'purge m2', authorEndpoint: 'commands:activity',
        origin: { platform: 'discord', channelId: 'chan' }, kind: 'activity', activity: 'purge', target: 'm2', meta: { count: 5 }
    }]);
    // 活動登記的頻道(chan)與派發頻道(other)不一致:與真送同一道保險,不執行並留紀錄
    const warnings = await captureWarnings(() => endpoint.deliver('other', null, [{
        id: 'a2', authorId: 'commands', content: 'purge m3', authorEndpoint: 'commands:activity',
        origin: { platform: 'discord', channelId: 'chan' }, kind: 'activity', activity: 'purge', target: 'm3', meta: { count: 5 }
    }]));
    assert.equal(warnings.length, 1, '頻道對不上的 purge 被略過並留下紀錄');
    assert.deepEqual(platform.sent, [], 'dry run 不呼叫平台的送出');
    assert.deepEqual(platform.deleted, [], 'dry run 不呼叫平台的批次刪除');

    // 唯讀能力不受影響:登入已完成、歷史照常可拉
    assert.equal(discord.botId, BOT);
    assert.deepEqual(await discord.getHistoryProvider().fetchRecentMessages('chan', 10), []);
    await discord.close();
});

test('dry run 下的互動:對互動的回覆、延期、確認與動作全部只印不送 —— 對平台零寫入', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_PLUGIN_SOURCE }, { dryRun: true });
    await sleep(30);
    assert.deepEqual(platform.registered, [], '指令不註冊');
    let rules; let press;
    const lines = await captureLogs(async () => {
        rules = fakeInteraction({ kind: 'command', name: 'rules' });
        await app.discord.onInteraction(rules);
        await settle(app.kernel);
        const ticket = fakeInteraction({ kind: 'command', name: 'ticket', channelId: 'c2' });
        await app.discord.onInteraction(ticket);
        await settle(app.kernel);
        press = fakeInteraction({ kind: 'button', customId: 'idea:1:vote', messageId: 'm-9', channelId: 'c3' });
        await app.discord.onInteraction(press);
        await settle(app.kernel);
        app.discord.onMessageCreate(fakeMessage({ content: '大家好', channelId: 'c4' }));
        await settle(app.kernel);
    });
    assert.deepEqual([platform.interactions, platform.published, platform.sent], [[], [], []], '沒有任何對平台的寫入');
    assert.deepEqual(lines.filter(line => line.startsWith('[dry-run]')), [
        '[dry-run] (未送出)互動 replyInteraction → ' + rules.id + ' 請對彼此友善',
        '[dry-run] (未執行)活動 modal → #c2',
        '[dry-run] (未送出)互動 deferUpdate → ' + press.id,
        '[dry-run] (未執行)活動 respond → #c3(3 字)',
        '[dry-run] (未執行)活動 publish → #c4(11 字)'
    ], '每一個對平台的寫入各印一行,說明將要做什麼');
    await app.stop();
});

test('平台端點的活動分支:purge 呼叫批次刪除而非送出訊息;其他活動不產生平台動作;上限 100', async () => {
    const platform = fakePlatform();
    const discord = new DiscordCatch({ token: 'FAKE_TOKEN', clientFactory: () => platform.client });
    await discord.login();
    const registered = [];
    discord.registerTo({ register: ep => { registered.push(ep); return ep; } });
    const endpoint = registered[0];
    const activity = (activity, meta, channelId = 'chan') => ({
        id: 'a', authorId: 'commands', content: `${activity} m`, authorEndpoint: 'commands:activity',
        origin: { platform: 'discord', channelId }, kind: 'activity', activity, target: 'm', meta
    });

    await endpoint.deliver('chan', 't1', [activity('purge', { count: 5 })]);
    await endpoint.deliver('chan', 't1', [activity('purge', { count: 500 })]);
    await endpoint.deliver('chan', 't1', [activity('purge', {})]);            // 沒有 count:不刪
    await endpoint.deliver('chan', 't1', [activity('pin', { note: 'x' })]);   // 平台沒有對應動作的活動
    // 活動登記的頻道(nope)與派發頻道(other)不一致:刪除不可逆,不執行、只留紀錄
    const warnings = await captureWarnings(() => endpoint.deliver('other', 't1', [activity('purge', { count: 3 }, 'nope')]));
    assert.equal(warnings.length, 1, '略過時留下紀錄');
    assert.match(warnings[0], /略過 purge 活動.*other.*nope/);
    // 別的平台的活動(origin.platform 不是 discord):平台端點不認領,send 不被呼叫
    await endpoint.deliver('chan', 't1', [{ ...activity('purge', { count: 7 }), origin: { platform: 'other', channelId: 'chan' } }]);

    assert.deepEqual(platform.deleted, [{ channelId: 'chan', count: 5 }, { channelId: 'chan', count: 100 }],
        'purge 刪除最近 count 則,超過平台上限以 100 計');
    assert.deepEqual(platform.sent, [], '活動事件從不被當成訊息送進頻道');
    await discord.close();
});
