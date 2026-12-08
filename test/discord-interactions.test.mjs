// discord-interactions.test.mjs — Discord 互動:入向的兩種形狀、等待回覆的互動表、延期與備用回覆
// 時間以手動時鐘推進(平台要求 3 秒內回應,這裡驗證接入層如何代插件守住時限);client 是假的,零網路

import './_no-net.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInteractions, createCommandRegistry, commandParts, parseChoices, DEFAULT_MESSAGES } from '../src/platforms/discord/interactions.mjs';

const T0 = 1_700_000_000_000;
const flush = () => new Promise(resolve => setImmediate(resolve));

// 手動時鐘:setTimer 排進佇列;advance 推進時間,依到期順序執行回呼(每個回呼之後讓非同步工作收尾)
function manualClock(start = T0) {
    let clock = start;
    let seq = 0;
    const timers = new Map();
    return {
        now: () => clock,
        setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: clock + ms }); return id; },
        clearTimer: id => timers.delete(id),
        async advance(ms) {
            const target = clock + ms;
            for (;;) {
                const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                clock = due[1].at;
                timers.delete(due[0]);
                due[1].fn();
                await flush();
            }
            clock = target;
        },
        pending: () => timers.size
    };
}

// 假 client:記下每一次對平台的呼叫 [名稱, 互動 id, 選項];failAt 指定的名稱會失敗(模擬平台拒絕)
function fakeClient({ failAt = null } = {}) {
    const calls = [];
    const record = name => async (shape, options) => {
        calls.push([name, shape.id, options]);
        if (name === failAt) throw new Error('平台拒絕');
        return true;
    };
    return {
        calls,
        replyInteraction: record('reply'), deferInteraction: record('defer'), editOriginal: record('edit'),
        followUp: record('followUp'), respondChoices: record('choices'), deferUpdate: record('deferUpdate'), showModal: record('showModal')
    };
}

let seq = 0;
// 互動的純資料形狀(client 薄封裝提供的那種)
const shape = (kind, props = {}) => ({
    kind, id: `i${++seq}`, raw: { tag: `raw-${seq}` }, createdAt: T0,
    guildId: '111', guildName: '測試伺服器', channelId: 'c1', channelName: 'general',
    userId: 'u1', username: 'mika', isBot: false, permissions: ['ManageGuild'], roles: ['r1'], roleNames: ['志工'], pending: false,
    name: 'rules', options: [], ...props
});

async function setup({ client = fakeClient(), snapshot = { global: [{ name: 'rules', description: '查看規則' }] }, accept, log = () => {} } = {}) {
    seq = 0;                                     // 每個測試的互動 id 都從 i1 開始
    const clock = manualClock();
    const emitted = [];
    const ix = createInteractions({
        emit: message => emitted.push(message), client, accept, log,
        now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
    });
    ix.commands.set(snapshot);
    return { ix, client, clock, emitted };
}

// ── 純函式 ───────────────────────────────────────────────────
test('commandParts:指令 → 文字形與參數(子指令展開、過長的值截斷、實體型選項以 id 呈現)', () => {
    assert.deepEqual(commandParts({ name: 'rules', options: [] }), { text: '/rules', subcommand: null, args: {}, focused: null });
    assert.deepEqual(commandParts({ name: 'flow', options: [{ type: 1, name: 'run', options: [
        { type: 3, name: 'name', value: 'faq' }, { type: 3, name: 'input', value: 'x'.repeat(250) }, { type: 6, name: 'who', value: '999' }
    ] }] }), {
        text: `/flow run name:faq input:${'x'.repeat(200)}… who:999`, subcommand: 'run',
        args: { name: 'faq', input: 'x'.repeat(250), who: '999' }, focused: null
    }, '文字形的值截斷,完整的值留在參數裡');
    assert.deepEqual(commandParts({ name: 'ticket', options: [{ type: 3, name: 'subject', focused: true, value: 'f' }] }).args, { subject: 'f' });
    assert.equal(commandParts({ name: 'flow', options: [{ type: 1, name: 'run', options: [{ type: 3, name: 'input', focused: true, value: 'he' }] }] }).focused, 'input', '子指令裡正在輸入的欄位');
});

test('parseChoices:一行一個「值|名稱」;沒有 | 時值與名稱相同;最多 25 個;空行略過', () => {
    assert.deepEqual(parseChoices('faq|常見問題分流\nguide|新手指引\n\n 規則 '), [
        { name: '常見問題分流', value: 'faq' }, { name: '新手指引', value: 'guide' }, { name: '規則', value: '規則' }
    ]);
    assert.equal(parseChoices(Array.from({ length: 40 }, (_, i) => `v${i}`).join('\n')).length, 25);
    assert.deepEqual(parseChoices(''), []);
    assert.deepEqual(parseChoices(null), []);
});

// ── 指令 ─────────────────────────────────────────────────────
test('指令互動 → 訊息:id 帶 ix: 前綴、內容是指令的文字形、meta 帶伺服器與互動細節、作者帶權限與身分組', async () => {
    const { ix, emitted } = await setup({ snapshot: { global: [{ name: 'flow', description: '執行流程' }] } });
    const message = await ix.receive(shape('command', {
        name: 'flow', permissions: ['ManageGuild', 'Administrator'], options: [{ type: 1, name: 'run', options: [{ type: 3, name: 'name', value: 'faq' }] }]
    }));
    assert.equal(emitted.length, 1);
    assert.equal(message.id, 'ix:i1', '回覆以 ix: 前綴認出這是對互動的回覆');
    assert.equal(message.platform, 'discord');
    assert.equal(message.content, '/flow run name:faq');
    assert.deepEqual(message.author, { id: 'u1', tag: 'mika', isBot: false, permissions: ['MANAGE_GUILD', 'ADMINISTRATOR'], roles: ['志工'] });
    assert.deepEqual([message.channel.id, message.channel.name], ['c1', 'general']);
    assert.deepEqual(message.meta, {
        guildId: '111', guildName: '測試伺服器',
        interaction: { id: 'i1', type: 'command', name: 'flow', subcommand: 'run', args: { name: 'faq' }, focused: null, memberRoles: ['r1'], pending: false }
    });
    assert.equal(message.raw.tag, 'raw-1', '平台原生物件原樣留給需要的人(核心不觸碰)');
    assert.equal(ix.size(), 1, '登記為等待回覆');
});

test('回覆的可見性來自指令的宣告:預設只有執行者看得到;宣告 public 才公開', async () => {
    const a = await setup({ snapshot: { global: [{ name: 'rules', description: '查看規則', visibility: 'public' }] } });
    await a.ix.receive(shape('command'));
    await a.ix.answer('ix:i1', '規則全文');
    assert.deepEqual(a.client.calls, [['reply', 'i1', { content: '規則全文', ephemeral: false }]], 'ix: 前綴在 answer 裡被剝掉');

    const b = await setup();
    await b.ix.receive(shape('command'));
    await b.ix.answer('i1', '規則全文');
    assert.deepEqual(b.client.calls, [['reply', 'i1', { content: '規則全文', ephemeral: true }]]);
    assert.equal(b.clock.pending(), 1, '回覆之後只剩憑證到期的計時器(時效內仍可追加回覆)');
});

test('期限內沒有回覆 → 先延期;之後的回覆以編輯送達(可見性仍是宣告的那個)', async () => {
    const { ix, client, clock } = await setup({ snapshot: { global: [{ name: 'rules', description: '查看規則' }] } });
    await ix.receive(shape('command'));
    await clock.advance(2499);
    assert.deepEqual(client.calls, [], '期限之前不動作');
    await clock.advance(1);
    assert.deepEqual(client.calls, [['defer', 'i1', { ephemeral: true }]], '到期:向平台延期,平台上顯示思考中');
    await ix.answer('i1', '慢慢算出來的答案');
    assert.deepEqual(client.calls.at(-1), ['edit', 'i1', { content: '慢慢算出來的答案' }]);
    assert.equal(clock.pending(), 1, '只剩憑證到期的計時器');
});

test('延期之後再沒有回覆 → 以備用文字收尾;之後真的回覆了,取代備用文字', async () => {
    const { ix, client, clock } = await setup();
    await ix.receive(shape('command'));
    await clock.advance(6000);
    assert.deepEqual(client.calls.map(call => call[0]), ['defer', 'edit']);
    assert.deepEqual(client.calls.at(-1), ['edit', 'i1', { content: DEFAULT_MESSAGES.fallback }]);
    await ix.answer('i1', '遲來的回覆');
    assert.deepEqual(client.calls.at(-1), ['edit', 'i1', { content: '遲來的回覆' }]);
});

test('同一個互動回覆兩次 → 第二次是追加的一則(一樣只有執行者看得到);不存在的互動回 false', async () => {
    const { ix, client } = await setup();
    await ix.receive(shape('command'));
    await ix.answer('i1', '第一則');
    await ix.answer('i1', '第二則');
    assert.deepEqual(client.calls.map(call => [call[0], call[2].content, call[2].ephemeral]), [
        ['reply', '第一則', true], ['followUp', '第二則', true]
    ]);
    assert.equal(await ix.answer('ix:nope', '没人'), false);
    assert.equal(await ix.answer(null, '没有 id'), false);
});

test('平台拒絕回覆:只留紀錄、回 false,不丟出例外', async () => {
    const lines = [];
    const { ix } = await setup({ client: fakeClient({ failAt: 'reply' }), log: line => lines.push(line) });
    await ix.receive(shape('command'));
    assert.equal(await ix.answer('i1', '回覆'), false);
    assert.deepEqual(lines, ['[discord-adapter] 互動回覆失敗:平台拒絕']);
});

// ── 不進管線的互動 ────────────────────────────────────────────
test('未宣告的指令 → 回「目前無法使用」、不進管線;私訊裡 → 回「要在伺服器裡使用」;讀取範圍外 → 不回也不進', async () => {
    const a = await setup();
    assert.equal(await a.ix.receive(shape('command', { name: 'nope' })), null);
    assert.deepEqual(a.client.calls, [['reply', 'i1', { content: DEFAULT_MESSAGES.unavailable, ephemeral: true }]]);
    assert.equal(a.emitted.length, 0);
    assert.equal(a.clock.pending(), 0, '沒有進管線就不登記');

    const b = await setup();
    assert.equal(await b.ix.receive(shape('command', { guildId: null, guildName: null })), null);
    assert.deepEqual(b.client.calls, [['reply', 'i1', { content: DEFAULT_MESSAGES.guildOnly, ephemeral: true }]]);

    const c = await setup({ accept: () => false });
    assert.equal(await c.ix.receive(shape('command')), null);
    assert.equal(await c.ix.receive(shape('button')), null);
    assert.deepEqual(c.client.calls, [], '讀取範圍外:連按鈕的確認都不做');

    const d = await setup();
    assert.equal(await d.ix.receive(null), null);
    assert.equal(await d.ix.receive({ kind: 'command' }), null, '沒有 id');
    assert.equal(await d.ix.receive({ id: 'x', kind: 'unknown' }), null, '不認得的互動種類');
});

// ── 伺服器專屬的指令 ─────────────────────────────────────────
test('指令登記表:伺服器專屬的宣告優先,其次全域;沒有宣告的不進管線', async () => {
    const { ix, emitted, client } = await setup({ snapshot: {
        global: [{ name: 'rules', description: '查看規則' }],
        guilds: { '111': [{ name: '規則', description: '自訂', visibility: 'public' }] }
    } });
    assert.equal(ix.commands.find('111', 'rules').description, '查看規則');
    assert.equal(ix.commands.find('111', '規則').description, '自訂');
    assert.equal(ix.commands.find('222', '規則'), null, '別的伺服器看不到');
    assert.equal(ix.commands.size(), 2);
    await ix.receive(shape('command', { name: '規則' }));
    await ix.answer('i1', '自訂回覆');
    assert.deepEqual(client.calls, [['reply', 'i1', { content: '自訂回覆', ephemeral: false }]]);
    assert.equal(emitted.length, 1);
});

// ── 自動完成 ─────────────────────────────────────────────────
test('子指令可以各自宣告可見性:/rules 公開,/rules set 只有執行者看得到', async () => {
    const snapshot = { global: [{ name: 'rules', description: '規則', visibility: 'public', options: [
        { type: 1, name: 'set', description: '設定', visibility: 'ephemeral' }
    ] }] };
    const bare = await setup({ snapshot });
    await bare.ix.receive(shape('command'));
    await bare.ix.answer('i1', '規則全文');
    assert.deepEqual(bare.client.calls, [['reply', 'i1', { content: '規則全文', ephemeral: false }]], '指令本身沿用它的宣告');

    const sub = await setup({ snapshot });
    await sub.ix.receive(shape('command', { options: [{ type: 1, name: 'set' }] }));
    await sub.ix.answer('i1', '已更新');
    assert.deepEqual(sub.client.calls, [['reply', 'i1', { content: '已更新', ephemeral: true }]], '子指令的宣告優先');
});

test('自動完成 → 訊息(帶正在輸入的欄位);回覆的文字就是選項清單;期限內沒回覆就回空清單', async () => {
    const snapshot = { global: [{ name: 'flow', description: '執行流程' }] };
    const a = await setup({ snapshot });
    const message = await a.ix.receive(shape('autocomplete', { name: 'flow', options: [{ type: 1, name: 'run', options: [{ type: 3, name: 'name', value: 'f', focused: true }] }] }));
    assert.equal(message.meta.interaction.type, 'autocomplete');
    assert.equal(message.meta.interaction.focused, 'name');
    assert.equal(message.meta.interaction.args.name, 'f', '正在輸入的值也在參數裡');
    await a.ix.answer('i1', 'faq|常見問題分流\nguide|新手指引');
    assert.deepEqual(a.client.calls, [['choices', 'i1', [
        { name: '常見問題分流', value: 'faq' }, { name: '新手指引', value: 'guide' }
    ]]]);
    assert.equal(a.clock.pending(), 1, '回應之後只剩憑證到期的計時器');

    const b = await setup({ snapshot });
    await b.ix.receive(shape('autocomplete', { name: 'flow' }));
    await b.clock.advance(2500);
    assert.deepEqual(b.client.calls, [['choices', 'i1', []]], '沒有回覆也要在時限內回應');
    assert.equal(await b.ix.answer('i1', '太遲'), true, '之後的回覆照送(平台上已經不顯示)');
});

// ── 表單送出 ─────────────────────────────────────────────────
test('表單送出 → 訊息:內容是欄位的值、meta 帶 customId 與各欄位;回覆走同一條路', async () => {
    const { ix, client } = await setup();
    const message = await ix.receive(shape('modal', { name: null, customId: 'ticket:open', fields: [{ customId: 'subject', value: '螢幕會閃' }, { customId: 'detail', value: '如題' }] }));
    assert.equal(message.content, '螢幕會閃\n如題');
    assert.deepEqual(message.meta.interaction, { id: 'i1', type: 'modal', customId: 'ticket:open', fields: { subject: '螢幕會閃', detail: '如題' }, memberRoles: ['r1'], pending: false });
    await ix.answer('i1', '已收到');
    assert.deepEqual(client.calls, [['reply', 'i1', { content: '已收到', ephemeral: true }]]);
});

// ── 按鈕、下拉 ───────────────────────────────────────────────
test('按鈕、下拉 → 先向平台確認,再以活動事件進管線:動詞是種類、對象是所在的訊息、meta 帶 customId 與選取值', async () => {
    const { ix, client, emitted, clock } = await setup();
    const button = await ix.receive(shape('button', { name: null, customId: 'giveaway:3:join', messageId: 'm9', roles: ['r1', 'r2'] }));
    const select = await ix.receive(shape('select', { name: null, customId: 'roles:1', messageId: 'm10', values: ['r5', 'r6'] }));
    assert.deepEqual(client.calls, [['deferUpdate', 'i1', undefined], ['deferUpdate', 'i2', undefined]], '平台上就不會顯示「互動失敗」');
    assert.deepEqual([button.kind, button.activity, button.target, button.content, button.author.id], ['activity', 'button', 'm9', 'button giveaway:3:join', 'u1']);
    assert.deepEqual(select.meta, {
        guildId: '111', guildName: '測試伺服器',
        component: { customId: 'roles:1', values: ['r5', 'r6'], interactionId: 'i2', memberRoles: ['r1'], permissions: ['MANAGE_GUILD'] }
    }, '下拉:選取值在 values,按下成員的身分組在 memberRoles;entry 沒有 author 物件,所以權限也放在 meta');
    assert.deepEqual(button.meta.component, { customId: 'giveaway:3:join', values: [], interactionId: 'i1', memberRoles: ['r1', 'r2'], permissions: ['MANAGE_GUILD'] });
    assert.deepEqual([button.platform, button.channel.id], ['discord', 'c1'], '所屬平台與頻道:內核歸檔時據此補上 origin');
    assert.equal(button.raw, null, '活動不帶原始平台物件');
    assert.equal(emitted.length, 2);
    assert.equal(ix.shapeOf('i1')?.customId, 'giveaway:3:join', '動作表據此對按鈕的互動追加回覆');
    assert.equal(await ix.answer('i1', '已登記'), true, '對按鈕的互動只能追加(followUp)');
    assert.deepEqual(client.calls.at(-1), ['followUp', 'i1', { content: '已登記', ephemeral: true }]);
    await clock.advance(15 * 60 * 1000);
    assert.equal(ix.size(), 0, '憑證時效到了就忘記');
    assert.equal(await ix.answer('i1', '太遲'), false);
});

// ── 動作表用的兩個入口(respond / modal 動作)───────────────────
test('respond:互動還沒被回覆 → 這則就是它的回覆(可見性以指定為準);已延期 → 以編輯送達;回覆過了 → 追加一則;之後不再備用回覆', async () => {
    const spec = { title: '開工單', customId: 'ticket:open', fields: [{ customId: 'subject', label: '主旨' }] };

    const a = await setup();
    await a.ix.receive(shape('command'));
    await a.ix.respond(a.ix.shapeOf('i1'), { content: '已登記', ephemeral: true });
    assert.deepEqual(a.client.calls, [['reply', 'i1', { content: '已登記', ephemeral: true }]], '還沒回覆過:直接回覆,不會對未確認的互動追加');
    await a.clock.advance(6000);
    assert.equal(a.client.calls.length, 1, '期限與備用回覆的計時器已停');
    assert.equal(a.clock.pending(), 1, '只剩憑證到期的計時器');
    await a.ix.respond(a.ix.shapeOf('i1'), { content: '第二則', ephemeral: false });
    assert.deepEqual(a.client.calls.at(-1), ['followUp', 'i1', { content: '第二則', ephemeral: false }], '回覆過了:追加一則');

    const b = await setup();
    await b.ix.receive(shape('command'));
    await b.clock.advance(2500);
    await b.ix.respond(b.ix.shapeOf('i1'), { content: '慢慢算', ephemeral: true });
    assert.deepEqual(b.client.calls.at(-1), ['edit', 'i1', { content: '慢慢算' }], '已延期:以編輯送達');
});

test('modal:對還沒被延期的互動跳出表單,之後不再備用回覆;平台拒絕時錯誤原樣丟出(給動作表回報),計時器照舊', async () => {
    const spec = { title: '開工單', customId: 'ticket:open', fields: [{ customId: 'subject', label: '主旨' }] };

    const a = await setup();
    await a.ix.receive(shape('command'));
    assert.equal(a.clock.pending(), 3, '期限、備用回覆、憑證到期三個計時器');
    await a.ix.showModal(a.ix.shapeOf('i1'), spec);
    assert.deepEqual(a.client.calls, [['showModal', 'i1', spec]]);
    await a.clock.advance(6000);
    assert.equal(a.client.calls.length, 1, '表單已跳出:平台上不會再出現備用文字');
    assert.equal(a.clock.pending(), 1);

    const b = await setup({ client: fakeClient({ failAt: 'showModal' }) });
    await b.ix.receive(shape('command'));
    await assert.rejects(b.ix.showModal(b.ix.shapeOf('i1'), spec), /平台拒絕/);
    await b.clock.advance(6000);
    assert.deepEqual(b.client.calls.map(call => call[0]), ['showModal', 'defer', 'edit'], '跳不出表單:照舊延期,並以備用文字收尾');
    await assert.rejects(b.ix.respond({ id: 'nope' }, { content: 'x' }), { code: 'NOT_FOUND' });
});

test('close:清掉全部計時器與待回覆的互動;指令登記表的快照可以替換', async () => {
    const { ix, clock } = await setup();
    await ix.receive(shape('command'));
    await ix.receive(shape('button', { name: null, customId: 'x', messageId: 'm' }));
    assert.equal(ix.size(), 2);
    assert.ok(clock.pending() > 0);
    ix.close();
    assert.equal(ix.size(), 0);
    assert.equal(clock.pending(), 0);
    const registry = createCommandRegistry();
    registry.set({ global: [{ name: 'a', description: 'd' }], guilds: { '1': '不是陣列' } });
    registry.set({ global: [{ name: 'b', description: 'd' }] });
    assert.equal(registry.find(null, 'a'), null);
    assert.equal(registry.find(null, 'b').name, 'b');
    assert.equal(registry.size(), 1);
});
