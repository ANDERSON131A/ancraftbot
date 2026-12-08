// discord-actions.test.mjs — 動作表:插件以活動事件請求的平台動作(驗證、頻道一致、dry run、執行)
// 內核不認識這些動作;這裡驗證每個動詞對應到 client 的哪個能力、擋下什麼、什麼情形不執行。client 是假的,零網路

import './_no-net.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createActionRunner, ACTIONS } from '../src/platforms/discord/actions.mjs';

// 假 client:記下每一次能力呼叫 [名稱, …參數];failAt 指定的名稱會失敗(模擬平台拒絕)
function fakeClient({ failAt = null } = {}) {
    const calls = [];
    const record = (name, result = true) => async (...args) => {
        calls.push([name, ...args]);
        if (name === failAt) throw Object.assign(new Error('缺少權限'), { code: 50013 });
        return result;
    };
    return {
        calls,
        bulkDelete: record('bulkDelete'), deleteMessage: record('deleteMessage'), publish: record('publish', { id: 'm-new' }),
        editMessage: record('editMessage'), followUp: record('followUp'), showModal: record('showModal'),
        setRoles: record('setRoles'), timeoutMember: record('timeoutMember'),
        createThread: record('createThread', { id: '7001' }), editThread: record('editThread'),
        connectVoice: record('connectVoice', { channelId: '501' }), playVoice: record('playVoice', { queued: 1 }), leaveVoice: record('leaveVoice')
    };
}

// 插件發出的活動事件:origin 指向本平台的頻道;沒有給 content 時是內核補的「動詞 對象」
const act = (activity, { channelId = 'chan', target = '101', content, meta = null, id = 'a1' } = {}) => ({
    id, authorId: 'plugin', content: content ?? (target == null ? activity : `${activity} ${target}`),
    timestamp: Date.now(), authorEndpoint: 'plugin:activity', origin: { platform: 'discord', channelId },
    kind: 'activity', activity, target, meta
});

async function setup(options = {}) {
    const client = fakeClient(options);
    // 假的互動表:還記得一個互動 i1;respond / modal 經它送出(真品會依互動的狀態選擇平台的方式,見 interactions 測試)
    const interactions = {
        shapes: { 'i1': { id: 'i1', customId: 'x' } },
        shapeOf: id => interactions.shapes[id] ?? null,
        respond: (shape, payload) => client.followUp(shape, payload),
        showModal: (shape, spec) => client.showModal(shape, spec)
    };
    const runner = createActionRunner({ client, interactions, guildOf: channelId => `guild-of-${channelId}`, dryRun: options.dryRun });
    return { client, runner, interactions, run: entry => runner.run(entry, entry.origin.channelId) };
}
const names = client => client.calls.map(call => call[0]);

test('動作表:每個動詞對應 client 的一個能力,參數已驗證', async () => {
    const { client, run } = await setup();
    assert.deepEqual([...ACTIONS], ['purge', 'delete', 'publish', 'edit', 'respond', 'modal', 'roles.set', 'timeout', 'thread.open', 'thread.edit', 'voice.open', 'voice.move', 'voice.edit', 'voice.close', 'voice.connect', 'voice.play', 'voice.leave']);

    assert.equal((await run(act('purge', { target: 'm0', meta: { count: 5 } }))).status, 'done');
    assert.deepEqual(client.calls.at(-1), ['bulkDelete', 'chan', 5]);
    await run(act('purge', { target: 'm0', meta: { count: 500 } }));
    assert.deepEqual(client.calls.at(-1), ['bulkDelete', 'chan', 100], '數量收斂在上限 100');
    const before = client.calls.length;
    await run(act('purge', { target: 'm0', meta: {} }));
    assert.equal(client.calls.length, before, '沒有數量就不刪');

    await run(act('delete'));
    assert.deepEqual(client.calls.at(-1), ['deleteMessage', 'chan', '101']);

    const published = await run(act('publish', { target: null, meta: { text: '週六 20:00 見', mentions: ['users'] } }));
    assert.deepEqual([published.status, published.result], ['done', { messageId: 'm-new' }], 'publish 回報訊息 id');
    assert.deepEqual(client.calls.at(-1), ['publish', 'chan', { content: '週六 20:00 見', embed: null, components: [], mentions: ['users'] }]);

    await run(act('edit', { content: '改過的內容' }));
    assert.deepEqual(client.calls.at(-1), ['editMessage', 'chan', '101', { content: '改過的內容', embed: null, components: [], mentions: [] }], '文字也可以放在活動的 content');

    await run(act('respond', { target: 'i1', meta: { text: '已登記' } }));
    assert.deepEqual(client.calls.at(-1), ['followUp', { id: 'i1', customId: 'x' }, { content: '已登記', ephemeral: true }]);
    await run(act('respond', { target: 'i1', meta: { text: '公開', public: true } }));
    assert.deepEqual(client.calls.at(-1)[2], { content: '公開', ephemeral: false });

    await run(act('modal', { target: 'i1', meta: { title: '送出工單', customId: 'ticket:open', fields: [{ customId: 'subject', label: '主旨', maxLength: 100 }, { customId: 'detail', label: '說明', style: 'paragraph' }] } }));
    assert.deepEqual(client.calls.at(-1), ['showModal', { id: 'i1', customId: 'x' }, {
        title: '送出工單', customId: 'ticket:open',
        fields: [{ customId: 'subject', label: '主旨', maxLength: 100 }, { customId: 'detail', label: '說明', style: 'paragraph' }]
    }]);

    await run(act('roles.set', { target: '201', meta: { add: ['10', '10', '11'], remove: ['12'], reason: '升級' } }));
    assert.deepEqual(client.calls.at(-1), ['setRoles', 'guild-of-chan', '201', { add: ['10', '11'], remove: ['12'], reason: '升級' }], '伺服器由頻道推得、重複的身分組去掉');

    await run(act('timeout', { target: '201', meta: { minutes: 10 } }));
    assert.deepEqual(client.calls.at(-1), ['timeoutMember', 'guild-of-chan', '201', { minutes: 10, reason: undefined }]);
});

test('只有元件或只有內嵌的訊息也算數;元件(按鈕、下拉)原樣交給 client', async () => {
    const { client, run } = await setup();
    const panel = { buttons: [{ label: '參加', style: 'success', customId: 'giveaway:1:join' }], select: undefined };
    await run(act('publish', { target: null, meta: { components: [panel, { select: { customId: 'roles:1', options: [{ value: 'r1', label: '遊戲組' }] } }] } }));
    assert.deepEqual(client.calls.at(-1)[2], { content: '', embed: null, components: [panel, { select: { customId: 'roles:1', options: [{ value: 'r1', label: '遊戲組' }] } }], mentions: [] });
    await run(act('publish', { target: null, meta: { embed: { title: '週報', description: '訊息量上升', fields: [{ name: '新成員', value: '12', inline: true }], color: 0x5865f2, footer: '社群小幫手', timestamp: true } } }));
    assert.equal(client.calls.at(-1)[2].embed.title, '週報');
});

test('respond 帶元件:實體型選單不必給選項,型別與上下限要合法;只有元件也算;預設只有執行者看得到', async () => {
    const { client, run } = await setup();
    const menu = { customId: 'settings:grant:demo', type: 'roles', placeholder: '挑身分組', min: 0, max: 10 };
    await run(act('respond', { target: 'i1', meta: { text: '誰可以管理這個模組?', components: [{ select: menu }] } }));
    assert.deepEqual(client.calls.at(-1), ['followUp', { id: 'i1', customId: 'x' }, { content: '誰可以管理這個模組?', ephemeral: true, components: [{ select: menu }] }]);
    await run(act('respond', { target: 'i1', meta: { components: [{ select: menu }], public: true } }));
    assert.deepEqual(client.calls.at(-1)[2], { content: '', ephemeral: false, components: [{ select: menu }] }, '只有元件、公開');
    await run(act('respond', { target: 'i1', meta: { text: '純文字' } }));
    assert.deepEqual(client.calls.at(-1)[2], { content: '純文字', ephemeral: true }, '沒有元件就不帶 components');
    assert.equal((await run(act('respond', { target: 'i1' }))).error, 'respond:缺少文字', '文字與元件都沒有');
    for (const [select, message] of [
        [{ type: 'nope', customId: 'x' }, '下拉選單的型別不合法(nope)'],
        [{ type: 'roles', customId: 'x', max: 30 }, '下拉選單的 max必須是 1–25 的整數'],
        [{ type: 'roles', customId: 'x', placeholder: '長'.repeat(151) }, '下拉選單的提示最多 150 字'],
        [{ customId: 'x' }, '下拉選單需要 1–25 個選項']
    ]) {
        const out = await run(act('respond', { target: 'i1', meta: { text: 't', components: [{ select }] } }));
        assert.deepEqual([out.status, out.error], ['failed', message], JSON.stringify(select));
    }
});

test('頻道一致:活動登記的頻道與派發頻道不一致 → 不執行、留一行紀錄', async () => {
    const client = fakeClient();
    const lines = [];
    const runner = createActionRunner({ client, warn: line => lines.push(line) });
    const entry = act('purge', { channelId: 'nope', meta: { count: 3 } });
    assert.deepEqual(await runner.run(entry, 'other'), { status: 'skipped', verb: 'purge' }, '被搬運過的活動不執行(刪除不可逆)');
    assert.match(lines[0], /略過 purge 活動.*other.*nope/);
    assert.deepEqual(client.calls, []);
});

test('不是給平台執行的活動:表上沒有的動詞一律略過、不留紀錄、不呼叫 client', async () => {
    const lines = [];
    const client = fakeClient();
    const runner = createActionRunner({ client, log: line => lines.push(line), warn: line => lines.push(line) });
    assert.deepEqual(await runner.run(act('pin'), 'chan'), { status: 'skipped', verb: 'pin' });
    assert.deepEqual(await runner.run(act('moderation.hit'), 'chan'), { status: 'skipped', verb: 'moderation.hit' }, '插件留給話題的紀錄不是平台動作');
    assert.deepEqual([client.calls, lines], [[], []]);
});

test('語音連線:connect 進房(回報 channelId)、play 排播音(檔案與音量)、leave 離開;參數錯了擋下', async () => {
    const { client, run } = await setup();
    assert.equal((await run(act('voice.connect', { target: '501' }))).status, 'done');
    assert.deepEqual(client.calls.at(-1), ['connectVoice', 'guild-of-chan', '501']);
    assert.equal((await run(act('voice.play', { meta: { file: 'C:/tmp/a.mp3', volume: 0.7 } }))).status, 'done');
    assert.deepEqual(client.calls.at(-1), ['playVoice', 'guild-of-chan', 'C:/tmp/a.mp3', { volume: 0.7 }]);
    assert.equal((await run(act('voice.play', { meta: { file: 'C:/tmp/a.mp3' } }))).status, 'done');
    assert.deepEqual(client.calls.at(-1)[3], { volume: null }, '音量可省略');
    assert.equal((await run(act('voice.leave', { target: '501' }))).status, 'done');
    assert.deepEqual(client.calls.at(-1), ['leaveVoice', 'guild-of-chan']);

    await run(act('voice.connect', { target: 'not-id' }));
    await run(act('voice.play', { meta: {} }));
    await run(act('voice.play', { meta: { file: 'x', volume: 2 } }));
    await run(act('voice.leave', { target: '' }));
    assert.equal(names(client).filter(name => name === 'connectVoice').length, 1, '參數不合法:client 不被呼叫');
});

test('dry run:一切只印不送,摘要說明將要做什麼;不產生任何 client 呼叫', async () => {
    const { client, run } = await setup({ dryRun: true });
    assert.equal((await run(act('purge', { target: 'm0', meta: { count: 5 } }))).status, 'dry-run');
    await run(act('publish', { target: null, meta: { text: 'x'.repeat(300), embed: { title: 't' }, components: [{ buttons: [{ label: 'a', customId: 'b' }] }] } }));
    await run(act('roles.set', { target: '201', meta: { add: ['10'], remove: ['12'] } }));
    await run(act('timeout', { target: '201', meta: { minutes: 30 } }));
    await run(act('delete', { target: '109' }));
    assert.deepEqual(client.calls, []);
    const lines = [];
    const runner = createActionRunner({ client, dryRun: true, log: line => lines.push(line) });
    await runner.run(act('purge', { target: 'm0', meta: { count: 5 } }), 'chan');
    await runner.run(act('publish', { target: null, meta: { text: 'x'.repeat(300) } }), 'chan');
    await runner.run(act('roles.set', { target: '201', meta: { add: ['10'], remove: ['12'] } }), 'chan');
    await runner.run(act('thread.open', { target: null, meta: { parent: '500', name: '工單 #1', invite: ['202'] } }), 'chan');
    await runner.run(act('thread.edit', { target: '7001', meta: { locked: true } }), 'chan');
    assert.deepEqual(lines, [
        '[dry-run] (未執行)活動 purge → #chan(5 則)', '[dry-run] (未執行)活動 publish → #chan(300 字)', '[dry-run] (未執行)活動 roles.set → #chan(+10 -12)',
        '[dry-run] (未執行)活動 thread.open → #chan(#500 「工單 #1」 +1 個身分組)', '[dry-run] (未執行)活動 thread.edit → #chan(上鎖)'
    ]);
});

test('驗證:一定被平台拒絕的參數在這裡擋下(FAILED + VALIDATION),client 不被呼叫', async () => {
    const { client, run } = await setup();
    const cases = [
        act('delete', { target: '不是 id' }),
        act('publish', { target: null }),                                              // 沒有文字:內容是內核補的「動詞」
        act('publish', { target: null, meta: { text: 'x'.repeat(2001) } }),
        act('publish', { target: null, meta: { text: 'ok', mentions: ['roles'] } }),
        act('publish', { target: null, meta: { text: 'ok', embed: { description: 'y'.repeat(4097) } } }),
        act('publish', { target: null, meta: { text: 'ok', components: [{ buttons: [{ label: '沒有 customId' }] }] } }),
        act('publish', { target: null, meta: { text: 'ok', components: [{ buttons: [{ label: 'x', style: 'neon', customId: 'c' }] }] } }),
        act('publish', { target: null, meta: { text: 'ok', components: [{ select: { customId: 's', options: [] } }] } }),
        act('edit', { target: '101', content: 'edit 101' }),                             // 內容剛好是預設形
        act('respond', { target: 'i9', meta: { text: '太遲' } }),                       // 互動已過期
        act('modal', { target: 'i1', meta: { title: '', customId: 'c', fields: [{ customId: 'a', label: 'A' }] } }),
        act('modal', { target: 'i1', meta: { title: 't', customId: 'c', fields: [{ customId: 'a', label: 'A' }, { customId: 'a', label: 'B' }] } }),
        act('modal', { target: 'i1', meta: { title: 't', customId: 'c', fields: [{ customId: 'a', label: 'A', maxLength: 9000 }] } }),
        act('modal', { target: 'i1', meta: { title: 't', customId: 'c', fields: [{ customId: 'a', label: 'A', maxLength: 10, value: 'x'.repeat(11) }] } }),   // 預填內容超過欄位上限
        act('roles.set', { target: '201', meta: {} }),
        act('roles.set', { target: '201', meta: { add: ['10'], remove: ['10'] } }),
        act('roles.set', { target: '201', meta: { add: ['not-id'] } }),
        act('timeout', { target: '201', meta: { minutes: 0 } }),
        act('timeout', { target: '201', meta: { minutes: 999999 } }),
        act('thread.open', { target: null, meta: { name: '沒有指定頻道' } }),
        act('thread.open', { target: null, meta: { parent: 'chan', name: 'n'.repeat(101) } }),
        act('thread.open', { target: null, meta: { parent: 'chan', name: 'ok', invite: ['not-id'] } }),
        act('thread.open', { target: null, meta: { parent: 'chan', name: 'ok', text: 'x'.repeat(2001) } }),
        act('thread.edit', { target: '7001', meta: {} }),
        act('thread.edit', { target: '7001', meta: { locked: 'yes' } }),
        act('thread.edit', { target: '7001', meta: { name: '' } }),
        act('thread.edit', { target: '不是 id', meta: { locked: true } })
    ];
    for (const entry of cases) {
        const result = await run(entry);
        assert.equal(result.status, 'failed', `${entry.activity} ${JSON.stringify(entry.meta)} 應該被擋下`);
        assert.equal(result.code, entry.activity === 'respond' ? 'NOT_FOUND' : 'VALIDATION');
        assert.equal(typeof result.error, 'string');
    }
    assert.deepEqual(client.calls, []);
});

test('討論串:thread.open 在指定頻道下開私人討論串(名稱、加入的身分組、第一則訊息),成功回傳新討論串的頻道 id;thread.edit 上鎖、解鎖或改名',
    async () => {
        const { client, run } = await setup();
        const opened = await run(act('thread.open', { target: null, meta: { parent: '500', name: '  工單 #1 付款  ', invite: ['202', '202', '203'] } }));
        assert.deepEqual([opened.status, opened.result], ['done', { channelId: '7001' }], '回報的結果是新討論串的頻道 id');
        assert.deepEqual(client.calls.at(-1), ['createThread', '500', { parent: '500', name: '工單 #1 付款', invite: ['202', '203'], text: null }], '名稱去掉前後空白、身分組去重');
        await run(act('thread.open', { target: null, meta: { parent: '500', name: 'n', text: '你好' } }));
        assert.deepEqual(client.calls.at(-1)[2], { parent: '500', name: 'n', invite: [], text: '你好' });

        const { run: dry } = await setup({ dryRun: true });
        assert.equal((await dry(act('thread.open', { target: null, meta: { parent: '500', name: 'n' } }))).status, 'dry-run', 'dry run 不開討論串');

        const { client: refused, run: fail } = await setup({ failAt: 'createThread' });
        const failed = await fail(act('thread.open', { target: null, meta: { parent: '500', name: 'n' } }));
        assert.deepEqual([failed.status, failed.code, failed.platformCode], ['failed', 'UPSTREAM', 50013], '平台拒絕(缺少權限):錯誤回到插件');
        assert.equal(refused.calls.length, 1);

        const { client: editor, runner, run: edit } = await setup();
        assert.equal((await edit(act('thread.edit', { target: '7001', meta: { locked: true } }))).status, 'done');
        assert.deepEqual(editor.calls.at(-1), ['editThread', '7001', { locked: true, name: null }]);
        await edit(act('thread.edit', { target: '7001', meta: { locked: false, name: ' 新名稱 ' } }));
        assert.deepEqual(editor.calls.at(-1), ['editThread', '7001', { locked: false, name: '新名稱' }]);
        assert.equal((await runner.run(act('thread.edit', { target: '7001', channelId: 'other', meta: { locked: true } }), 'chan')).status, 'skipped', '頻道不一致:不執行');
        assert.equal(editor.calls.length, 2);
    });

test('平台拒絕執行(缺少權限):failed + 原始訊息與平台的錯誤碼,不丟出例外', async () => {
    const { run } = await setup({ failAt: 'setRoles' });
    const result = await run(act('roles.set', { target: '201', meta: { add: ['10'] } }));
    assert.deepEqual([result.status, result.error, result.code, result.platformCode], ['failed', '缺少權限', 'UPSTREAM', 50013]);
});
