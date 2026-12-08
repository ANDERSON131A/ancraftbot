// requirements.mjs — 各模組需要機器人具備的權限(內核寫法的權限名稱)
// 邀請連結據此算出要申請的權限,主控台的權限體檢據此列出缺什麼。
// 這裡只列「少了他功能就會失敗」的權限:發訊息、看頻道這類基本權限歸在 BASE
// (功能落地時隨功能更新; Discord 的權限名稱對照見 platforms/discord/builders.mjs)

export const BASE_PERMISSIONS = Object.freeze(['VIEW_CHANNEL', 'SEND_MESSAGES', 'READ_MESSAGE_HISTORY', 'EMBED_LINKS']);

export const MODULE_PERMISSIONS = Object.freeze({
    welcome: Object.freeze(['MANAGE_ROLES']),
    moderation: Object.freeze(['MANAGE_MESSAGES', 'MODERATE_MEMBERS']),
    roles: Object.freeze(['MANAGE_ROLES']),
    levels: Object.freeze(['MANAGE_ROLES']),
    tickets: Object.freeze(['CREATE_PRIVATE_THREADS', 'MANAGE_THREADS', 'SEND_MESSAGES_IN_THREADS']),
    voice: Object.freeze(['MANAGE_CHANNELS', 'MOVE_MEMBERS', 'CONNECT'])
});

// 需要在開發者入口開啟的特權 intent(開不了就不該啟用的模組)
export const MODULE_INTENTS = Object.freeze({
    moderation: Object.freeze(['Message Content Intent']),
    levels: Object.freeze(['Message Content Intent']),
    welcome: Object.freeze(['Server Members Intent'])
});

// 一組已啟用的模組 → 需要的權限(基本權限在前,其後依模組順序,已去重)
export function requiredPermissions(moduleIds) {
    const names = [...BASE_PERMISSIONS];
    for (const moduleId of moduleIds ?? []) {
        for (const permission of MODULE_PERMISSIONS[moduleId] ?? []) if (!names.includes(permission)) names.push(permission);
    }
    return names;
}

// 一組已啟用的模組 → 需要的特權 intent(已去重)
export function requiredIntents(moduleIds) {
    const names = [];
    for (const moduleId of moduleIds ?? []) {
        for (const intent of MODULE_INTENTS[moduleId] ?? []) if (!names.includes(intent)) names.push(intent);
    }
    return names;
}
