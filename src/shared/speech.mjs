// speech.mjs — 語音代念的 TTS 引擎與文字清理(純模組,不 import 內核或平台)。
// 引擎:api = OpenAI 相容的 /audio/speech(官方 OpenAI、或任何自架的相容服務 —— 換 TTS_API_BASE 就換供應商);
// fake = 測試用:立即寫出 stub 檔,零網路零 API。網路請求走 globalThis.fetch,測試可以整個換掉。
// 產品快取在 <cacheDir>/<sha1(text|model|voice)>.mp3:同一句話重複請求不重打 API。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// 文字 → 乾淨的口語稿:網址換成「連結」、code 區塊與 mention 拿掉、壓掉空白、依碼點截斷。
// 全空回 null(呼叫端據此略過)
export function sanitizeForSpeech(text, { maxChars = 120 } = {}) {
    const cleaned = String(text ?? '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`[^`\n]*`/g, ' ')
        .replace(/https?:\/\/\S+/gi, '連結')
        .replace(/www\.\S+/gi, '連結')
        .replace(/<[@#]?[:\w].*?>/g, ' ')                       // mention、頻道連結、自訂表情
        .replace(/<a?:\w+:\d+>/g, ' ')                          // 舊式自訂表情
        .replace(/[\u{1F1E6}-\u{1F1FF}\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, ' ')   // emoji
        .replace(/\s+/g, ' ')
        .trim();
    if (cleaned.length === 0) return null;
    return [...cleaned].slice(0, Math.max(1, Number(maxChars) || 120)).join('');
}

const DEFAULTS = Object.freeze({
    engine: 'api',
    apiBase: 'https://api.openai.com/v1',
    apiKey: null,
    model: 'tts-1',
    voice: 'nova',
    cacheDir: null           // 給了才快取;沒給就每次直接寫目標檔
});

const cacheKey = (text, config) => crypto.createHash('sha1').update(`${text}|${config.model}|${config.voice}`).digest('hex');

// 引擎本體:把文字合成到 file。回傳 { file, cached }(cached = 這次用了快取)
async function synthesizeApi({ text, file, config }) {
    const response = await fetch(`${String(config.apiBase).replace(/\/$/, '')}/audio/speech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}) },
        body: JSON.stringify({ model: config.model, input: text, voice: config.voice, response_format: 'mp3' }),
        signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`TTS API 回應 ${response.status}${detail ? `:${clip(detail, 200)}` : ''}`);
    }
    const audio = Buffer.from(await response.arrayBuffer());
    if (audio.length === 0) throw new Error('TTS API 回了空的音訊');
    fs.writeFileSync(file, audio);
    return { file, cached: false };
}

async function synthesizeFake({ text, file }) {
    // stub:固定的小標頭 + 文字長度,足以讓測試斷言「檔案存在且由這句話產生」
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xFF, 0xFB]), Buffer.from(String(text), 'utf8')]));
    return { file, cached: false };
}

const clip = (text, max) => [...String(text ?? '')].slice(0, max).join('');

/**
 * 建立 TTS 引擎。
 * @param {object} [config] TTS_ENGINE('api'|'fake')、TTS_API_BASE、TTS_API_KEY、TTS_MODEL、TTS_VOICE、cacheDir
 * @returns {{ synthesize: (opts: { text: string, file: string }) => Promise<{ file: string, cached: boolean }>,
 *             engine: string, ready: boolean }} ready = 引擎是否已具備必要設定(api 需要金鑰)
 */
export function createSpeech(config = {}) {
    const full = { ...DEFAULTS, ...config };
    const engine = full.engine === 'fake' ? 'fake' : 'api';
    const ready = engine === 'fake' || (full.apiKey != null && String(full.apiKey).length > 0);

    return {
        engine,
        ready,
        async synthesize({ text, file }) {
            if (!ready) throw new Error('TTS 引擎還沒設定金鑰(TTS_API_KEY)');
            const cachedFile = full.cacheDir == null ? null : path.join(full.cacheDir, `${cacheKey(text, full)}.mp3`);
            if (cachedFile != null && fs.existsSync(cachedFile)) {
                fs.copyFileSync(cachedFile, file);
                return { file, cached: true };
            }
            const result = engine === 'fake'
                ? await synthesizeFake({ text, file })
                : await synthesizeApi({ text, file, config: full });
            if (cachedFile != null && !result.cached) {
                try { fs.mkdirSync(full.cacheDir, { recursive: true }); fs.copyFileSync(file, cachedFile); }
                catch { /* 快取寫不下就下次再合成 */ }
            }
            return result;
        }
    };
}
