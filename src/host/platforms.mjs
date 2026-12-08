// platforms.mjs — 平台登記表:平台名稱 → 接入層類別(動態載入)
// 每個平台一個資料夾,各自 import 自己的平台函式庫:沒點名的平台,其依賴一行都不載入。
// 新增平台 = 在 src/platforms/<名稱>/ 寫一個接入層(慣例見 boot.mjs 檔頭與 README),
// 在這張表登記一行,並帶著自己的假平台跑過接入層契約測試(test/_contract.mjs)。
//
// mock-cli 是內核隨附的終端機模擬接入層,直接重用:不需要金鑰,
// 開發插件與驗證組裝時用它(BOT_PLATFORMS=mock-cli)

export const PLATFORMS = Object.freeze({
    'discord': () => import('../platforms/discord/DiscordCatch.mjs').then(m => m.default),
    'mock-cli': () => import('../core/index.mjs').then(m => m.MockCliCatch)
});

export const DEFAULT_PLATFORMS = Object.freeze(['discord']);

// 'discord, mock-cli' → ['discord', 'mock-cli'](去重);空字串 = 預設平台。
// 這裡只管切分;名稱是否已登記由 loadPlatform 判定
export function parsePlatformList(raw) {
    const names = [...new Set(String(raw ?? '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];
    return names.length > 0 ? names : [...DEFAULT_PLATFORMS];
}

export async function loadPlatform(name) {
    const loader = PLATFORMS[name];
    if (!loader) {
        throw Object.assign(
            new Error(`未登記的平台「${name}」(可用:${Object.keys(PLATFORMS).join(', ')})`),
            { code: 'UNKNOWN_PLATFORM' }
        );
    }
    return loader();
}
