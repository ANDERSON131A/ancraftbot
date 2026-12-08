// integrations.mjs — 通知整合:定時輪詢 YouTube(RSS)、GitHub(releases API)、Twitch(Helix,需憑證),
// 有新動態就依範本通知到指定頻道({來源} {標題} {連結});連續失敗 3 次自動停用並記事件、通報管理頻道。
// 輪詢的計時器在啟動時重排;上次看到的项目 id 記在記錄上(重啟不重複通知)。
// 網路請求一律走 globalThis.fetch:測試與離線環境可以整個換掉(零網路守衛也擋得住真請求)。

import { defineFeature, PLATFORM } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';
import { parseGitHubReleases, parseTwitchStreams, parseYouTubeRss, pickNew, renderTemplate } from './integrations/feeds.mjs';

const STATUS = { draft: '草稿', on: '啟用中', off: '已停用' };
const LIMITS = Object.freeze({ name: 32, target: 100, template: 500, perGuild: 20, failuresMax: 3, cap: 5 });
const SNOWFLAKE = /^[0-9]{1,20}$/;
const KINDS = Object.freeze([
    Object.freeze({ value: 'youtube', label: 'YouTube 頻道', hint: '目標:頻道網址或 UC 開頭的頻道 id(輪詢 uploads 的 RSS)' }),
    Object.freeze({ value: 'github', label: 'GitHub 版本發布', hint: '目標:owner/repo(輪詢 releases API,未登入每小時 60 次)' }),
    Object.freeze({ value: 'twitch', label: 'Twitch 開台', hint: '目標:頻道網址或帳號名(需要 TWITCH_CLIENT_ID 與 TWITCH_CLIENT_SECRET)' })
]);
const INTERVALS = Object.freeze({ youtube: 10 * 60 * 1000, github: 30 * 60 * 1000, twitch: 5 * 60 * 1000 });
const DEFAULT_TEMPLATE = '{來源} 有新動態:{標題}\n{連結}';

let helper = null;      // 記錄掛鉤沒有 f

// 輪詢間隔:各來源有自己的節奏;INTEGRATIONS_POLL_SECONDS(整數秒)可以整體覆蓋(進階/測試用)
const intervalOf = (f, kind) => {
    const override = Number(f.ctx.config?.INTEGRATIONS_POLL_SECONDS ?? process.env.INTEGRATIONS_POLL_SECONDS);
    if (Number.isFinite(override) && override > 0) return override * 1000;
    return INTERVALS[kind] ?? 10 * 60 * 1000;
};

// 抓取一個來源的最新項目(依種類解析)。Twitch 需要憑證:先取 app token
async function fetchItems(f, record) {
    const kind = record.kind;
    if (kind === 'youtube') {
        const target = String(record.target);
        const id = /^UC[\w-]{10,}$/.test(target) ? target : /channel\/(UC[\w-]{10,})/.exec(target)?.[1];
        if (id == null) throw fail('UNAVAILABLE', 'YouTube 的目標要是頻道網址或 UC 開頭的頻道 id');
        const response = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw fail('UNAVAILABLE', `YouTube 回應 ${response.status}`);
        return parseYouTubeRss(await response.text());
    }
    if (kind === 'github') {
        const repo = /([\w.-]+\/[\w.-]+)/.exec(String(record.target))?.[1];
        if (repo == null) throw fail('UNAVAILABLE', 'GitHub 的目標要是 owner/repo');
        const token = helper.ctx.config?.GITHUB_TOKEN ?? process.env.GITHUB_TOKEN;
        const response = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=10`, {
            headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ancraft-bot', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            signal: AbortSignal.timeout(15000)
        });
        if (!response.ok) throw fail('UNAVAILABLE', `GitHub 回應 ${response.status}`);
        return parseGitHubReleases(await response.json());
    }
    // twitch
    const clientId = helper.ctx.config?.TWITCH_CLIENT_ID ?? process.env.TWITCH_CLIENT_ID;
    const clientSecret = helper.ctx.config?.TWITCH_CLIENT_SECRET ?? process.env.TWITCH_CLIENT_SECRET;
    if (clientId == null || clientSecret == null) throw fail('UNAVAILABLE', 'Twitch 需要 TWITCH_CLIENT_ID 與 TWITCH_CLIENT_SECRET(.env)');
    const login = /([\w]{3,25})\/?$/i.exec(String(record.target).replace(/\/$/, ''))?.[1] ?? String(record.target);
    const tokenResponse = await fetch('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&grant_type=client_credentials`,
        signal: AbortSignal.timeout(15000)
    });
    if (!tokenResponse.ok) throw fail('UNAVAILABLE', `Twitch 的憑證取不到(回應 ${tokenResponse.status})`);
    const { access_token: accessToken } = await tokenResponse.json();
    const response = await fetch(`https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(login)}&first=5`, {
        headers: { 'Client-ID': clientId, Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw fail('UNAVAILABLE', `Twitch 回應 ${response.status}`);
    return parseTwitchStreams(await response.json());
}

// 一次輪詢:抓取 → 沒看過的逐一通知 → 記下最新的;失敗累計,3 次自動停用
async function poll(f, guildId, record, { baseline = false } = {}) {
    const current = f.records.get(guildId, record.id);
    if (!current || current.status !== STATUS.on) return;
    const t = f.t(guildId);
    try {
        const items = await fetchItems(f, current);
        const fresh = baseline ? [] : pickNew(items, current.lastId);
        const newest = items[0]?.id ?? current.lastId;
        for (const item of fresh.reverse()) {      // 舊 → 新
            f.act({ platform: PLATFORM, channelId: String(current.channel) }, {
                activity: 'publish', content: renderTemplate(current.template, { 來源: t(`source_${current.kind}`), 標題: item.title, 連結: item.link })
            });
        }
        await f.records.save(guildId, { id: current.id, lastId: newest ?? null, failures: 0 });
        if (fresh.length > 0) await f.event(guildId, { kind: 'integration.notify', title: `通知了 ${fresh.length} 筆新動態:${current.name}`, targetId: current.id });
    } catch (error) {
        const failures = (current.failures ?? 0) + 1;
        if (failures >= LIMITS.failuresMax) {
            f.cancel(`poll:${current.id}`);
            await f.records.transition(guildId, current.id, STATUS.off, { by: null }).catch(() => {});
            await f.event(guildId, { kind: 'integration.paused', title: `來源已自動停用(連續 ${failures} 次失敗):${current.name}`, targetId: current.id, detail: error?.message ?? String(error) });
            f.notify(guildId, t('paused', { 來源: current.name, 原因: clip(error?.message ?? String(error), 200) }));
            return;
        }
        await f.records.save(guildId, { id: current.id, failures });
        await f.event(guildId, { kind: 'integration.error', title: `輪詢失敗(${failures}/${LIMITS.failuresMax}):${current.name}`, targetId: current.id, detail: error?.message ?? String(error) });
    }
}
const clip = (text, max) => [...String(text ?? '')].slice(0, max).join('');

const armPolling = (f, guildId, record) => {
    f.cancel(`poll:${record.id}`);
    f.every(intervalOf(f, record.kind), `poll:${record.id}`, () => poll(f, guildId, record).catch(error => f.ctx.log(`[integrations] 輪詢失敗(${record.name}):${error?.stack ?? error}`, 'error')));
};

export default defineFeature({
    id: 'integrations',
    title: '通知整合',
    group: '資訊與整合',
    description: '盯著 YouTube、GitHub、Twitch 的動態,有新東西就依範本通知到頻道;連續失敗會自動停用並通報。',

    records: {
        name: '通知來源',
        description: '一個來源 = 盯什麼、通知到哪個頻道、訊息長什麼樣。啟用之後先記下當下最新的項目(不會把歷史全部通知一遍)。',
        statuses: [STATUS.draft, STATUS.on, STATUS.off],
        transitions: [
            { from: STATUS.draft, to: STATUS.on, label: '發布' },
            { from: STATUS.on, to: STATUS.off, label: '停用' },
            { from: STATUS.off, to: STATUS.on, label: '重新發布' }
        ],
        title: record => `${record.name}(${record.kind})`,
        fields: [
            { key: 'name', label: '名稱', type: 'text', required: true, max: LIMITS.name },
            { key: 'kind', label: '來源種類', type: 'select', required: true, choices: KINDS },
            { key: 'target', label: '目標', type: 'text', required: true, max: LIMITS.target, hint: 'YouTube/GitHub/Twitch 各自的格式(見種類說明)' },
            { key: 'channel', label: '通知頻道', type: 'channel', hint: '發布時必須指定' },
            { key: 'template', label: '通知範本', type: 'textarea', max: LIMITS.template, hint: `支援 {來源} {標題} {連結};預設:${DEFAULT_TEMPLATE}` }
        ],
        validate(record, { others }) {
            const name = String(record.name ?? '').trim();
            if (name.length === 0 || name.length > LIMITS.name) throw fail('VALIDATION', `名稱必須是 1–${LIMITS.name} 字`);
            if (others.some(other => other.name === name)) throw fail('VALIDATION', `已經有「${name}」這個來源了`);
            if (!KINDS.some(kind => kind.value === record.kind)) throw fail('VALIDATION', '來源種類不合法');
            const target = String(record.target ?? '').trim();
            if (target.length === 0 || target.length > LIMITS.target) throw fail('VALIDATION', `目標必須是 1–${LIMITS.target} 字`);
            if (record.kind === 'youtube' && !/^UC[\w-]{10,}$/.test(target) && !/channel\/(UC[\w-]{10,})/.test(target)) {
                throw fail('VALIDATION', 'YouTube 的目標要是頻道網址或 UC 開頭的頻道 id');
            }
            if (record.kind === 'github' && !/^[\w.-]+\/[\w.-]+$/.test(target)) throw fail('VALIDATION', 'GitHub 的目標要是 owner/repo');
            if (record.kind === 'twitch' && !/^\w{3,25}$/.test(target) && !/twitch\.tv\/(\w{3,25})\/?$/.test(target)) {
                throw fail('VALIDATION', 'Twitch 的目標要是帳號名或頻道網址');
            }
            const channel = record.channel == null || String(record.channel).length === 0 ? null : String(record.channel);
            if (channel != null && !SNOWFLAKE.test(channel)) throw fail('VALIDATION', '通知頻道必須是 id');
            const template = String(record.template ?? '').trim() || DEFAULT_TEMPLATE;
            if (template.length > LIMITS.template) throw fail('VALIDATION', `通知範本最多 ${LIMITS.template} 字`);
            if (others.length + 1 > LIMITS.perGuild) throw fail('VALIDATION', `每個伺服器最多 ${LIMITS.perGuild} 個來源`);
            return {
                name, kind: record.kind, target, channel, template,
                lastId: record.lastId == null ? null : String(record.lastId),
                failures: Number.isInteger(record.failures) && record.failures > 0 ? record.failures : 0
            };
        },
        async onTransition(record, { from, to, guildId }) {
            if (to === STATUS.on) {
                if (record.channel == null) throw fail('VALIDATION', '發布之前要先指定通知頻道');
                // 先「對錶」:記下當下最新的項目,歷史不通知;之後按節奏輪詢
                helper.at(Date.now(), `baseline:${record.id}`, () => poll(helper, guildId, record, { baseline: true }).catch(error => helper.ctx.log(`[integrations] 對錶失敗(${record.name}):${error?.stack ?? error}`, 'error')));
                armPolling(helper, guildId, record);
                return { ...record, failures: 0 };
            }
            if (from === STATUS.on) {
                helper.cancel(`poll:${record.id}`);
                helper.cancel(`baseline:${record.id}`);
            }
            return record;
        }
    },

    stats: (f, { guildId }) => {
        const list = f.records.list(guildId);
        const on = list.filter(record => record.status === STATUS.on);
        return [
            { label: '啟用中 / 全部', value: `${on.length} / ${list.length}` },
            { label: 'YouTube / GitHub / Twitch', value: `${on.filter(record => record.kind === 'youtube').length} / ${on.filter(record => record.kind === 'github').length} / ${on.filter(record => record.kind === 'twitch').length}` },
            { label: '在失敗計數中的來源', value: list.filter(record => (record.failures ?? 0) > 0).length }
        ];
    },

    strings: {
        'zh-TW': {
            source_youtube: 'YouTube',
            source_github: 'GitHub',
            source_twitch: 'Twitch',
            paused: '通知來源「{來源}」連續失敗,已自動停用。原因:{原因}。修好之後在主控台重新發布。'
        },
        en: {
            source_youtube: 'YouTube',
            source_github: 'GitHub',
            source_twitch: 'Twitch',
            paused: 'The source "{來源}" kept failing and has been disabled automatically. Reason: {原因}. Re-publish it in the console once fixed.'
        },
        ja: {
            source_youtube: 'YouTube',
            source_github: 'GitHub',
            source_twitch: 'Twitch',
            paused: 'ソース「{來源}」が連続して失敗したため、自動的に無効にしました。理由:{原因}。直したらコンソールで再発行してください。'
        }
    },

    setup(f) {
        helper = f;
        // 啟動:啟用中的來源重排輪詢(上次看到的項目在記錄上,不會重複通知)
        const guilds = [...new Set(f.store.collections()
            .map(collection => /^guilds\/([0-9]{1,20})(?:\/|$)/.exec(collection)?.[1]).filter(Boolean))];
        for (const guildId of guilds) {
            for (const record of f.records.list(guildId)) {
                if (record.status !== STATUS.on) continue;
                armPolling(f, guildId, record);
            }
        }
    }
});
