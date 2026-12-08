// permissions.mjs — 權限名稱的兩種寫法(純函式,不碰平台函式庫)
// 平台的名稱是 camelCase(ManageGuild),內核與插件認得的是 UPPER_SNAKE(MANAGE_GUILD):
// StandardMessage.author.permissions 帶的是後者,插件的指令宣告寫的也是後者。
// 反向的轉換(UPPER_SNAKE → 平台的權限位元)在 builders.mjs

// 'Administrator' → 'ADMINISTRATOR'、'ManageMessages' → 'MANAGE_MESSAGES'
export function toKernelPermission(flag) {
    return String(flag).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}
