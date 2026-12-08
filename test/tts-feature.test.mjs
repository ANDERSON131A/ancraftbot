// tts-feature.test.mjs — 語音代念:綁定頻道的訊息代念進語音房(TTS_ENGINE=fake:合成只寫 stub 檔,零網路)、
// 「xxx說」的名稱、個人開關(/tts off|on)、冷卻、機器人跟著房裡人數自動進出(voice.connect/leave + 回報)、
// /tts join|leave|say(管理員)、主控台的測試發音、驗證與統計。播音動作斷言假平台收到的檔案與音量。

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakeGuild, fakeInteraction, fakeMember, fakeMessage, fakePlatform, fakeVoiceState } from './_fakes.mjs';
import { sanitizeForSpeech } from '../src/shared/speech.mjs';

after(cleanupApps);

const TRIGGER = '501';      // 綁定的語音房
const STATION = '301';      // 綁定的文字頻道
// 每個 app 的語音活動都要讓假成員認得語音頻道的名稱
const member = id => fakeMember({ id, systemChannelId: 'sys', channels: { [TRIGGER]: '廣播室' } });
const CHANNEL_GUILDS = { [TRIGGER]: '800', [STATION]: '800' };

// tts 插件的連線狀態(connected)以伺服器 id 為鍵、存在模組層:每個測試用不同的伺服器 id,互不汙染
async function start(guildId = '800', env = {}) {
    const platform = fakePlatform({ guilds: [fakeGuild({ id: guildId })], channelGuilds: { [TRIGGER]: guildId, [STATION]: guildId } });
    const app = await bootApp(platform, {}, { realFeatures: ['tts'], env: { TTS_ENGINE: 'fake', ...env } });
    const spec = app.services.console.get('tts');
    const consoleEnv = { guildId, actorId: 'console' };
    const settings = async values => {
        await spec.settings.set(consoleEnv, values);
        await settle(app.kernel);
    };
    // 每個 app 的語音活動都要讓假成員認得語音頻道的名稱;成員的所屬伺服器 = 這個測試的 guildId
    const member = id => fakeMember({ id, guildId, systemChannelId: 'sys', channels: { [TRIGGER]: '廣播室' } });
    const say = async (authorId, content, channelId = STATION, username = authorId) => {
        await app.discord.onMessageCreate(fakeMessage({ content, authorId, channelId, username, guildId }));
        await settle(app.kernel);
    };
    const voiceEvent = async (from, to, id) => {
        await app.discord.onActivity('voiceStateUpdate', fakeVoiceState({ channelId: from, member: member(id) }), fakeVoiceState({ channelId: to, member: member(id) }));
        await settle(app.kernel);
    };
    const command = async (sub, userId, args = {}, focused = null, permissions = []) => {
        await app.discord.onInteraction(fakeInteraction({ name: 'tts', subcommand: sub, args, focused, userId, channelId: STATION, guildId, permissions }));
        await settle(app.kernel);
        return platform.interactions.slice().filter(call => call.method !== 'deferInteraction').at(-1);
    };
    const playFile = index => platform.voicePlays[index]?.file;
    const stubText = index => {
        const file = playFile(index);
        return file != null && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    };
    return { app, platform, spec, env: consoleEnv, settings, say, voiceEvent, command, playFile, stubText };
}

test('純函式:sanitizeForSpeech 把訊息清成口語稿(網址、code、mention、表情、截斷)', () => {
    assert.equal(sanitizeForSpeech('看 https://example.com/a?b=1 這個', { maxChars: 120 }), '看 連結 這個');
    assert.equal(sanitizeForSpeech('一段 ```console.log(1)``` 程式碼'), '一段 程式碼');
    assert.equal(sanitizeForSpeech('<@123456789> <#999> <:stuff:123> 你好'), '你好');
    assert.equal(sanitizeForSpeech('🎉🎉  好  多   空白 🎉'), '好 多 空白');
    assert.equal(sanitizeForSpeech('x'.repeat(300), { maxChars: 120 }).length, 120, '依碼點截斷');
    assert.equal(sanitizeForSpeech('```只有 code```'), null, '清完什麼都不剩:略過');
    assert.equal(sanitizeForSpeech('http://x.dev/y'), '連結');
});

test('代念:機器人跟著房裡的人自動進出;訊息念成「小美說嗨嗨」(stub 檔案真的存在、音量帶上)', async () => {
    const { app, platform, spec, settings, say, voiceEvent, env } = await start('801');
    await settings({ textChannel: STATION, voiceChannel: TRIGGER, volume: 0.7 });
    assert.equal(await Promise.resolve(spec.stats(env)).then(stats => stats[2].value), '不在語音');

    // 有人進房 → 機器人自動 connect(回報之後記住狀態)
    await voiceEvent(null, TRIGGER, '7601');
    assert.deepEqual(platform.voiceConnections, [{ guildId: '801', channelId: TRIGGER }]);
    assert.ok(app.services.events.query('801', { module: 'tts' }).events.some(event => event.kind === 'tts.joined'));

    await say('7601', '嗨嗨', STATION, '小美');
    assert.equal(platform.voicePlays.length, 1, '訊息被代念');
    const play = platform.voicePlays[0];
    assert.deepEqual([play.guildId, play.volume], ['801', 0.7]);
    assert.ok(fs.existsSync(play.file), '假引擎寫出了 stub 音檔');
    assert.equal(fs.readFileSync(play.file, 'utf8').slice(2), '小美說嗨嗨', 'stub 檔 = 2 byte 標頭 + 文字');
    assert.ok(app.services.events.query('801', { module: 'tts' }).events.some(event => event.kind === 'tts.spoke' && event.title === '代念:小美說嗨嗨'));
    assert.equal(await Promise.resolve(spec.stats(env)).then(stats => stats[0].value), 1);

    // 房裡全空 → 機器人退出;之後的訊息不念
    await voiceEvent(TRIGGER, null, '7601');
    assert.deepEqual(platform.voiceLeaves, [{ guildId: '801' }]);
    assert.ok(app.services.events.query('801', { module: 'tts' }).events.some(event => event.kind === 'tts.left'));
    await say('7601', '房裡沒人了');
    assert.equal(platform.voicePlays.length, 1, '機器人不在語音:略過');
});

test('個人開關與冷卻:/tts off 之後不念;冷卻秒數內只念第一則;announceName 關閉不唸名稱', async () => {
    const { platform, spec, settings, say, voiceEvent, command, stubText } = await start('802');
    await settings({ textChannel: STATION, voiceChannel: TRIGGER, cooldownSeconds: 30, announceName: false });
    await voiceEvent(null, TRIGGER, '7602');
    await say('7602', '第一句', STATION, '阿美');
    assert.equal(platform.voicePlays.length, 1, '訊息被代念');
    assert.equal(stubText(0).slice(2), '第一句', 'announceName 關閉:不唸名稱(stub 前 2 byte 是標頭)');

    // 冷卻內:同一人不念、別人照念
    await say('7602', '冷卻內的第二句');
    assert.equal(platform.voicePlays.length, 1);
    await say('7603', '別人的話', STATION, '老王');
    assert.equal(platform.voicePlays.length, 2);

    // 個人關閉:不念;重新開啟:恢復
    const off = await command('off', '7602');
    assert.equal(off.content, '好的,之後不會代念你的訊息(/tts on 重開)。');
    await say('7602', '我已經關了');
    assert.equal(platform.voicePlays.length, 2);
    const on = await command('on', '7602');
    assert.equal(on.content, '已重新開啟:你的訊息會被代念(/tts off 關閉)。');
    await say('7602', '冷卻還沒過,這句不念');
    assert.equal(platform.voicePlays.length, 2);
});

test('/tts 管理:join/leave/say 只有管理員能用;say 要機器人在語音房;主控台的測試發音', async () => {
    const { app, platform, spec, settings, voiceEvent, command, env } = await start('803');
    await settings({ textChannel: STATION, voiceChannel: TRIGGER });
    const denied = await command('join', '7701');
    assert.equal(denied.content, '你沒有使用這項功能的權限。');
    const joined = await command('join', '7702', {}, null, ['ADMINISTRATOR']);
    assert.equal(joined.content, '機器人已進入語音房。');
    assert.deepEqual(platform.voiceConnections.at(-1), { guildId: '803', channelId: TRIGGER });

    const said = await command('say', '7702', { text: '管理員測試' }, null, ['ADMINISTRATOR']);
    assert.equal(said.content, '已代念:管理員測試');
    assert.equal(platform.voicePlays.length, 1);

    const left = await command('leave', '7702', {}, null, ['ADMINISTRATOR']);
    assert.equal(left.content, '機器人已離開語音房。');
    assert.deepEqual(platform.voiceLeaves, [{ guildId: '803' }]);
    assert.equal((await command('say', '7702', { text: 'x' }, null, ['ADMINISTRATOR'])).content, '機器人不在語音房(房裡沒有人):/tts join 手動進入。');

    // 主控台的測試發音:confirm 之後真的排播音
    await voiceEvent(null, TRIGGER, '7703');
    const result = await spec.actions.test.run(env, { text: '主控台的測試' });
    await settle(app.kernel);
    assert.match(result.message, /已排入播放:主控台的測試/);
    assert.equal(platform.voicePlays.length, 2);
});

test('驗證:頻道 id、數字範圍;統計;金鑰未設時 stats 只說「未設」不外流', async () => {
    const { spec, env, settings } = await start('804');
    await assert.rejects(settings({ textChannel: 'abc' }), /代念頻道必須是頻道 id/);
    await assert.rejects(settings({ textChannel: STATION, voiceChannel: TRIGGER, maxChars: 5 }), /單句字數上限必須是 10–300/);
    await assert.rejects(settings({ textChannel: STATION, voiceChannel: TRIGGER, volume: 5 }), /音量必須是 0.1–1/);
    await assert.rejects(settings({ textChannel: STATION, voiceChannel: TRIGGER, cooldownSeconds: 0 }), /冷卻秒數必須是 1–60/);
    const stats = await spec.stats(env);
    assert.deepEqual(stats[2], { label: '機器人語音', value: '不在語音' });
    assert.match(stats[3].value, /fake\(金鑰:未設\)/, '金鑰未設:只說未設');
});
