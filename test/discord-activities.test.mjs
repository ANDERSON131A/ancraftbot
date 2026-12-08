// discord-activities.test.mjs — Discord 活動事件:活動表、intents、各動詞的訊息形狀、落點頻道、去重
// 活動不是誰說的話,卻是話題的上下文 —— 這裡驗證平台事件怎麼變成內核的活動事件(全程離線,假 client)

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACTIVITIES, ACTIVITY_TABLE, parseActivities, extraIntents } from '../src/platforms/discord/activities.mjs';
import { intentNamesFor, newestPinId } from '../src/platforms/discord/discordClient.mjs';
import DiscordCatch from '../src/platforms/discord/DiscordCatch.mjs';
import { boot } from '../src/host/boot.mjs';
import { coreRoot } from '../src/host/paths.mjs';
import { ContextBoxFile } from '../src/core/index.mjs';
import { ECHO_PLUGIN_SOURCE, captureLogs, fakeChannel, fakeMember, fakeMessage, fakePlatform, fakeVoiceState } from './_fakes.mjs';

const BASE = ['Guilds', 'GuildMessages', 'MessageContent', 'DirectMessages', 'GuildVoiceStates'];
const ALL = ['pin', 'unpin', 'join', 'leave', 'verify', 'voice'];
const T1 = Date.parse('2026-12-07T10:00:00.000Z');
const T2 = Date.parse('2026-12-07T11:00:00.000Z');

// 建立接入層(未指定 = 預設的全部活動)、完成登入(假 client,不連網),並記下它送進核心的每一則訊息;
// pins = 釘選清單變動事件、member = 成員事件、voice = 語音狀態事件(與 client 薄封裝轉來的形狀相同)
async function setup(fake, { activities, channels } = {}) {
    const discord = new DiscordCatch({
        token: 'FAKE_TOKEN', channels, activities,
        clientFactory: options => { fake.clientOptions = options; return fake.client; }
    });
    await discord.login();                      // client 就緒之後,釘選才查得到釘選清單
    const seen = [];
    discord.on('newMessage', message => seen.push(message));
    return {
        discord, seen,
        pins: (time, channel = fakeChannel()) => discord.onActivity('channelPinsUpdate', channel, time),
        member: (event, props) => discord.onActivity(event, props == null ? null : fakeMember(props)),
        voice: (oldState, newState) => discord.onActivity('voiceStateUpdate', oldState, newState)
    };
}
const outline = messages => messages.map(m => [m.kind, m.activity, m.target, m.author.id, m.author.isBot, m.channel.id, m.content]);

// ── 活動表 ───────────────────────────────────────────────────
test('活動表:空字串 = 預設的全部活動;逗號或空格分隔、依表順序去重;未登記的名稱明確失敗', () => {
    assert.deepEqual([...ACTIVITIES], [...ALL]);
    assert.deepEqual(parseActivities(undefined), [...ALL], '未設定 = 全部啟用');
    assert.deepEqual(parseActivities(''), [...ALL]);
    assert.deepEqual(parseActivities(' join,pin join voice '), ['pin', 'join', 'voice']);
    assert.throws(() => parseActivities('pin, reactor'), { code: 'UNKNOWN_ACTIVITY', message: /未登記的活動「reactor」/ });
    assert.throws(() => new DiscordCatch({ token: 'FAKE_TOKEN', activities: 'reactor' }), { code: 'UNKNOWN_ACTIVITY' }, '拼錯的設定在建立接入層時就失敗');
});

test('intents:基礎五個(含語音狀態);只有成員活動要求 Server Members Intent(特權),join、leave、verify 共用一個', () => {
    assert.deepEqual(intentNamesFor(['pin']), [...BASE]);
    assert.deepEqual(intentNamesFor(['pin', 'unpin']), [...BASE], '釘選活動不需要額外的 intent');
    assert.deepEqual(intentNamesFor(['pin', 'join', 'leave', 'verify']), [...BASE, 'GuildMembers']);
    assert.deepEqual(intentNamesFor(['voice']), [...BASE], '語音狀態屬基礎 intents');
    assert.deepEqual(extraIntents(['leave', 'verify']), ['GuildMembers']);
    assert.deepEqual(extraIntents(['verify', 'voice']), ['GuildMembers', 'GuildVoiceStates']);
    assert.deepEqual(extraIntents([...ALL]), ['GuildMembers', 'GuildVoiceStates'], '全部活動 = 基礎之外多要求成員(特權)與語音狀態兩個 intent');
});

test('活動表對照已安裝的平台函式庫:intent 名稱與事件名稱都實際存在(函式庫改版時在這裡現形)', async () => {
    const { GatewayIntentBits, Events } = (await import('discord.js')).default;   // 載入不連網
    for (const name of intentNamesFor([...ACTIVITIES])) {
        assert.equal(typeof GatewayIntentBits[name], 'number', `GatewayIntentBits.${name}`);
    }
    for (const verb of ACTIVITIES) {
        const event = ACTIVITY_TABLE[verb].event;
        assert.ok(Object.values(Events).includes(event), `${verb} 的平台事件「${event}」`);
    }
    assert.equal(Events.ClientReady, 'clientReady', '登入等候的事件(client 薄封裝以字面值等候它)');
});

test('newestPinId:取 pinned_at 最晚的釘選;清單為空或形狀不對回 null', () => {
    const pins = [{ id: 'a', pinned_at: '2026-12-01T00:00:00.000Z' }, { id: 'b', pinned_at: '2026-12-03T00:00:00.000Z' }, { id: 'c', pinned_at: '2026-12-02T00:00:00.000Z' }];
    assert.equal(newestPinId(pins), 'b');
    assert.equal(newestPinId([]), null);
    assert.equal(newestPinId([{ id: 'x' }]), null, '沒有 pinned_at');
    assert.equal(newestPinId([{ pinned_at: '2026-12-01T00:00:00.000Z' }]), null, '沒有 id');
    assert.equal(newestPinId(null), null);
    assert.equal(newestPinId('nope'), null);
});

// ── 釘選 ─────────────────────────────────────────────────────
test('釘選:時間戳非 null → pin,對象是最新釘選的訊息(另外查釘選清單);時間可以是數字或 Date', async () => {
    const fake = fakePlatform({ newestPin: 'm-9' });
    const { seen, pins } = await setup(fake);
    await pins(T1, fakeChannel({ id: 'c1', name: 'general' }));
    await pins(new Date(T2), fakeChannel({ id: 'c1', name: 'general' }));
    assert.deepEqual(fake.calls, [['fetchNewestPin', 'c1'], ['fetchNewestPin', 'c1']], '事件的頻道各向平台查一次釘選清單');
    assert.deepEqual(outline(seen), [
        ['activity', 'pin', 'm-9', 'system', false, 'c1', 'pin m-9'],
        ['activity', 'pin', 'm-9', 'system', false, 'c1', 'pin m-9']
    ], 'content 是內核補上的「動詞 對象」;動作者平台沒有提供,以系統身位代表,且不是機器人');
    assert.equal(seen[0].platform, 'discord');
    assert.equal(seen[0].raw, null, '活動不帶原始平台物件');
    assert.equal(seen[1].id !== seen[0].id, true, '活動訊息各有自己的 id');
});

test('解除釘選:時間戳為 null → unpin;對象是到現在為止最新的釘選,沒有記錄時留空', async () => {
    const known = fakePlatform({ newestPin: 'm-9' });
    const a = await setup(known);
    await a.pins(T1);
    await a.pins(null);
    assert.deepEqual(a.seen.map(m => [m.activity, m.target, m.content]), [['pin', 'm-9', 'pin m-9'], ['unpin', 'm-9', 'unpin m-9']]);

    const fresh = fakePlatform();
    const b = await setup(fresh);
    await b.pins(null);
    assert.deepEqual(b.seen.map(m => [m.activity, m.target, m.content]), [['unpin', null, 'unpin']], '內容只有動詞');
});

test('釘選去重:同一時間戳只發一次;被解除的是較早的釘選(時間戳不變)不發', async () => {
    const { seen, pins } = await setup(fakePlatform({ newestPin: 'm-9' }));
    await pins(T1);
    await pins(T1);                              // 同一事件重送
    await pins(T1);                              // 解除了較早的釘選:最後的釘選時間不變
    await pins(null);                            // 最後的釘選被解除
    await pins(null);                            // 同上,重送
    await pins(T2);                              // 新的一次釘選
    assert.deepEqual(seen.map(m => m.activity), ['pin', 'unpin', 'pin']);
});

test('釘選的落點:頻道不在讀取範圍內 → 不進管線、不向平台查詢,只留一行紀錄', async () => {
    const fake = fakePlatform({ newestPin: 'm-9' });
    const { seen, pins } = await setup(fake, { channels: 'other' });
    const lines = await captureLogs(() => pins(T1, fakeChannel({ id: 'c1', name: 'secret' })));
    assert.deepEqual(seen, []);
    assert.deepEqual(fake.calls, [], '範圍外的頻道不對平台做任何查詢');
    assert.deepEqual(lines, ['[discord-adapter] 略過 pin 活動:頻道不在讀取範圍內']);
});

test('釘選清單查詢失敗:活動照常進管線(對象留空),只留一行紀錄', async () => {
    const fake = fakePlatform({ newestPin: new Error('平台暫時無法回應') });
    const { seen, pins } = await setup(fake);
    const lines = await captureLogs(() => pins(T1), { errors: true });
    assert.deepEqual(seen.map(m => [m.activity, m.target, m.content]), [['pin', null, 'pin']]);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /查詢釘選清單失敗.*對象留空/);
});

// ── 成員加入、離開 ────────────────────────────────────────────
test('成員加入、離開:動作者是該成員,對象是成員 id,落點是伺服器的系統頻道', async () => {
    const { seen, member } = await setup(fakePlatform());
    await member('guildMemberAdd', { id: 'u7', username: 'newcomer', systemChannelId: 'sys', systemChannelName: 'welcome' });
    await member('guildMemberRemove', { id: 'u8', username: 'leaver', roles: ['Admin'] });
    assert.deepEqual(outline(seen), [
        ['activity', 'join', 'u7', 'u7', false, 'sys', 'join u7'],
        ['activity', 'leave', 'u8', 'u8', false, 'sys', 'leave u8']
    ]);
    assert.equal(seen[0].author.tag, 'newcomer');
    assert.deepEqual(seen[1].author.roles, ['Admin']);
});

test('機器人成員加入:如實標記 isBot(內核會略過)', async () => {
    const { seen, member } = await setup(fakePlatform());
    await member('guildMemberAdd', { id: 'b1', isBot: true });
    assert.deepEqual(outline(seen), [['activity', 'join', 'b1', 'b1', true, 'sys', 'join b1']]);
});

test('成員活動的落點:伺服器沒有系統頻道、或系統頻道不在讀取範圍內 → 不進管線,只留一行紀錄', async () => {
    const none = await setup(fakePlatform());
    const lines1 = await captureLogs(() => none.member('guildMemberAdd', { id: 'u7', systemChannelId: null }));
    assert.deepEqual(none.seen, []);
    assert.deepEqual(lines1, ['[discord-adapter] 略過 join 活動:伺服器沒有系統頻道']);

    const scoped = await setup(fakePlatform(), { channels: 'general' });
    const lines2 = await captureLogs(() => scoped.member('guildMemberRemove', { id: 'u7', systemChannelId: 'sys', systemChannelName: 'lobby' }));
    assert.deepEqual(scoped.seen, []);
    assert.deepEqual(lines2, ['[discord-adapter] 略過 leave 活動:系統頻道不在讀取範圍內']);

    // 頻道名稱不在快取裡:以 id 呈現,活動照常進管線
    await scoped.member('guildMemberAdd', { id: 'u7', systemChannelId: 'general', systemChannelName: null });
    assert.deepEqual(scoped.seen.map(m => [m.activity, m.channel.id, m.channel.name]), [['join', 'general', 'general']]);
});

// ── 通過會員審核、語音進出 ────────────────────────────────────
test('通過會員審核:成員資料更新時 pending 由 true 變 false 的那一次 → verify;其餘的更新不是活動', async () => {
    const { seen, discord } = await setup(fakePlatform());
    const before = fakeMember({ id: 'u7', pending: true });
    const after = fakeMember({ id: 'u7', pending: false, roles: ['成員'] });
    await discord.onActivity('guildMemberUpdate', before, { ...fakeMember({ id: 'u7', pending: true }), nickname: '小七' });   // 仍是待審核
    await discord.onActivity('guildMemberUpdate', fakeMember({ id: 'u7', pending: false }), fakeMember({ id: 'u7', pending: false }));   // 舊的已通過
    assert.deepEqual(seen, [], '只有「pending:是 → 否」的那一次才是通過審核');
    await discord.onActivity('guildMemberUpdate', before, after);
    assert.deepEqual(outline(seen), [['activity', 'verify', 'u7', 'u7', false, 'sys', 'verify u7']]);
    assert.deepEqual(seen[0].author.roles, ['成員'], '動作者是更新後的成員資料');
    assert.deepEqual(seen[0].meta, { guildId: '800', guildName: '測試伺服器' }, '活動帶所屬伺服器(名稱取得到就一併帶,歡迎訊息的 {伺服器} 用)');
});

test('語音進出:換了頻道才算 —— 語音頻道的 leave 與 join;靜音之類的狀態更新(頻道沒變)不是活動;meta 帶另一端的頻道', async () => {
    const { seen, voice } = await setup(fakePlatform());
    const channels = { '501': '大廳', '502': '一起玩' };
    const state = channelId => fakeVoiceState({ channelId, member: fakeMember({ id: 'u7', channels }) });
    await voice(state(null), state('501'));            // 進入語音
    await voice(state('501'), state('502'));           // 換房
    await voice(state('502'), state(null));            // 離開語音
    await voice(state('502'), state('502'));           // 頻道沒變(靜音、拒聽之類)
    assert.deepEqual(outline(seen), [
        ['activity', 'voice.join', 'u7', 'u7', false, '501', 'voice.join u7'],
        ['activity', 'voice.leave', 'u7', 'u7', false, '501', 'voice.leave u7'],
        ['activity', 'voice.join', 'u7', 'u7', false, '502', 'voice.join u7'],
        ['activity', 'voice.leave', 'u7', 'u7', false, '502', 'voice.leave u7']
    ]);
    assert.deepEqual(seen[1].channel.name, '大廳', '落點是語音頻道本身,名稱取自伺服器的頻道快取');
    assert.deepEqual(seen[1].meta, { guildId: '800', guildName: '測試伺服器', otherChannelId: '502' }, 'meta 帶成員換去的頻道');
    assert.deepEqual(seen[2].meta, { guildId: '800', guildName: '測試伺服器', otherChannelId: '501' });
    assert.deepEqual(seen[3].meta, { guildId: '800', guildName: '測試伺服器' }, '離開語音時另一端沒有頻道');
});

test('語音活動的落點:語音頻道不在讀取範圍內 → 不進管線,只留一行紀錄;沒有成員的狀態略過', async () => {
    const { seen, voice, discord } = await setup(fakePlatform(), { channels: 'general' });
    const state = channelId => fakeVoiceState({ channelId, member: fakeMember({ id: 'u7' }) });
    const lines = await captureLogs(() => voice(state('501'), state('502')));
    assert.deepEqual(seen, []);
    assert.deepEqual(lines, ['[discord-adapter] 略過 voice.leave 活動:語音頻道不在讀取範圍內', '[discord-adapter] 略過 voice.join 活動:語音頻道不在讀取範圍內']);
    await discord.onActivity('voiceStateUpdate', { channelId: '501' }, { channelId: '502' });     // 沒有成員
    assert.deepEqual(seen, []);
});

// ── 只處理已啟用的活動 ────────────────────────────────────────
test('只處理已啟用的活動;client 只收到已啟用的活動清單(據此決定 intents 與監聽的事件)', async () => {
    const fake = fakePlatform({ newestPin: 'm-9' });
    const { seen, pins, member } = await setup(fake, { activities: 'join' });
    assert.deepEqual(fake.clientOptions.activities, ['join']);
    await pins(T1);
    await member('guildMemberRemove', { id: 'u8' });
    assert.deepEqual(seen, [], '未啟用的釘選與離開活動都不處理');
    assert.deepEqual(fake.calls, []);
    await member('guildMemberAdd', { id: 'u7' });
    assert.deepEqual(seen.map(m => m.activity), ['join']);
});

test('onActivity 保證不丟出例外:形狀不對的事件只留一行紀錄,後續的活動照常', async () => {
    const { seen, pins, member, discord } = await setup(fakePlatform());
    const lines = await captureLogs(async () => {
        await discord.onActivity('channelPinsUpdate', null, T1);        // 沒有頻道
        await member('guildMemberAdd', null);                            // 沒有成員
        await pins(T1);                                                  // 之後的活動照常
    }, { errors: true });
    assert.equal(lines.filter(line => line.includes('活動事件處理異常')).length, 1);
    assert.equal(lines.filter(line => line.includes('伺服器沒有系統頻道')).length, 1);
    assert.deepEqual(seen.map(m => m.activity), ['pin']);
});

// ── 經過真實內核 ─────────────────────────────────────────────
const dirs = [];
const apps = [];
after(async () => {
    for (const app of apps) { try { await app.kernel.stop('test'); } catch { /* 測試結束時的重複關機可忽略 */ } }
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('活動事件進話題:經內核歸檔為上下文,落盤後帶著活動欄位;沒有訂閱活動的端點不被打擾', async () => {
    const fake = fakePlatform();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-act-data-'));
    const pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-act-plug-'));
    dirs.push(dataDir, pluginsDir);
    fs.writeFileSync(path.join(pluginsDir, 'echo.mjs'), ECHO_PLUGIN_SOURCE);
    class FakeDiscord extends DiscordCatch {
        constructor(options = {}) {
            super({ ...options, token: 'FAKE_TOKEN', activities: 'pin,join', clientFactory: () => fake.client });
        }
    }
    const app = await boot({
        platforms: ['discord'],
        paths: { dataDir, pluginsDir, firstPartyDir: path.join(coreRoot(), 'plugins.d') },
        kernelOptions: { logLevel: 'silent' },
        loadPlatform: async () => FakeDiscord,
        log: () => {}
    });
    apps.push(app);
    const [discord] = app.adapters;
    const settle = async () => {
        await app.kernel.gateway.whenIdle();
        await app.kernel.hub.drain();
    };

    await captureLogs(async () => {
        await discord.onActivity('guildMemberAdd', fakeMember({ id: 'u7', username: 'newcomer' }));
        await settle();
        discord.onMessageCreate(fakeMessage({ content: '大家好', authorId: 'u7', channelId: 'sys', channelName: 'system' }));
        await settle();
        await discord.onActivity('channelPinsUpdate', fakeChannel({ id: 'sys', name: 'system' }), T1);
        await settle();
    });
    await app.kernel.demuxer.flushAll();

    // 系統頻道的話題裡:兩則活動 + 人類訊息 + echo 的回覆。
    // echo 端點沒有訂閱活動 —— 它只回了一句話;平台端點收到活動也不產生任何動作
    const archived = app.kernel.demuxer.listTopics('sys')
        .flatMap(topic => app.kernel.demuxer.getTopicContext('sys', topic.topicId, 50));
    const activities = archived.filter(e => e.kind === 'activity');
    assert.deepEqual(activities.map(e => [e.activity, e.target, e.authorId]).sort(), [['join', 'u7', 'u7'], ['pin', undefined, 'system']]);
    assert.equal(archived.filter(e => e.kind !== 'activity').length, 2);
    assert.deepEqual(fake.sent.map(sent => sent.content), ['回:大家好']);

    // 落盤後活動欄位還在
    const { topics } = await ContextBoxFile.loadTopics('sys', { dataDir });
    const saved = topics.flatMap(t => t.msgs);
    assert.deepEqual(saved.filter(m => m.kind === 'activity').map(m => [m.activity, m.target ?? null]).sort(), [['join', 'u7'], ['pin', null]]);
});
