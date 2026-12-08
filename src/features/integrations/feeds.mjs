// feeds.mjs — 通知整合的純函式:解析三種來源的回應、挑出沒看過的項目、渲染通知範本。
// 本檔不做任何 IO(fetch 由插件負責),測試直接驅動。

// XML 的少數實體;CDATA 也認得
const decode = text => String(text ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&#39;', "'");
const tag = (chunk, name) => {
    const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(chunk);
    return match ? decode(match[1]).trim() : null;
};

// YouTube 的 RSS(uploads playlist):<entry> 裡有 yt:videoId、title、link、published
export function parseYouTubeRss(xml) {
    const out = [];
    for (const match of String(xml ?? '').matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
        const chunk = match[1];
        const id = tag(chunk, 'yt:videoId');
        if (id == null) continue;
        const title = tag(chunk, 'title') ?? '(無標題)';
        const link = /<link[^>]*href="([^"]+)"/.exec(chunk)?.[1] ?? `https://www.youtube.com/watch?v=${id}`;
        const at = tag(chunk, 'published');
        out.push({ id: String(id), title, link, at: at == null ? null : Date.parse(at) || null });
    }
    return out;
}

// GitHub 的 releases API(JSON 陣列):id、tag_name、name、html_url、published_at
export function parseGitHubReleases(json) {
    const releases = Array.isArray(json) ? json : (json?.releases ?? []);
    return releases.map(release => ({
        id: String(release?.id ?? release?.tag_name ?? ''),
        title: String(release?.name || release?.tag_name || '(無標題)'),
        link: String(release?.html_url ?? ''),
        at: release?.published_at == null ? null : Date.parse(release.published_at) || null
    })).filter(item => item.id.length > 0);
}

// Twitch 的 Helix streams(JSON):data [{ id, title, user_login, started_at }]
export function parseTwitchStreams(json) {
    const streams = Array.isArray(json?.data) ? json.data : [];
    return streams.map(stream => ({
        id: String(stream?.id ?? ''),
        title: String(stream?.title || '(無標題)'),
        link: stream?.user_login ? `https://www.twitch.tv/${stream.user_login}` : '',
        at: stream?.started_at == null ? null : Date.parse(stream.started_at) || null
    })).filter(item => item.id.length > 0);
}

// 挑出沒看過的項目:來源最新的在前;遇到上次記下的 id 就停。最多回 5 筆(第一次不洗版)
export function pickNew(items, lastId, { cap = 5 } = {}) {
    const out = [];
    for (const item of items ?? []) {
        if (lastId != null && String(item.id) === String(lastId)) break;
        out.push(item);
    }
    return out.slice(0, cap);
}

// 通知範本:{來源} {標題} {連結}
export function renderTemplate(template, { 來源: source = '', 標題: title = '', 連結: link = '' } = {}) {
    return String(template ?? '')
        .replaceAll('{來源}', source)
        .replaceAll('{標題}', title)
        .replaceAll('{連結}', link)
        .trim();
}
