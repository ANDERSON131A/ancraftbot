// tickets-feature.test.mjs — 客服工單:開單(表單)→ 記錄 → 私人討論串(thread.open 與它的回報)、
// 認領/結案/重開(含討論串裡的公告、上鎖與解鎖)、開不成時退回只記錄、每人可開的張數、自動完成、主控台佇列

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakeInteraction, fakePlatform } from './_fakes.mjs';

after(cleanupApps);

const MEMBER = { userId: '1001', roles: ['203'] };
const OTHER = { userId: '1002', roles: [] };
const STAFF = { userId: '1003', permissions: ['ADMINISTRATOR'] };
const STAFF2 = { userId: '1004', permissions: ['ADMINISTRATOR'] };
const T1 = '7000000000000001', T2 = '7000000000000002';      // 假平台開出來的討論串 id(依開的先後)
const OPEN = '待處理', DOING = '處理中', CLOSED = '已結案';

async function start(options = {}) {
    // 工單頻道屬於這個伺服器:平台回報動作結果時據此標上伺服器(真品從頻道的快取查)
    const platform = fakePlatform({ channelGuilds: { 101: '800' }, ...options });
    const app = await bootApp(platform, {}, { realFeatures: ['tickets'] });
    // 送進一次互動,回傳這一次當中對平台的互動呼叫(依先後;第一個是直接的回覆)。
    // 每一次都等管線靜止:開討論串的回報會再觸發一輪派發
    const send = async props => {
        const before = platform.interactions.length;
        await app.discord.onInteraction(fakeInteraction(props));
        await settle(app.kernel);
        return platform.interactions.slice(before).filter(call => call.method !== 'deferUpdate');
    };
    const first = async props => (await send(props))[0] ?? null;
    const spec = app.services.console.get('tickets');
    const env = { guildId: '800', actorId: 'console' };
    const settings = values => spec.settings.set(env, values);
    // 開單:回傳表單的直接回覆,另外帶著之後的追加回覆(討論串開好或開不成時)
    const openTicket = async (who, subject, detail, channelId = 'c1') => {
        const calls = await send({ kind: 'modal', name: 'ticket', customId: 'tickets:new', channelId, ...who, fields: [
            { customId: 'subject', value: subject }, { customId: 'detail', value: detail }
        ] });
        return Object.assign(calls[0], { followUps: calls.slice(1) });
    };
    const claim = (who, args, channelId = 'c1') => first({ name: 'ticket', subcommand: 'claim', args, channelId, ...who });
    const close = (who, args, channelId = 'c1') => first({ name: 'ticket', subcommand: 'close', args, channelId, ...who });
    const reopen = (who, args, channelId = 'c1') => first({ name: 'ticket', subcommand: 'reopen', args, channelId, ...who });
    const all = async () => (await spec.records.list(env, { limit: 100 })).records;      // 新 → 舊
    const toThread = () => platform.published.filter(call => call.channelId.startsWith('7000')).map(call => [call.channelId, call.payload.content]);
    const notifies = () => platform.published.filter(call => call.channelId === '102').map(call => call.payload);
    return { app, platform, send, first, spec, env, settings, openTicket, claim, close, reopen, all, toThread, notifies };
}

// 設定工單頻道、負責的身分組、開單提示與管理通知頻道
async function withThreads(ctx) {
    await ctx.settings({ parent: '101', staffRoles: ['202'], prompt: '請描述你遇到的問題' });
    await ctx.app.services.store.update('guilds/800', 'settings', draft => ({ ...draft, notifyChannel: '102' }));
    return ctx;
}

const pick = (records, number, keys) => Object.fromEntries(keys.map(key => [key, records.find(record => record.number === number)[key]]));

test('插件載入:一個閘門(含表單)與一個訂閱活動的端點;/ticket 有四個項目;主控台的管理頁與設定', async () => {
    const { app, platform, spec } = await start();
    const plugin = app.kernel.plugins.list().find(item => item.id === 'tickets');
    assert.deepEqual([plugin.gates.length, plugin.endpoints.length], [1, 1], '端點用來收回 thread.open 的回報');
    const command = platform.registered.at(-1).snapshot.global.find(item => item.name === 'ticket');
    assert.deepEqual(command.options.map(option => [option.name, option.description]),
        [['open', '開啟一張工單(填表單)'], ['claim', '認領工單(負責處理的人)'], ['close', '結案'], ['reopen', '重新開啟已結案的工單']]);
    assert.deepEqual([spec.records.name, spec.records.statuses, spec.records.transitions.map(step => step.label)], ['工單', [OPEN, DOING, CLOSED], ['認領', '取消認領', '結案', '結案', '重開']]);
    assert.deepEqual([spec.records.fields.map(field => field.key), spec.settings.fields.map(field => field.key)],
        [['subject', 'detail', 'requesterId', 'threadId'], ['parent', 'staffRoles', 'prompt', 'maxOpen']]);
});

test('只打 /ticket 沒有選項目:回一句有哪些項目;/ticket open 跳出表單(帶設定的開單提示)', async () => {
    const ctx = await start();
    const hint = await ctx.first({ name: 'ticket', ...MEMBER });
    assert.deepEqual([hint.method, hint.content, hint.ephemeral], ['reply', '請選擇要做的項目:open、claim、close、reopen', true]);
    const modal = await ctx.first({ name: 'ticket', subcommand: 'open', ...MEMBER });
    assert.deepEqual([modal.method, modal.spec.title, modal.spec.customId, modal.spec.fields.map(field => [field.customId, field.style, field.required, field.maxLength, field.placeholder])],
        ['modal', '開啟工單', 'tickets:new', [['subject', 'short', true, 100, '一句話說明問題'], ['detail', 'paragraph', true, 1000, undefined]]]);
    await ctx.settings({ prompt: '請描述你遇到的問題' });
    await ctx.first({ name: 'ticket', subcommand: 'open', ...MEMBER });
    assert.equal(ctx.platform.interactions.at(-1).spec.fields[1].placeholder, '請描述你遇到的問題');
});

test('還沒指定工單頻道:開單只記錄、不開討論串;編號遞增;主旨與說明必填;每個人同時能開的張數有上限', async () => {
    const ctx = await start();
    assert.deepEqual(await ctx.spec.stats(ctx.env), [
        { label: OPEN, value: 0 }, { label: DOING, value: 0 }, { label: CLOSED, value: 0 }, { label: '討論串', value: '未指定工單頻道(只記錄)' }
    ]);
    const first = await ctx.openTicket(MEMBER, '  付款失敗  ', '刷卡的時候一直轉圈圈');
    assert.deepEqual([first.content, first.followUps.length], ['已收到工單 #1。負責處理的人會再與你聯繫。', 0]);
    const [record] = await ctx.all();
    assert.deepEqual([record.number, record.subject, record.detail, record.requesterId, record.threadId, record.status, record.claimedBy],
        [1, '付款失敗', '刷卡的時候一直轉圈圈', '1001', null, OPEN, null]);
    assert.deepEqual([ctx.platform.threads.length, ctx.toThread().length], [0, 0], '沒有工單頻道:不請求開討論串');

    const blank = await ctx.openTicket(MEMBER, '', '   ');
    assert.deepEqual([blank.content, blank.ephemeral], ['主旨必須是 1–100 字', true], '表單的必填可以繞過:這裡再擋一次,訊息只有本人看得到');
    const again = await ctx.openTicket(MEMBER, '第二張', '內容');
    assert.equal(again.content, '你已經有 1 張還沒結案的工單(#1),結案之後才能再開新的。');
    assert.equal((await ctx.all()).length, 1, '被擋下的不記錄');

    assert.equal((await ctx.openTicket(OTHER, '別人的問題', '內容')).content, '已收到工單 #2。負責處理的人會再與你聯繫。');
    assert.equal((await ctx.openTicket(MEMBER, 'x'.repeat(101), '內容')).content, '主旨必須是 1–100 字');
    assert.equal((await ctx.openTicket(MEMBER, '可以', 'y'.repeat(1001))).content, '說明必須是 1–1000 字');
    assert.deepEqual((await ctx.all()).map(item => item.number), [2, 1], '新 → 舊');

    // 上限放寬為 2 張;0 = 不限
    await ctx.settings({ maxOpen: 2 });
    assert.equal((await ctx.openTicket(MEMBER, '第三張', '內容')).content, '已收到工單 #3。負責處理的人會再與你聯繫。');
    assert.equal((await ctx.openTicket(MEMBER, '第四張', '內容')).content, '你已經有 2 張還沒結案的工單(#1、#3),結案之後才能再開新的。');
    await ctx.settings({ maxOpen: 0 });
    assert.equal((await ctx.openTicket(MEMBER, '第四張', '內容')).content, '已收到工單 #4。負責處理的人會再與你聯繫。');
    assert.deepEqual(ctx.app.services.events.query('800', { module: 'tickets' }).events.map(event => event.kind),
        ['ticket.created', 'settings.updated', 'ticket.created', 'settings.updated', 'ticket.created', 'ticket.created'], '新 → 舊');
});

test('開單 → 私人討論串:thread.open 回報後把頻道 id 記到工單上、通知管理頻道、告訴開單的人討論串在哪', async () => {
    const ctx = await withThreads(await start());
    const pending = await ctx.openTicket(MEMBER, '付款失敗', '刷卡的時候一直轉圈圈');
    assert.equal(pending.content, '已收到工單 #1,正在建立討論串…', '表單的回覆先說已收到(討論串要等平台回報)');
    assert.deepEqual(ctx.platform.threads, [{ id: T1, parent: '101', name: '工單 #1 付款失敗', invite: ['202'], text: '**工單 #1**\n**主旨**:付款失敗\n**說明**:刷卡的時候一直轉圈圈\n\n_負責處理的人:在這裡使用 `/ticket claim` 認領,`/ticket close` 結案。_', locked: false }]);
    const [record] = await ctx.all();
    assert.equal(record.threadId, T1);
    assert.deepEqual(ctx.notifies(), [{ content: '新工單 #1:付款失敗(提出人 <@1001>)→ <#7000000000000001>', embed: null, components: [], mentions: ['users'] }]);
    assert.deepEqual(pending.followUps, [{ method: 'followUp', id: pending.id, content: `工單 #1 的討論串已建立:<#${T1}>`, ephemeral: true }], '追加一則只有本人看得到的回覆,指向討論串');
    assert.deepEqual(ctx.app.services.events.query('800', { module: 'tickets' }).events.map(event => [event.kind, event.title, event.targetId, event.link]),
        [['ticket.thread', '工單 #1 已開啟討論串', record.id, T1], ['ticket.created', '工單 #1:付款失敗', record.id, null], ['settings.updated', '設定已更新', null, null]],
        '新 → 舊;最舊的一筆是套用設定時記的');
    // 主旨本身就將近上限:討論串名稱加上「工單 #編號」之後超過平台的 100 字,依上限截斷
    await ctx.openTicket(OTHER, '長'.repeat(98), '內容');
    assert.deepEqual([ctx.platform.threads[1].name.length, ctx.platform.threads[1].id], [100, T2]);
});

test('討論串開不成(機器人缺權限):工單保留為只記錄,原因送到管理頻道,開單的人得到說明', async () => {
    const ctx = await withThreads(await start({ failAt: { createThread: 50013 } }));
    const pending = await ctx.openTicket(MEMBER, '付款失敗', '內容');
    assert.equal(pending.content, '已收到工單 #1,正在建立討論串…');
    const [record] = await ctx.all();
    assert.deepEqual([record.number, record.threadId, record.status], [1, null, OPEN], '工單還在,只是沒有討論串');
    assert.deepEqual(ctx.notifies().map(payload => payload.content), ['工單 #1:付款失敗 已記錄,但私人討論串開不成(改為只記錄)。原因:缺少權限']);
    assert.deepEqual(pending.followUps.map(call => [call.method, call.content, call.ephemeral]), [['followUp', '已收到工單 #1。負責處理的人會再與你聯繫。', true]]);
    assert.deepEqual(ctx.app.services.events.query('800', { module: 'tickets' }).events.map(event => [event.kind, event.title]),
        [['ticket.thread_failed', '工單 #1 的討論串開不成(改為只記錄)'], ['action.failed', '動作失敗:thread.open'], ['ticket.created', '工單 #1:付款失敗'], ['settings.updated', '設定已更新']],
        '工單自己的事件說明是哪一張;平台拒絕的動作另由外層統一記一筆');
});

test('認領、結案、重開:只有有管理權限的人能用;狀態與負責人記在工單上,討論串裡公告,結案上鎖、重開解鎖', async () => {
    const ctx = await withThreads(await start());
    await ctx.openTicket(MEMBER, '付款失敗', '內容');
    await ctx.openTicket(OTHER, '登入問題', '內容');
    ctx.platform.published.length = 0;

    const denied = await ctx.claim(MEMBER, { ticket: '1' });
    assert.equal(denied.content, '你沒有使用這項功能的權限。');
    const missing = await ctx.claim(STAFF, {});
    assert.equal(missing.content, '請指定工單編號(例:/ticket claim 12)。', '不在任何工單的討論串裡、又沒給編號');
    const unknown = await ctx.claim(STAFF, { ticket: '99' });
    assert.equal(unknown.content, '找不到這張工單。');
    assert.deepEqual(ctx.toThread(), [], '被拒絕的操作不公告');

    const claimed = await ctx.claim(STAFF, { ticket: '#1' });
    assert.deepEqual([claimed.content, claimed.ephemeral], ['已認領工單 #1,討論串:<#7000000000000001>。', true], '編號前面的 # 可有可無;回覆只有本人看得到');
    assert.deepEqual(pick(await ctx.all(), 1, ['status', 'claimedBy', 'closedBy']), { status: DOING, claimedBy: '1003', closedBy: null });
    assert.deepEqual(ctx.toThread(), [[T1, '**工單 #1**:<@1003>認領了這張工單。']]);
    assert.deepEqual(ctx.platform.published.map(call => call.payload.mentions), [['users']], '公告會提到認領的人');
    assert.equal((await ctx.claim(STAFF, { ticket: '1' })).content, '工單 #1 本來就是你在處理的。');
    assert.equal((await ctx.claim(STAFF2, { ticket: '1' })).content, '工單 #1 已經由 <@1003> 認領。');
    assert.equal((await ctx.claim(STAFF, { ticket: '2' }, T2)).content, '已認領工單 #2,討論串:<#7000000000000002>。', '在工單的討論串裡使用:不必給編號');
    assert.equal((await ctx.claim(STAFF, {}, 'c1')).content, '請指定工單編號(例:/ticket claim 12)。', '不在工單的討論串裡就一定要給編號');

    const closed = await ctx.close(STAFF, { ticket: '1', reason: '  已經解決了  ' });
    assert.equal(closed.content, '工單 #1 已結案:已經解決了。');
    assert.deepEqual(pick(await ctx.all(), 1, ['status', 'claimedBy', 'closedBy', 'closeReason']), { status: CLOSED, claimedBy: '1003', closedBy: '1003', closeReason: '已經解決了' });
    assert.deepEqual(ctx.toThread().at(-1), [T1, '**工單 #1**:已結案:已經解決了。這個討論串已上鎖;需要再處理時使用 `/ticket reopen 1`。']);
    assert.equal(ctx.platform.threads[0].locked, true, '結案:討論串上鎖');
    assert.equal((await ctx.close(STAFF, { ticket: '1' })).content, '工單 #1 已經結案了。');
    assert.equal((await ctx.reopen(STAFF, { ticket: '2' })).content, '工單 #2 目前的狀態是「處理中」,只有已結案的工單能重開。');

    await ctx.close(STAFF2, { ticket: '2' }, T2);
    const reopened = await ctx.reopen(STAFF2, {}, T2);
    assert.equal(reopened.content, '工單 #2 已重新開啟,由你負責處理,討論串:<#7000000000000002>。');
    assert.deepEqual(pick(await ctx.all(), 2, ['status', 'claimedBy', 'closedBy', 'closeReason']), { status: DOING, claimedBy: '1004', closedBy: '1004', closeReason: null });
    assert.deepEqual([ctx.platform.threads[1].locked, ctx.toThread().at(-1)], [false, [T2, '**工單 #2**:已重新開啟,由 <@1004>負責處理。']], '重開:解鎖並公告');

    // 待處理的工單可以直接結案
    await ctx.openTicket(MEMBER, '還沒人理的問題', '內容');
    assert.equal((await ctx.close(STAFF, { ticket: '3' })).content, '工單 #3 已結案。');
    assert.equal(ctx.platform.threads[2].locked, true);
    assert.equal((await ctx.claim(STAFF, { ticket: '3' })).content, '工單 #3 目前的狀態是「已結案」,只有待處理的工單能認領。');
});

test('自動完成:列出工單(新 → 舊),以編號或主旨篩選;值是編號', async () => {
    const ctx = await start();
    await ctx.openTicket(MEMBER, '付款失敗', '內容');
    await ctx.openTicket(OTHER, '登入問題', '內容');
    const choices = async (args, who = STAFF) => (await ctx.send({ kind: 'autocomplete', name: 'ticket', subcommand: 'claim', args, focused: 'ticket', ...who }))[0].choices;
    assert.deepEqual(await choices({ ticket: '' }), [{ name: '#2 登入問題(待處理)', value: '2' }, { name: '#1 付款失敗(待處理)', value: '1' }]);
    assert.deepEqual(await choices({ ticket: '1' }), [{ name: '#1 付款失敗(待處理)', value: '1' }], '編號前面符合');
    assert.deepEqual(await choices({ ticket: '登入' }), [{ name: '#2 登入問題(待處理)', value: '2' }], '主旨裡有這幾個字');
    assert.deepEqual(await choices({ ticket: 'zzz' }), []);
    assert.equal((await choices({ ticket: '' }, MEMBER))[0].value, '2', '自動完成不看權限(送出時才擋)');
});

test('主控台佇列:清單與狀態篩選、手動建立(只記錄)、從主控台改狀態同樣會公告與上鎖;設定的驗證', async () => {
    const ctx = await withThreads(await start());
    await ctx.openTicket(MEMBER, '付款失敗', '內容');
    const { spec, env } = ctx;
    const queue = await spec.records.list(env, { limit: 100 });
    assert.deepEqual(queue.records.map(record => [record.number, record.subject, record.status]), [[1, '付款失敗', OPEN]]);
    assert.equal((await spec.records.list(env, { status: DOING })).records.length, 0);

    // 手動建立:不開討論串,編號接著往下
    const { record } = await spec.records.save(env, { subject: '電話裡反映的問題', detail: '內容', requesterId: '777' });
    assert.deepEqual([record.number, record.threadId, record.requesterId], [2, null, '777']);
    await assert.rejects(spec.records.save(env, { subject: '缺少說明' }), { code: 'VALIDATION', message: '說明必須是 1–1000 字' });
    await assert.rejects(spec.records.save(env, { subject: 'ok', detail: 'ok', threadId: 't-x' }), { code: 'VALIDATION', message: '討論串必須是 id' });
    assert.equal(ctx.platform.threads.length, 1);

    // 主控台認領、取消認領、結案:討論串裡公告(不提任何人),結案上鎖
    const ticket = queue.records[0];
    await spec.records.transition(env, ticket.id, DOING);
    assert.deepEqual(pick((await spec.records.list(env, { limit: 100 })).records, 1, ['status', 'claimedBy']), { status: DOING, claimedBy: 'console' });
    assert.deepEqual(ctx.toThread().at(-1), [T1, '**工單 #1**:管理員(主控台)認領了這張工單。']);
    await spec.records.transition(env, ticket.id, OPEN);
    assert.deepEqual(pick((await spec.records.list(env, { limit: 100 })).records, 1, ['status', 'claimedBy']), { status: OPEN, claimedBy: null });
    assert.deepEqual(ctx.toThread().at(-1), [T1, '**工單 #1**:取消認領,回到待處理。']);
    await spec.records.transition(env, ticket.id, CLOSED);
    assert.equal(ctx.platform.threads[0].locked, true);
    assert.deepEqual(ctx.toThread().at(-1), [T1, '**工單 #1**:已結案。這個討論串已上鎖;需要再處理時使用 `/ticket reopen 1`。']);
    await assert.rejects(spec.records.transition(env, ticket.id, OPEN), { code: 'VALIDATION', message: '無法從「已結案」變更為「待處理」' });
    // 只記錄的工單(沒有討論串)改狀態:不公告,也不出錯
    await spec.records.transition(env, record.id, CLOSED);
    assert.equal(ctx.toThread().length, 3);
    assert.deepEqual(ctx.app.services.events.query('800', { module: 'tickets' }).events.map(event => [event.kind, event.title]), [
        ['record.status', '工單:#2 電話裡反映的問題 → 已結案'], ['record.status', '工單:#1 付款失敗 → 已結案'], ['record.status', '工單:#1 付款失敗 → 待處理'],
        ['record.status', '工單:#1 付款失敗 → 處理中'], ['record.created', '工單:#2 電話裡反映的問題'], ['ticket.thread', '工單 #1 已開啟討論串'], ['ticket.created', '工單 #1:付款失敗'],
        ['settings.updated', '設定已更新']
    ], '主控台的操作記通用的記錄事件;Discord 的操作記工單自己的事件');

    for (const [values, message] of [
        [{ parent: 'not-id' }, '工單頻道不合法'], [{ staffRoles: ['x'] }, '負責的身分組不合法'], [{ prompt: 'x'.repeat(101) }, '開單提示最多 100 字'],
        [{ maxOpen: -1 }, '每人同時可開的工單必須是 0–10(0 = 不限)'], [{ maxOpen: 11 }, '每人同時可開的工單必須是 0–10(0 = 不限)']
    ]) await assert.rejects(ctx.settings(values), { code: 'VALIDATION', message });
    assert.deepEqual((await spec.settings.get(ctx.env)).values, { parent: '101', staffRoles: ['202'], prompt: '請描述你遇到的問題', maxOpen: 1 });
});
