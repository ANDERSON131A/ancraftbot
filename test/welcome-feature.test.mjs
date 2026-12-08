// welcome-feature.test.mjs — 新手引導:成員加入(給入群身分組、發歡迎訊息)、通過會員審核後發引導流程、
// 引導流程的記錄(對象、頻道、內容、身分組)、模組停用就不做事、主控台的統計與預覽

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakeMember, fakePlatform, GUILD_ID } from './_fakes.mjs';
import { updateServerSettings } from '../src/shared/server-settings.mjs';

after(cleanupApps);

const DRAFT = '草稿', ON = '啟用中', OFF = '已停用';
// 成員活動落在伺服器的系統頻道(fakeMember 的 systemChannelId 預設 'sys');roles.set 要查頻道屬於哪個伺服器
const CHANNEL_GUILDS = { sys: GUILD_ID, 102: GUILD_ID, 105: GUILD_ID };

async function start() {
    const platform = fakePlatform({ channelGuilds: CHANNEL_GUILDS });
    const app = await bootApp(platform, {}, { realFeatures: ['welcome'] });
    const spec = app.services.console.get('welcome');
    const env = { guildId: '800', actorId: 'console' };
    const settings = values => spec.settings.set(env, values);
    // 成員加入 / 通過審核,等管線靜止後回傳平台收到的寫入
    const join = async id => {
        await app.discord.onMember('join', fakeMember({ id }));
        await settle(app.kernel);
    };
    const verify = async id => {
        await app.discord.onMemberUpdate(fakeMember({ id, pending: true }), fakeMember({ id, pending: false }));
        await settle(app.kernel);
    };
    const save = async record => { const { record: doc } = await spec.records.save(env, record); return doc; };
    const publish = async (id, to) => { const { record: doc } = await spec.records.transition(env, id, to); return doc; };
    const all = async () => (await spec.records.list(env, { limit: 100 })).records;
    const posts = () => platform.published.map(call => [call.channelId, call.payload.content]);
    return { app, platform, spec, env, settings, join, verify, save, publish, all, posts };
}

test('插件載入:一個訂閱活動的端點、沒有指令與閘門;記錄與設定的形狀;統計的初始值', async () => {
    const { app, platform, spec } = await start();
    const plugin = app.kernel.plugins.list().find(item => item.id === 'welcome');
    assert.deepEqual([plugin.gates.length, plugin.endpoints.length], [0, 1], '新手引導沒有指令:只有端點');
    assert.equal(platform.registered.at(-1).snapshot.global.length, 0, '沒有宣告任何指令');
    assert.deepEqual([spec.records.name, spec.records.statuses, spec.records.transitions.map(step => step.label)],
        ['引導流程', [DRAFT, ON, OFF], ['發布', '停用', '重新發布']]);
    assert.deepEqual([spec.records.fields.map(field => field.key), spec.settings.fields.map(field => field.key)],
        [['name', 'audience', 'channel', 'text', 'roles'], ['channel', 'text', 'autoRole']]);
    assert.deepEqual(await spec.stats({ guildId: '800' }), [
        { label: '啟用中的流程', value: 0 }, { label: '對象(新成員 / 審核後)', value: '0 / 0' },
        { label: '歡迎訊息', value: '未設定' }, { label: '入群身分組', value: '未設定' }
    ]);
});

test('成員加入:給入群身分組、在設定的頻道發歡迎訊息(範本換掉 {成員} 與 {伺服器});同一成員短時間重送只給一次身分組', async () => {
    const { platform, settings, join } = await start();
    await join('3001');
    assert.deepEqual([platform.published.length, platform.roleChanges.length], [0, 0], '什麼都沒設定:不做事');
    await settings({ channel: '102', text: '歡迎 {成員} 加入 {伺服器}!', autoRole: '203' });
    await join('3001');
    assert.deepEqual(platform.published.map(call => [call.channelId, call.payload.content, call.payload.mentions]),
        [['102', '歡迎 <@3001> 加入 測試伺服器!', ['users']]]);
    assert.deepEqual(platform.roleChanges, [{ guildId: '800', userId: '3001', add: ['203'], remove: [], reason: 'welcome:入群身分組' }]);
    // 平台偶發的同一事件重送:身分組有去重(冪等鍵),訊息照發(重送一則歡迎無妨)
    await join('3001');
    assert.equal(platform.roleChanges.length, 1, '身分組只給一次');
    assert.equal(platform.published.length, 2);
});

test('引導流程:草稿不發;啟用後依對象在加入或通過審核時發出(自己的頻道與身分組;沒指定就跟著歡迎訊息的頻道)', async () => {
    const { platform, settings, save, publish, join, verify, all } = await start();
    await settings({ channel: '102', text: '', autoRole: null });
    const newbie = await save({ name: '新手指南', audience: 'join', channel: '105', text: '{成員} 請先看 {伺服器} 的公告', roles: ['202'] });
    const verified = await save({ name: '通過後', audience: 'verify', channel: null, text: '{成員} 審核通過了', roles: [] });
    await assert.rejects(publish(newbie.id, OFF), /無法從「草稿」變更為「已停用」/, '草稿只能發布');
    assert.equal((await all())[0].status, DRAFT);
    await publish(verified.id, ON);
    await join('3001');
    assert.equal(platform.published.length, 0, '兩個流程都還沒啟用(新手指南是草稿;通過後的對象不是 join)');
    await publish(newbie.id, ON);
    await join('3001');
    assert.deepEqual(platform.published.map(call => [call.channelId, call.payload.content]),
        [['105', '<@3001> 請先看 測試伺服器 的公告']], '引導流程發到自己的頻道');
    assert.deepEqual(platform.roleChanges, [{ guildId: '800', userId: '3001', add: ['202'], remove: [], reason: 'welcome:新手指南' }]);
    await verify('3001');
    assert.deepEqual(platform.published.at(-1), { channelId: '102', payload: { content: '<@3001> 審核通過了', embed: null, components: [], mentions: ['users'] } }, '沒有指定頻道:跟著歡迎訊息的頻道');
    assert.equal(platform.roleChanges.length, 1, '通過後的流程沒有身分組');
    await publish(newbie.id, OFF);
    await join('3002');
    assert.equal(platform.published.length, 2, '停用之後不再發');
});

test('模組被關掉之後完全不做事;驗證:重名、長度、每個伺服器的流程數上限', async () => {
    const { app, platform, settings, save, join, all } = await start();
    await settings({ text: '嗨 {成員}' });
    for (let index = 1; index <= 20; index++) await save({ name: `流程${index}`, audience: 'join', text: 'x' });
    await assert.rejects(save({ name: '流程21', audience: 'join', text: 'x' }), /每個伺服器最多 20 個引導流程/);
    await assert.rejects(save({ name: '流程1', audience: 'join', text: 'x' }), /已經有「流程1」/);
    await assert.rejects(save({ name: 'x'.repeat(33), audience: 'join', text: 'x' }), /名稱必須是 1–32 字/);
    await assert.rejects(save({ name: 'ok', audience: 'later', text: 'x' }), /對象必須是/);
    await assert.rejects(save({ name: 'ok2', audience: 'join', text: '   ' }), /引導訊息不能空白/);
    await assert.rejects(save({ name: 'ok3', audience: 'join', text: 'x'.repeat(1501) }), /引導訊息最多 1500 字/);
    await assert.rejects(settings({ text: 'x'.repeat(1501) }), /歡迎訊息最多 1500 字/);
    await assert.rejects(settings({ autoRole: 'abc' }), /入群身分組不合法/);
    await updateServerSettings(app.services.store, '800', draft => ({ ...draft, modules: { welcome: false } }));
    await join('3003');
    assert.deepEqual([platform.published.length, platform.roleChanges.length], [0, 0], '模組停用:連歡迎訊息也不發');
});

test('主控台:統計反映設定與啟用中的流程;預覽動作把範本渲染出來', async () => {
    const { spec, settings, save, publish, join, platform, env } = await start();
    assert.equal((await spec.actions.preview.run(env, {})).message, '還沒設定歡迎訊息。');
    await settings({ text: '{成員} 你好,歡迎來到 {伺服器}' });
    const flow = await save({ name: '規則', audience: 'join', text: '看規則', roles: ['202'] });
    await publish(flow.id, ON);
    assert.deepEqual(await spec.stats(env), [
        { label: '啟用中的流程', value: 1 }, { label: '對象(新成員 / 審核後)', value: '1 / 0' },
        { label: '歡迎訊息', value: '已設定' }, { label: '入群身分組', value: '未設定' }
    ]);
    assert.equal((await spec.actions.preview.run(env, {})).message, '(@你) 你好,歡迎來到 這個伺服器');
    await join('3004');
    assert.equal(platform.published.length, 2, '歡迎訊息(系統頻道)+ 引導流程(系統頻道)');
});
