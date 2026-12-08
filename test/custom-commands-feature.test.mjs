// custom-commands-feature.test.mjs — 自訂指令:記錄的驗證、發布後註冊成該伺服器的專屬斜線指令、
// 對象(所有成員/已通過審核/管理員)與可見性、停用與收回、與內建指令重名、每伺服器上限、重新開機後重新註冊

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, cleanupApps, settle, sleep } from './_app.mjs';
import { fakeInteraction, fakePlatform } from './_fakes.mjs';

after(cleanupApps);

const ADMIN = { userId: 'admin', permissions: ['ADMINISTRATOR'] };
const MEMBER = { userId: 'mika', roles: ['203'] };
const ON = '啟用中';
const custom = (name, extra = {}) => ({ name, description: `${name} 的說明`, reply: `${name} 的回覆`, audience: 'everyone', visibility: 'ephemeral', ...extra });

async function start(dataDir = null) {
    const platform = fakePlatform();
    const app = await bootApp(platform, {}, { realFeatures: ['custom-commands', 'rules'], dataDir });
    const send = async props => {
        await app.discord.onInteraction(fakeInteraction(props));
        await settle(app.kernel);
        return platform.interactions.filter(call => call.method !== 'deferUpdate').at(-1) ?? null;
    };
    const spec = app.services.console.get('custom-commands');
    const env = { guildId: '800', actorId: 'console' };
    // 新增並發布;等宿主把指令推送給平台(合併延遲)
    const publish = async (input, guildEnv = env) => {
        const { record } = await spec.records.save(guildEnv, input);
        await spec.records.transition(guildEnv, record.id, ON);
        await sleep(40);
        return record;
    };
    const registered = () => platform.registered.at(-1).snapshot;
    return { app, platform, send, spec, env, publish, registered };
}

test('插件載入:沒有固定的指令,只有一個閘門;主控台的管理頁', async () => {
    const { app, platform } = await start();
    const plugin = app.kernel.plugins.list().find(item => item.id === 'custom-commands');
    assert.deepEqual([plugin.gates.length, plugin.endpoints.length], [1, 0]);
    assert.deepEqual(platform.registered.at(-1).snapshot.global.map(command => command.name), ['rules'], '內建指令之外沒有多註冊任何指令');
    const { spec } = await start();
    assert.deepEqual([spec.records.name, spec.records.statuses, spec.records.transitions.map(step => step.label)], ['指令', ['草稿', ON, '已停用'], ['發布', '停用', '重新發布', '收回']]);
    assert.deepEqual(spec.records.fields.map(field => field.key), ['name', 'description', 'reply', 'audience', 'visibility']);
});

test('發布:草稿還不是指令;啟用中才註冊成該伺服器的專屬指令並回覆固定的文字(名稱可以用中文)', async () => {
    const { send, spec, env, publish, registered } = await start();
    const { record } = await spec.records.save(env, custom('ip', { reply: 'play.example.com', visibility: 'public' }));
    assert.deepEqual([record.status, record.audience, record.visibility], ['草稿', 'everyone', 'public']);
    assert.equal((await send({ name: 'ip', ...MEMBER })).content, '這個指令目前無法使用。', '草稿:平台還不認得這個指令,接入層直接回覆');

    await spec.records.transition(env, record.id, ON);
    await sleep(40);
    assert.deepEqual(registered().guilds['800'], [{ name: 'ip', description: 'ip 的說明', visibility: 'public', scope: '800' }], '註冊到該伺服器(不是全域)');
    assert.deepEqual(registered().global.map(command => command.name), ['rules']);
    const reply = await send({ name: 'ip', ...MEMBER });
    assert.deepEqual([reply.method, reply.content, reply.ephemeral], ['reply', 'play.example.com', false], '可見性:公開');

    await publish(custom('伺服器ip', { reply: '同上' }));
    assert.deepEqual(registered().guilds['800'].map(command => command.name), ['ip', '伺服器ip']);
    assert.equal((await send({ name: '伺服器ip', ...MEMBER })).content, '同上', '中文名稱');

    // 別的伺服器沒有這個指令
    assert.equal((await send({ name: 'ip', guildId: '900' })).content, '這個指令目前無法使用。');
});

test('驗證:名稱的規則、不能重名、說明與回覆的長度;發布時不能與內建指令重名', async () => {
    const { spec, env } = await start();
    for (const name of ['IP', 'has space', 'x'.repeat(33), '', 'a/b']) {
        await assert.rejects(spec.records.save(env, custom(name)), { code: 'VALIDATION', message: '指令名稱必須是 1–32 字的小寫英數、底線、連字號或中文' }, JSON.stringify(name));
    }
    for (const name of ['a_b-c9', 'ヷ', '指令']) assert.equal((await spec.records.save(env, custom(name))).record.name, name, `${JSON.stringify(name)} 是合法的名稱`);
    await assert.rejects(spec.records.save(env, custom('a_b-c9')), { code: 'VALIDATION', message: '已經有一個叫「a_b-c9」的指令' });
    await assert.rejects(spec.records.save(env, custom('ok', { description: '' })), { code: 'VALIDATION', message: '說明必須是 1–100 字' });
    await assert.rejects(spec.records.save(env, custom('ok', { reply: 'x'.repeat(1501) })), { code: 'VALIDATION', message: '回覆內容必須是 1–1500 字' });
    await assert.rejects(spec.records.save(env, custom('ok', { audience: 'robots' })), { code: 'VALIDATION', message: '「誰可以使用」不合法' });

    // 與內建指令(/rules)重名:存得成草稿,發布時擋下
    const { record } = await spec.records.save(env, custom('rules'));
    await assert.rejects(spec.records.transition(env, record.id, ON), { code: 'VALIDATION', message: '「rules」是內建指令的名稱,請換一個' });
    assert.equal(spec.records && (await spec.records.list(env)).records.find(item => item.id === record.id).status, '草稿', '發布失敗:還是草稿');
});

test('對象:所有成員、一般成員(已通過會員審核)、管理員;沒資格的只有執行者看得到拒絕', async () => {
    const { app, send, publish } = await start();
    await publish(custom('verify-gate', { audience: 'verified', visibility: 'public' }));
    await publish(custom('admin-only', { audience: 'admins', visibility: 'public' }));
    await publish(custom('everyone-cmd'));
    const pending = await send({ name: 'verify-gate', ...MEMBER, pending: true });
    assert.deepEqual([pending.content, pending.ephemeral], ['通過會員審核之後才能使用這個指令。', true], '指令是公開的,拒絕仍然只有執行者看得到');
    assert.equal((await send({ name: 'verify-gate', ...MEMBER, pending: false })).ephemeral, false);
    assert.equal((await send({ name: 'admin-only', ...MEMBER })).content, '你沒有使用這項功能的權限。');
    assert.equal((await send({ name: 'admin-only', ...ADMIN })).content, 'admin-only 的回覆');

    // 停用整個功能(主控台的模組開關):指令還註冊著,但回覆「沒有啟用」
    await app.services.store.update('guilds/800', 'settings', draft => ({ ...draft, modules: { ...draft.modules, 'custom-commands': false } }));
    assert.equal((await send({ name: 'everyone-cmd', ...MEMBER })).content, '「自訂指令」目前沒有啟用。');
});

test('停用、收回、刪除:指令從伺服器移除;重新發布會回來', async () => {
    const { app, send, spec, env, publish, registered } = await start();
    const record = await publish(custom('temp'));
    assert.ok(registered().guilds['800'].some(command => command.name === 'temp'));

    await spec.records.transition(env, record.id, '已停用');
    await sleep(40);
    assert.equal(registered().guilds['800'], undefined, '沒有啟用中的指令:這個伺服器的專屬註冊整個撤掉');
    assert.equal((await send({ name: 'temp', ...MEMBER })).content, '這個指令目前無法使用。');

    await spec.records.transition(env, record.id, ON);
    await sleep(40);
    assert.deepEqual(registered().guilds['800'].map(command => command.name), ['temp']);
    await spec.records.transition(env, record.id, '草稿');
    await spec.records.transition(env, record.id, ON);
    // 刪除啟用中的指令
    await spec.records.remove(env, record.id);
    await sleep(40);
    assert.equal(registered().guilds['800'], undefined);
    assert.deepEqual(app.services.events.all('800').filter(event => event.kind !== 'settings.updated').map(event => [event.kind, event.title]),
        [['record.removed', '指令:/temp'], ['record.status', '指令:/temp → 啟用中'], ['record.status', '指令:/temp → 草稿'], ['record.status', '指令:/temp → 啟用中'],
            ['record.status', '指令:/temp → 已停用'], ['record.status', '指令:/temp → 啟用中'], ['record.created', '指令:/temp']], '新 → 舊');
});

test('每個伺服器最多 100 個啟用中的指令;重新開機後,啟用中的指令重新註冊', async () => {
    const { app, platform, spec, env, registered } = await start();
    for (let index = 1; index <= 100; index++) {
        const { record } = await spec.records.save(env, custom(`cmd-${index}`));
        await spec.records.transition(env, record.id, ON);
    }
    await sleep(40);
    assert.equal(registered().guilds['800'].length, 100);
    const extra = await spec.records.save(env, custom('one-too-many'));
    await assert.rejects(spec.records.transition(env, extra.record.id, ON), { code: 'VALIDATION', message: '每個伺服器最多 100 個啟用中的指令(平台的限制)' });

    // 關機 → 以同一份資料重新開機:指令從記錄重新註冊,不必再動手
    const dataDir = app.dataDir;
    await app.stop('test');
    assert.equal(platform.client.closed, true, '關機時接入層跟著關閉');
    const again = await start(dataDir);
    assert.deepEqual(again.registered().guilds['800'].length, 100);
    assert.equal((await again.send({ name: 'cmd-7', ...MEMBER })).content, 'cmd-7 的回覆');
});
