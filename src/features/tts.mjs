// tts.mjs — 語音代念:語音房裡「聽聲音只打字」的人,bot 替他們把綁定文字頻道的訊息念進語音房
// (「xxx說oooo」;名稱取自成員在 Discord 的顯示名,接入層的 meta.authorTag)。每個人可用 /tts off 自己關閉。
// 文字經雲端 TTS 引擎(OpenAI 相容;自架服務 = 改 TTS_API_BASE)合成 mp3,ffmpeg 轉檔後由接入層的
// 語音連線依序播放。機器人的進出跟著綁定語音房的人數走:有人進房就連線、全空就退出;
// 房裡沒人時進來的訊息不念(沒有可以念進去的房間)。
// 指令互動與被審核刪除的訊息不會到端點(閘門認領/不歸檔),天然不念。

import { defineFeature, PLATFORM } from '../shared/feature.mjs';
import { createSpeech, sanitizeForSpeech } from '../shared/speech.mjs';
import { fail } from '../shared/errors.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const LIMITS = Object.freeze({ maxCharsMin: 10, maxCharsMax: 300, volumeMin: 0.1, volumeMax: 1, cooldownMin: 1, cooldownMax: 60, say: 200, perGuildMutes: 500 });
const SNOWFLAKE = /^[0-9]{1,20}$/;

// ── 記憶體狀態(即時的東西不落盤)────────────────────────────
const occupancy = new Map();     // guildId → Set(成員 id):綁定語音房裡現在有哪些人
const connected = new Map();     // guildId → 語音頻道 id:機器人目前的語音連線(voice.connect 回報後記下)
const cooldown = new Map();      // "<guild>:<member>" → 上次代念的時間
let spokenSinceBoot = 0;         // 代念句數(統計用;重啟歸零)
let speech = null;               // defineFeature 之後建立的引擎

const mutedCollection = guildId => `guilds/${guildId}/tts-muted`;
const isMuted = (f, guildId, memberId) => f.store.has(mutedCollection(guildId), String(memberId));

// 機器人進/出綁定的語音房(connected 的真相在接入層的回報;這裡只發動作與記事件)
function connectVoice(f, guildId, settings) {
    if (connected.has(guildId)) return;
    f.act({ platform: PLATFORM, channelId: String(settings.voiceChannel) }, {
        activity: 'voice.connect', target: String(settings.voiceChannel),
        onDone: async result => {
            connected.set(guildId, String(result?.channelId ?? settings.voiceChannel));
            await f.event(guildId, { kind: 'tts.joined', title: '機器人進入語音房(代念)', targetId: String(settings.voiceChannel) });
        }
    });
}

function leaveVoice(f, guildId, settings) {
    if (!connected.has(guildId)) return;
    connected.delete(guildId);
    f.act({ platform: PLATFORM, channelId: String(settings.voiceChannel) }, { activity: 'voice.leave', target: String(settings.voiceChannel) });
    f.event(guildId, { kind: 'tts.left', title: '機器人離開語音房(房裡沒有人)', targetId: String(settings.voiceChannel) });
}

// 一段文字 → 合成 → 排進播音佇列。回傳有沒有真的排出去
async function speak(f, guildId, settings, { text, authorTag = null }) {
    const script = (settings.announceName && authorTag != null ? `${authorTag}說` : '') + text;
    const hash = crypto.createHash('sha1').update(`${guildId}|${script}`).digest('hex');
    const file = path.join(os.tmpdir(), 'bot-tts', `${hash}.mp3`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await speech.synthesize({ text: script, file });
    f.act({ platform: PLATFORM, channelId: String(settings.textChannel) }, { activity: 'voice.play', meta: { file, volume: settings.volume } });
    spokenSinceBoot += 1;
    return script;
}

export default defineFeature({
    id: 'tts',
    title: '語音代念',
    group: '活動與互動',
    description: '語音房裡沒有麥克風的人,用文字頻道說話、bot 代為念出聲(「xxx說…」);機器人跟著房裡的人數自動進出。',

    defaults: { textChannel: null, voiceChannel: null, announceName: true, maxChars: 120, volume: 0.7, cooldownSeconds: 5 },
    validateSettings(next) {
        const snowflakeOrNull = (value, label) => {
            if (value == null || String(value).trim() === '') return null;
            const text = String(value).trim();
            if (!SNOWFLAKE.test(text)) throw fail('VALIDATION', `${label}必須是頻道 id`);
            return text;
        };
        const number = (value, fallback, min, max, label) => {
            if (value == null || value === '') return fallback;
            const n = Number(value);
            if (!Number.isFinite(n) || n < min || n > max) throw fail('VALIDATION', `${label}必須是 ${min}–${max}`);
            return n;
        };
        return {
            textChannel: snowflakeOrNull(next.textChannel, '代念頻道'),
            voiceChannel: snowflakeOrNull(next.voiceChannel, '語音房'),
            announceName: next.announceName !== false,
            maxChars: number(next.maxChars, 120, LIMITS.maxCharsMin, LIMITS.maxCharsMax, '單句字數上限'),
            volume: number(next.volume, 0.7, LIMITS.volumeMin, LIMITS.volumeMax, '音量'),
            cooldownSeconds: number(next.cooldownSeconds, 5, LIMITS.cooldownMin, LIMITS.cooldownMax, '同一人的冷卻秒數')
        };
    },
    settingsFields: [
        { key: 'textChannel', label: '代念頻道', type: 'channel', hint: '這個文字頻道的訊息會被念進語音房;留空 = 不代念' },
        { key: 'voiceChannel', label: '語音房', type: 'voice', hint: '機器人在這裡發聲;有人進房才連線、全空就退出' },
        { key: 'announceName', label: '唸出說話的人', type: 'toggle', hint: '「xxx說…」;關閉就直接念內容' },
        { key: 'maxChars', label: '單句字數上限', type: 'number', min: LIMITS.maxCharsMin, max: LIMITS.maxCharsMax },
        { key: 'volume', label: '音量(0.1–1)', type: 'number', min: LIMITS.volumeMin, max: LIMITS.volumeMax, step: 0.1 },
        { key: 'cooldownSeconds', label: '同一人的冷卻秒數', type: 'number', min: LIMITS.cooldownMin, max: LIMITS.cooldownMax }
    ],

    strings: {
        'zh-TW': {
            muted_on: '好的,之後不會代念你的訊息(/tts on 重開)。',
            muted_off: '已重新開啟:你的訊息會被代念(/tts off 關閉)。',
            joined: '機器人已進入語音房。',
            left: '機器人已離開語音房。',
            need_voice_channel: '還沒設定語音房(主控台的設定頁籤)。',
            not_connected: '機器人不在語音房(房裡沒有人):/tts join 手動進入。',
            said: '已代念:{內容}',
            too_long: '要念的內容上限 {上限} 字。'
        },
        en: {
            muted_on: 'Got it — your messages will not be spoken (/tts on to re-enable).',
            muted_off: 'Re-enabled: your messages will be spoken (/tts off to disable).',
            joined: 'The bot has joined the voice channel.',
            left: 'The bot has left the voice channel.',
            need_voice_channel: 'The voice channel is not set (console settings tab).',
            not_connected: 'The bot is not in a voice channel (room is empty): /tts join to connect.',
            said: 'Spoken: {內容}',
            too_long: 'Text to speak is limited to {上限} characters.'
        },
        ja: {
            muted_on: '了解しました。あなたのメッセージは読み上げません(/tts on で再開)。',
            muted_off: '読み上げを再開しました(/tts off で停止)。',
            joined: 'ボットがボイスチャンネルに入りました。',
            left: 'ボットがボイスチャンネルから退出しました。',
            need_voice_channel: 'ボイスチャンネルが未設定です(コンソールの設定タブ)。',
            not_connected: 'ボットはボイスチャンネルにいません(部屋が空です):/tts join で接続。',
            said: '読み上げました:{內容}',
            too_long: '読み上げは {上限} 字までです。'
        }
    },

    commands: [{
        name: 'tts',
        description: '語音代念',
        subs: {
            off: {
                description: '不要代念我的訊息',
                run: async (message, ix, f) => {
                    const guildId = f.guildOf(message);
                    await f.store.update(mutedCollection(guildId), String(message.author.id), () => ({ by: String(message.author.id), at: Date.now() }));
                    return f.t(message)('muted_on');
                }
            },
            on: {
                description: '重新代念我的訊息',
                run: async (message, ix, f) => {
                    const guildId = f.guildOf(message);
                    await f.store.remove(mutedCollection(guildId), String(message.author.id));
                    return f.t(message)('muted_off');
                }
            },
            join: {
                description: '讓機器人進入語音房(管理員)',
                admin: true,
                run: (message, ix, f) => {
                    const guildId = f.guildOf(message);
                    const settings = f.settings(guildId);
                    if (settings.voiceChannel == null) return f.t(message)('need_voice_channel');
                    connectVoice(f, guildId, settings);
                    return f.t(message)('joined');
                }
            },
            leave: {
                description: '讓機器人離開語音房(管理員)',
                admin: true,
                run: (message, ix, f) => {
                    const guildId = f.guildOf(message);
                    const settings = f.settings(guildId);
                    if (settings.voiceChannel == null) return f.t(message)('need_voice_channel');
                    leaveVoice(f, guildId, settings);
                    return f.t(message)('left');
                }
            },
            say: {
                description: '直接代念一段文字(管理員;機器人要在語音房)',
                admin: true,
                options: [{ name: 'text', description: '要念的內容', required: true, maxLength: LIMITS.say }],
                run: async (message, ix, f) => {
                    const guildId = f.guildOf(message);
                    const settings = f.settings(guildId);
                    if (settings.voiceChannel == null) return f.t(message)('need_voice_channel');
                    if (!connected.has(guildId)) return f.t(message)('not_connected');
                    const text = sanitizeForSpeech(String(ix.args.text ?? ''), { maxChars: settings.maxChars });
                    if (text == null) throw fail('VALIDATION', '內容清不掉可念的字(全被濾掉了)');
                    const script = await speak(f, guildId, settings, { text, authorTag: null });
                    return f.t(message)('said', { 內容: script });
                }
            }
        }
    }],

    actions: {
        test: {
            label: '測試發音', confirm: '會真的把測試句子發進設定的語音房(機器人需要已在房裡,房裡沒人時會自動進入)。',
            fields: [{ key: 'text', label: '測試句子', type: 'text', required: true, max: 100 }],
            run: async (env, values, f) => {
                const settings = f.settings(env.guildId);
                if (settings.voiceChannel == null || settings.textChannel == null) throw fail('VALIDATION', '先設定代念頻道與語音房');
                if (!connected.has(env.guildId)) connectVoice(f, env.guildId, settings);
                const text = sanitizeForSpeech(String(values.text ?? ''), { maxChars: settings.maxChars });
                if (text == null) throw fail('VALIDATION', '內容清不掉可念的字');
                const script = await speak(f, env.guildId, settings, { text, authorTag: null });
                return { message: `已排入播放:${script}` };
            }
        }
    },

    stats: (f, { guildId }) => {
        const settings = f.settings(guildId);
        const engineKey = f.ctx.config?.TTS_API_KEY ?? process.env.TTS_API_KEY;
        return [
            { label: '代念句數(本次啟動)', value: spokenSinceBoot },
            { label: '靜音人數', value: f.store.ids(mutedCollection(guildId)).length },
            { label: '機器人語音', value: connected.has(guildId) ? `在 <#${connected.get(guildId)}>` : '不在語音' },
            { label: 'TTS 引擎', value: `${speech.engine}(金鑰:${engineKey != null && String(engineKey).length > 0 ? '已設' : '未設'})` }
        ];
    },

    setup(f) {
        const config = f.ctx.config ?? process.env;
        speech = createSpeech({
            engine: config.TTS_ENGINE ?? 'api',
            apiBase: config.TTS_API_BASE,
            apiKey: config.TTS_API_KEY,
            model: config.TTS_MODEL,
            voice: config.TTS_VOICE,
            cacheDir: path.join(os.tmpdir(), 'bot-tts-cache')
        });
        // 綁定語音房的人類進出 → 機器人自動進出(機器人自己的語音活動進不了管線:內核先丟棄機器人內容)
        f.endpoint({
            deliver: (channelId, topicId, entries) => Promise.all(entries.map(async entry => {
                const guildId = entry.meta?.guildId == null ? null : String(entry.meta.guildId);
                if (guildId == null || !f.isEnabled(guildId)) return;
                const settings = f.settings(guildId);
                const voiceChannel = settings.voiceChannel;
                if (entry.activity === 'voice.join' || entry.activity === 'voice.leave') {
                    if (voiceChannel == null || String(entry.origin?.channelId) !== String(voiceChannel)) return;
                    const memberId = String(entry.target ?? entry.authorId ?? '');
                    if (entry.activity === 'voice.join') {
                        const room = occupancy.get(guildId) ?? new Set();
                        room.add(memberId);
                        occupancy.set(guildId, room);
                        connectVoice(f, guildId, settings);
                    } else {
                        const room = occupancy.get(guildId);
                        room?.delete(memberId);
                        if (room != null && room.size === 0) occupancy.delete(guildId);
                        if ((occupancy.get(guildId)?.size ?? 0) === 0) leaveVoice(f, guildId, settings);
                    }
                    return;
                }
                // 一般訊息:綁定頻道、人類、沒有靜音、過冷卻 → 清稿 → 合成 → 排隊播放
                if (entry.activity != null || entry.meta?.interaction != null) return;
                if (settings.textChannel == null || settings.voiceChannel == null) return;
                if (String(entry.origin?.channelId) !== String(settings.textChannel)) return;
                if (!connected.has(guildId)) return;      // 房裡沒人(機器人不在):略過
                const authorId = String(entry.authorId ?? '');
                if (!SNOWFLAKE.test(authorId) || isMuted(f, guildId, authorId)) return;
                const now = Date.now();
                const key = `${guildId}:${authorId}`;
                const last = cooldown.get(key) ?? 0;
                if (now - last < settings.cooldownSeconds * 1000) return;
                const content = sanitizeForSpeech(entry.content, { maxChars: settings.maxChars });
                if (content == null) return;
                cooldown.set(key, now);
                try {
                    const script = await speak(f, guildId, settings, { text: content, authorTag: entry.meta?.authorTag ?? null });
                    await f.event(guildId, { kind: 'tts.spoke', title: `代念:${script}`, actorId: authorId, targetId: entry.id });
                } catch (error) { f.ctx.log(`[tts] 代念失敗:${error?.stack ?? error}`, 'error'); }
            }))
        });
    }
});
