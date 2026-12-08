// roles-feature.test.mjs — 身分組面板:發布(帶身分組選單的訊息,取得訊息 id)、停用(選單變灰)、
// 重新發布(同一則訊息解鎖)、成員自選(比對面板與現有身分組 → roles.set 加減 + 回一句結果)、
// 可複選與限選一個、停用的面板不給選、記錄的驗證

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakeInteraction, fakePlatform } from './_fakes.mjs';
import { changesFor, panelPayload } from '../src/features/roles.mjs';

after(cleanupApps);

const DRAFT = '草稿', PUBLISHED = '已發布', OFF = '已停用';

async function start() {
    const platform = fakePlatform({ channelGuilds: { 101: '800' } });
    const app = await bootApp(platform, {}, { realFeatures: ['roles'] });
    const spec = app.services.console.get('roles');
    const env = { guildId: '800', actorId: 'console' };
    const save = async record => (await spec.records.save(env, record)).record;
    // 主控台的路徑(轉移)請求的動作是發後即忘:等平台的寫入計數穩定再斷言
    const stable = async () => {
        const count = () => platform.published.length + platform.edited.length + platform.roleChanges.length + platform.interactions.length;
        for (let quiet = 0; quiet < 3;) {
            const before = count();
            await settle(app.kernel);
            quiet = count() === before ? quiet + 1 : 0;
        }
    };
    const move = async (id, to) => {
        const { record } = await spec.records.transition(env, id, to);
        await stable();
        return record;
    };
    const all = async () => (await spec.records.list(env, { limit: 100 })).records;
    // publish 的回報把訊息 id 寫回記錄:等它落檔(主控台的停用/重新發布要靠它編輯同一則訊息)
    const withMessageId = async id => {
        for (let round = 0; round < 50; round++) {
            const doc = (await all()).find(item => item.id === id);
            if (doc?.messageId != null) return doc;
            await settle(app.kernel);
        }
        return null;
    };
    // 成員在面板上選身分組:先確認互動(deferUpdate),回覆是追加的 followUp
    const pick = async (record, userId, values, memberRoles = []) => {
        await app.discord.onInteraction(fakeInteraction({
            kind: 'select', customId: `roles:pick:${record.id}`, values, messageId: record.messageId ?? 'm-1',
            userId, roles: memberRoles, channelId: '101'
        }));
        await stable();
        return platform.interactions.slice().filter(call => call.method !== 'deferUpdate');
    };
    return { app, platform, spec, env, save, move, all, pick, withMessageId };
}

test('選單的加減清單(純函式):想要的加上、面板上不再要的移除;限面板上的身分組才算', () => {
    const record = { roles: ['201', '202', '203'] };
    assert.deepEqual(changesFor(record, ['203'], ['203']), { add: [], remove: [] }, '面板上的身分組剛好一致:不加不減');
    assert.deepEqual(changesFor(record, ['202', '203'], ['201', '203']), { add: ['202'], remove: ['201'] }, '面板上的 201 不再要:一併移除');
    assert.deepEqual(changesFor(record, ['203'], ['201', '202']), { add: ['203'], remove: ['201', '202'] });
    assert.deepEqual(changesFor(record, ['999', '202'], ['201']), { add: ['202'], remove: ['201'] }, '面板以外的身分組忽略');
    assert.deepEqual(changesFor(record, [], ['201']), { add: [], remove: ['201'] }, '全清:面板上的都移除');
});

test('面板的訊息組成(純函式):標題+說明、身分組選單;限選一個的 max 是 1;停用的選單帶 disabled', () => {
    const record = { id: 'r1', name: '自選身分組', title: '挑你的身分組', text: '想換隨時再選', mode: 'multiple', roles: ['201', '202'] };
    const panel = panelPayload(record);
    assert.equal(panel.content, '**挑你的身分組**\n想換隨時再選');
    assert.deepEqual(panel.components, [{ select: { type: 'roles', customId: 'roles:pick:r1', placeholder: '選擇身分組', min: 0, max: 25 } }]);
    assert.equal(panelPayload({ ...record, mode: 'single' }).components[0].select.max, 1);
    assert.equal(panelPayload({ ...record }, { disabled: true }).components[0].select.disabled, true);
    assert.equal(panelPayload({ ...record, title: '', text: '' }).content, '**自選身分組**', '沒有標題用名稱;沒有說明就只有標題');
});

test('記錄驗證:名稱不重複、身分組 1–25 個、選擇方式二選一;發布之前要先指定頻道', async () => {
    const { spec, save, move, all, env } = await start();
    const first = await save({ name: '自選身分組', title: '挑', mode: 'multiple', roles: ['202', '203'] });
    assert.equal(first.status, DRAFT);
    await assert.rejects(save({ name: '自選身分組', mode: 'multiple', roles: ['202'] }), /已經有「自選身分組」/);
    await assert.rejects(save({ name: 'x', mode: 'multiple', roles: [] }), /必須是 1–25 個/);
    await assert.rejects(save({ name: 'x', mode: 'multiple', roles: ['abc'] }), /必須是 id/);
    await assert.rejects(save({ name: 'x', mode: '隨便', roles: ['202'] }), /選擇方式必須是/);
    await assert.rejects(save({ name: 'x', mode: 'multiple', roles: Array.from({ length: 26 }, (_, index) => String(300 + index)) }), /必須是 1–25 個/);
    await assert.rejects(move(first.id, PUBLISHED), /發布之前要先指定發布頻道/);
    assert.equal((await all())[0].status, DRAFT, '發布失敗:還是草稿');
    assert.deepEqual(await spec.stats(env), [{ label: '已發布 / 全部', value: '0 / 1' }, { label: '面板上的身分組合計', value: 0 }, { label: '可複選的面板', value: 0 }]);
});

test('發布:publish 帶標題、說明與身分組選單;回報之後把訊息 id 記到記錄上', async () => {
    const { platform, save, move, all, withMessageId } = await start();
    const record = await save({ name: '自選身分組', title: '挑你的身分組', text: '想換隨時再選', mode: 'multiple', roles: ['202', '203'], channel: '101' });
    await move(record.id, PUBLISHED);
    assert.deepEqual(platform.published, [{
        channelId: '101',
        payload: { content: '**挑你的身分組**\n想換隨時再選', embed: null, components: [{ select: { type: 'roles', customId: `roles:pick:${record.id}`, placeholder: '選擇身分組', min: 0, max: 25 } }], mentions: [] }
    }]);
    const saved = await withMessageId(record.id);
    assert.equal(saved.messageId, '8000000000000001', 'publish 的回報帶訊息 id');
});

test('停用與重新發布:同一則訊息用 edit 更新,選單變灰再恢復;訊息 id 不變', async () => {
    const { platform, save, move, all, withMessageId } = await start();
    const record = await save({ name: '面板', mode: 'single', roles: ['202'], channel: '101' });
    const moved = await move(record.id, PUBLISHED);
    await withMessageId(record.id);
    await move(record.id, OFF);
    assert.deepEqual(platform.edited, [{
        channelId: '101', messageId: '8000000000000001',
        payload: { content: '**面板**', embed: null, components: [{ select: { type: 'roles', customId: `roles:pick:${record.id}`, placeholder: '選擇身分組', min: 0, max: 1, disabled: true } }], mentions: [] }
    }], '停用:選單變灰(限選一個的面板 max 是 1)');
    await move(record.id, PUBLISHED);
    assert.equal(platform.edited.length, 2);
    assert.equal(platform.edited[1].payload.components[0].select.disabled, undefined, '重新發布:選單恢復');
    assert.equal(platform.published.length, 1, '第二次發布不重貼');
    assert.equal((await all())[0].messageId, '8000000000000001');
    assert.equal(moved.status, PUBLISHED);
});

test('成員自選:加上想要的、移除不要的;限選一個的面板會把其他面板身分組換掉', async () => {
    const { platform, save, move, pick, spec, env } = await start();
    const multiple = await save({ name: '自選身分組', mode: 'multiple', roles: ['201', '202', '203'], channel: '101' });
    const single = await save({ name: '擇一', mode: 'single', roles: ['201', '202', '203'], channel: '101' });
    await move(multiple.id, PUBLISHED);
    await move(single.id, PUBLISHED);

    // 複選:面板外沒有身分組,挑 202 → 只加 202
    let calls = await pick(multiple, '5001', ['202'], []);
    assert.deepEqual(platform.roleChanges.at(-1), { guildId: '800', userId: '5001', add: ['202'], remove: [], reason: 'roles:自選身分組' });
    assert.deepEqual(calls.map(call => [call.method, call.content, call.ephemeral]), [['followUp', '已加入:<@&202>', true]], '回覆只有本人看得到');

    // 複選:有 201、202,只留 202 → 移除 201
    calls = await pick(multiple, '5002', ['202'], ['201', '202']);
    assert.deepEqual(platform.roleChanges.at(-1), { guildId: '800', userId: '5002', add: [], remove: ['201'], reason: 'roles:自選身分組' });
    assert.equal(calls.at(-1).content, '已移除:<@&201>');

    // 單選:有 201、202,挑 203 → 加 203、移除 201 和 202
    calls = await pick(single, '5003', ['203'], ['201', '202']);
    assert.deepEqual(platform.roleChanges.at(-1), { guildId: '800', userId: '5003', add: ['203'], remove: ['201', '202'], reason: 'roles:擇一' });
    assert.equal(calls.at(-1).content, '已加入:<@&203>、已移除:<@&201>、<@&202>');

    // 什麼都不用改
    calls = await pick(multiple, '5004', ['201'], ['201']);
    assert.deepEqual(platform.roleChanges.length, 3, '沒有請求平台動作');
    assert.equal(calls.at(-1).content, '你的身分組已經是這樣了,沒有需要調整的。');
    // 面板以外的身分組:不算變更
    calls = await pick(multiple, '5005', ['999'], []);
    assert.equal(calls.at(-1).content, '你的身分組已經是這樣了,沒有需要調整的。');
    assert.deepEqual(await spec.stats(env), [{ label: '已發布 / 全部', value: '2 / 2' }, { label: '面板上的身分組合計', value: 6 }, { label: '可複選的面板', value: 1 }]);
});

test('停用的面板不給選;記錄被移除的面板回找不到;選完記一筆事件', async () => {
    const { app, platform, save, move, pick } = await start();
    const record = await save({ name: '面板', mode: 'multiple', roles: ['202', '203'], channel: '101' });
    const published = await move(record.id, PUBLISHED);
    await pick(published, '5006', ['202'], []);
    assert.deepEqual(app.services.events.query('800', { module: 'roles' }).events.map(event => event.kind),
        ['roles.pick', 'record.status', 'record.created'], '新 → 舊');
    assert.match(app.services.events.query('800', { module: 'roles' }).events[0].detail, /加入:<@&202>/);
    await move(record.id, OFF);
    const calls = await pick(published, '5007', ['202'], []);
    assert.equal(calls.at(-1).content, '這個面板已停用:身分組要請管理員手動調整。');
    assert.equal(platform.roleChanges.length, 1, '停用的面板不請求動作');
    const ghost = await pick({ id: 'nope', messageId: '8000000000000001' }, '5008', ['202'], []);
    assert.equal(ghost.at(-1).content, '找不到這個面板(可能已被移除)。');
});
