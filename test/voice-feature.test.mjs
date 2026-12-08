// voice-feature.test.mjs — 臨時語音房:進觸發頻道開房(voice.open 的回報 → 記房間文件、把人移進去)、
// 空房回收(voice.close)、房主交棒、僅受邀的房間請回未受邀的人、/voice 的房主管理
// (invite/limit/name/kick,含自動完成與不是房主的拒絕)、驗證與統計。
// 語音頻道 id(假平台開出來的 7500…)與觸發頻道都要登記頻道 → 伺服器,動作才推得出伺服器

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakeInteraction, fakeMember, fakePlatform, fakeVoiceState } from './_fakes.mjs';

after(cleanupApps);

const ON = '啟用中';
const TRIGGER = '501', TRIGGER2 = '601';
// 假平台開出來的語音房 id(依開的先後)
const R1 = '7500000000000001', R2 = '7500000000000002', R3 = '7500000000000003';
const CHANNEL_GUILDS = { [TRIGGER]: '800', [TRIGGER2]: '800', [R1]: '800', [R2]: '800', [R3]: '800', c1: '800' };

async function start() {
    const platform = fakePlatform({ channelGuilds: CHANNEL_GUILDS });
    const app = await bootApp(platform, {}, { realFeatures: ['voice'] });
    const spec = app.services.console.get('voice');
    const env = { guildId: '800', actorId: 'console' };
    const member = id => fakeMember({ id, systemChannelId: 'sys', channels: { [TRIGGER]: '進來開房', [TRIGGER2]: '貴賓通道' } });
    const voiceEvent = async (from, to, id) => {
        await app.discord.onActivity('voiceStateUpdate', fakeVoiceState({ channelId: from, member: member(id) }), fakeVoiceState({ channelId: to, member: member(id) }));
        await settle(app.kernel);
    };
    const save = async record => (await spec.records.save(env, record)).record;
    const enable = async record => (await spec.records.transition(env, record.id, ON)).record;
    const command = async (sub, userId, args = {}, focused = null) => {
        await app.discord.onInteraction(fakeInteraction({ name: 'voice', subcommand: sub, args, focused, userId, channelId: 'c1' }));
        await settle(app.kernel);
        return platform.interactions.slice().filter(call => call.method !== 'deferInteraction').at(-1);
    };
    const roomDoc = roomId => app.services.store.read(`guilds/800/voice/rooms`, roomId);
    return { app, platform, spec, env, voiceEvent, save, enable, command, roomDoc };
}

test('記錄驗證:觸發頻道一條規則、名稱與人數上限有範圍、進房方式二選一', async () => {
    const { spec, save, env } = await start();
    await save({ name: '房間 {編號}', trigger: TRIGGER, category: '104', limit: 5, mode: 'open' });
    await assert.rejects(save({ name: 'x', trigger: TRIGGER, mode: 'open' }), /已經有規則了/);
    await assert.rejects(save({ name: '', trigger: '601', mode: 'open' }), /房名範本必須是 1–100 字/);
    await assert.rejects(save({ name: 'x', trigger: 'abc', mode: 'open' }), /觸發頻道必須是/);
    await assert.rejects(save({ name: 'x', trigger: '602', limit: 100, mode: 'open' }), /人數上限必須是 0–99/);
    await assert.rejects(save({ name: 'x', trigger: '602', mode: '隨便' }), /進房方式必須是/);
    await assert.rejects(save({ name: 'x', trigger: '602', category: 'abc', mode: 'open' }), /分類必須是頻道 id/);
    assert.deepEqual(await spec.stats(env), [{ label: '啟用中的規則', value: 0 }, { label: '現在的房間', value: 0 }, { label: '房內的人', value: 0 }, { label: '僅受邀的規則', value: 0 }]);
});

test('進觸發頻道:開房(名字換 {編號}、分類與人數上限)→ 回報之後記房間文件並把人移進去;第二個人另有新房', async () => {
    const { app, platform, spec, save, enable, voiceEvent, roomDoc, env } = await start();
    const rule = await enable(await save({ name: '房間 {編號}', trigger: TRIGGER, category: '104', limit: 5, mode: 'open' }));
    await voiceEvent(null, TRIGGER, '7601');
    assert.deepEqual(platform.voiceChannels.map(room => [room.name, room.parent, room.userLimit]), [['房間 1', '104', 5]]);
    assert.deepEqual(platform.moves.map(move => [move.userId, move.channelId]), [['7601', R1]], '開房之後把人移進去');
    const doc = roomDoc(R1);
    assert.deepEqual({ ...doc, createdAt: 1, version: 1, updatedAt: 1 }, { roomId: R1, ruleId: rule.id, name: '房間 1', ownerId: '7601', invited: [], createdAt: 1, version: 1, updatedAt: 1 });
    assert.deepEqual(app.services.events.query('800', { module: 'voice' }).events.map(event => event.kind), ['voice.opened', 'record.status', 'record.created']);
    assert.equal(await Promise.resolve(spec.stats(env)).then(stats => stats[2].value), 0, '人還沒「到達」房間(移動中的不算)');

    // 到達房間(語音狀態更新:從觸發頻道換到房間)
    await voiceEvent(TRIGGER, R1, '7601');
    assert.equal(await Promise.resolve(spec.stats(env)).then(stats => stats[2].value), 1, '房內的人記起來了');

    // 第二個人進同一個觸發頻道:另一間新房
    await voiceEvent(null, TRIGGER, '7602');
    await voiceEvent(TRIGGER, R2, '7602');
    assert.deepEqual(platform.voiceChannels.map(room => room.name), ['房間 1', '房間 2'], '{編號} 依開房的先後');
    assert.deepEqual(platform.moves.at(-1), { guildId: '800', userId: '7602', channelId: R2 });
    assert.equal(roomDoc(R2).ownerId, '7602');
    void env;
});

test('離開:房主離開交棒給房內最早的人(公告與事件);最後一人離開就回收房間', async () => {
    const { app, platform, save, enable, voiceEvent, roomDoc } = await start();
    await enable(await save({ name: '房間 {編號}', trigger: TRIGGER, mode: 'open' }));
    await voiceEvent(null, TRIGGER, '7601');
    await voiceEvent(TRIGGER, R1, '7601');            // 7601 到達自己的房間
    await voiceEvent(null, TRIGGER, '7602');          // 第二間房(房主 7602)
    await voiceEvent(TRIGGER, R2, '7602');
    await voiceEvent(R2, R1, '7602');                 // 7602 搬去 7601 的房間:R2 空了,當場回收
    assert.deepEqual(platform.voiceChannels.map(room => room.id), [R1], '空了的房間立刻回收');
    assert.equal(roomDoc(R2), null, '房間文件也清掉');

    // 房主 7601 離開:交棒給房內的 7602,公告發在房間頻道
    await voiceEvent(R1, null, '7601');
    assert.equal(roomDoc(R1).ownerId, '7602', '房主交給房內最早的人');
    const handed = platform.published.find(call => call.channelId === R1);
    assert.match(handed.payload.content, /<@7602> 是新的房主了/);
    assert.ok(app.services.events.query('800', { module: 'voice' }).events.some(event => event.kind === 'voice.handover'));

    // 最後一人離開:回收
    await voiceEvent(R1, null, '7602');
    assert.equal(platform.voiceChannels.length, 0, '空房間從平台刪除');
    assert.equal(roomDoc(R1), null, '房間文件也清掉');
    assert.ok(app.services.events.query('800', { module: 'voice' }).events.some(event => event.kind === 'voice.closed'));
});

test('僅受邀:沒被邀請的人進房被請回觸發頻道;邀請之後可以進', async () => {
    const { platform, save, enable, voiceEvent, roomDoc, app } = await start();
    await enable(await save({ name: '貴賓房', trigger: TRIGGER2, mode: 'invite' }));
    await voiceEvent(null, TRIGGER2, '7601');
    await voiceEvent(TRIGGER2, R1, '7601');           // 房主到達

    // 沒被邀請的人直接進房:請回觸發頻道
    await voiceEvent(null, R1, '7602');
    assert.deepEqual(platform.moves.at(-1), { guildId: '800', userId: '7602', channelId: TRIGGER2 }, '請回觸發頻道');
    assert.ok(app.services.events.query('800', { module: 'voice' }).events.some(event => event.kind === 'voice.denied'));

    // 邀請之後再進:可以留下
    const invite = await app.discord.onInteraction(fakeInteraction({ name: 'voice', subcommand: 'invite', args: { member: '7602' }, userId: '7601', channelId: 'c1' }));
    await settle(app.kernel);
    assert.ok(invite, '邀請指令已處理');
    assert.equal(roomDoc(R1).invited.includes('7602'), true, '邀請名單記在房間文件上');
    const before = platform.moves.length;
    await voiceEvent(null, R1, '7602');
    assert.equal(platform.moves.length, before, '被邀請的人這次沒有被請回');
});

test('/voice 管理:邀請、人數上限、改名、請人出去;不是房主被拒;自動完成只列自己的房間', async () => {
    const { app, platform, spec, save, enable, voiceEvent, roomDoc, command, env } = await start();
    await enable(await save({ name: '房間 {編號}', trigger: TRIGGER, mode: 'open' }));
    await voiceEvent(null, TRIGGER, '7601');
    await voiceEvent(TRIGGER, R1, '7601');
    await voiceEvent(null, TRIGGER, '7602');
    await voiceEvent(TRIGGER, R2, '7602');
    await voiceEvent(R2, R1, '7602');                 // 7602 進到 7601 的房間

    // 自動完成:7601 看到自己的房間(房內 1 人)
    await app.discord.onInteraction(fakeInteraction({ kind: 'autocomplete', name: 'voice', subcommand: 'limit', args: { room: '' }, focused: 'room', userId: '7601', channelId: 'c1' }));
    await settle(app.kernel);
    const choices = platform.interactions.at(-1).choices;
    assert.deepEqual(choices.map(choice => choice.value), [R1], '只列自己是房主的房間');

    // 不是房主:沒有自己的房間就直說;指定別人的房間也拒絕
    const noRoom = await command('limit', '7602', { number: 3 });
    assert.equal(noRoom.content, '你目前沒有管理中的房間。');
    const denied = await command('limit', '7602', { number: 3, room: R1 });
    assert.match(denied.content, /這個房間不是你的/);
    // 房主:人數上限、改名
    const limited = await command('limit', '7601', { number: 3 });
    assert.equal(limited.content, '「房間 1」的人數上限改為 3 人。');
    assert.deepEqual(platform.voiceChannels.find(room => room.id === R1).userLimit, 3);
    const renamed = await command('name', '7601', { value: '深夜房' });
    assert.equal(renamed.content, '「房間 1」已改名為「深夜房」。');
    assert.equal(platform.voiceChannels.find(room => room.id === R1).name, '深夜房');
    assert.equal(roomDoc(R1).name, '房間 1', '文件上的名字保留原名');

    // 邀請與請人出去
    const invited = await command('invite', '7601', { member: '7699' });
    assert.equal(invited.content, '已邀請 <@7699> 進入「房間 1」。');
    assert.equal(roomDoc(R1).invited.includes('7699'), true);
    const again = await command('invite', '7601', { member: '7699' });
    assert.equal(again.content, '<@7699> 已經在邀請名單裡了。');
    const kicked = await command('kick', '7601', { member: '7602' });
    assert.equal(kicked.content, '已請 <@7602> 離開「房間 1」。');
    assert.deepEqual(platform.moves.at(-1), { guildId: '800', userId: '7602', channelId: TRIGGER }, '被請出去的人回到觸發頻道');
    assert.equal((await command('kick', '7602', { member: '7601' })).content, '你目前沒有管理中的房間。', '被請出去的人沒有自己的房間:直說');
    assert.equal(await Promise.resolve(spec.stats(env)).then(stats => stats[1].value), 1, '7602 搬走之後 R2 已回收:只剩一間');
});
