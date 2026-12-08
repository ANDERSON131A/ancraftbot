// _fakes.mjs — Discord 的假平台與假訊息(離線測試共用:接入層測試、契約測試、host 測試、主控台測試)
// 假 client 實作接入層用到的能力,完全不連網;離線測試把它整個換進接入層,
// discord.js 的薄封裝一行都不必執行。
// 假的平台訊息形狀對照平台函式庫的 Message,不含任何送出能力 ——
// 回覆一律經平台端點(client.sendMessage)送出,內核與接入層都不碰訊息本身
// 對平台的每一個寫入都記在各自的陣列裡(sent、deleted、published、interactions …),測試據此斷言

export const BOT = '900';   // 假的機器人使用者 id(snowflake 形態的字串)
export const GUILD_ID = '800';

// echo 插件:把人類訊息原樣回一則(模擬最簡單的對話端點)
export const ECHO_PLUGIN_SOURCE = `
    export default {
        id: 'echo', ancp: '1.0',
        async setup(ctx) {
            ctx.registerEndpoint({ id: 'main', kind: 'echo', deliver: (channelId, topicId, entries) => {
                const human = entries.filter(e => e.authorEndpoint === undefined);
                if (human.length === 0) return;
                const last = human[human.length - 1];
                ctx.appendTopicEntry(channelId, topicId, { authorId: 'echo', content: '回:' + last.content, replyToId: last.id, origin: last.origin });
            } });
        }
    };
`;

// 假的伺服器描述(client.describeGuild 的回傳形狀:頻道、身分組與機器人自己的權限)
export function fakeGuild({ id = GUILD_ID, name = '測試伺服器', ownerId = '1', memberCount = 42, channels, roles, permissions } = {}) {
    return {
        id, name, memberCount, ownerId,
        channels: channels ?? [
            { id: '101', name: 'general', type: 'text' },
            { id: '102', name: '公告', type: 'text' },
            { id: '103', name: '一起玩', type: 'voice' },
            { id: '104', name: '分類', type: 'category' }
        ],
        roles: roles ?? [
            { id: '201', name: '@everyone', color: 0, managed: false, position: 0, everyone: true },
            { id: '202', name: '管理員', color: 0xe74c3c, managed: false, position: 5 },
            { id: '203', name: '版主', color: 0x3498db, managed: true, position: 3 }
        ],
        permissions: permissions ?? [
            'ADMINISTRATOR', 'MANAGE_MESSAGES', 'MANAGE_ROLES', 'MODERATE_MEMBERS',
            'MOVE_MEMBERS', 'CREATE_PRIVATE_THREADS', 'MANAGE_THREADS', 'CONNECT'
        ]
    };
}

// 假平台。選項:
//   messages     fetchRecent 回傳的頻道歷史
//   newestPin    最新釘選的訊息 id(Error = 模擬查詢失敗)
//   guilds       bot 加入的伺服器(listGuilds / describeGuild)
//   channelGuilds 頻道 → 伺服器 id(guildIdOf);沒有登記的頻道回 null
//   failAt       { 能力名稱: 平台錯誤碼 } —— 指定的能力會以該錯誤碼失敗(模擬平台拒絕)
export function fakePlatform({ messages = [], newestPin = null, guilds = [fakeGuild()], channelGuilds = {}, failAt = {} } = {}) {
    const sent = [];           // sendMessage
    const deleted = [];        // bulkDelete
    const removed = [];        // deleteMessage
    const published = [];      // publish
    const edited = [];         // editMessage
    const interactions = [];   // 對互動的每一個呼叫:{ method, id, … }
    const roleChanges = [];    // setRoles
    const timeouts = [];       // timeoutMember
    const threads = [];        // createThread / editThread
    const voiceChannels = [];  // createVoice / editVoice / deleteVoice(語音房)
    const moves = [];          // moveMember(成員被移動到哪個語音頻道)
    const voiceConnections = [];   // connectVoice(機器人進了哪個語音頻道)
    const voicePlays = [];         // playVoice(排隊播音的音檔)
    const voiceLeaves = [];        // leaveVoice(機器人離開的語音頻道)
    const registered = [];     // registerCommands 收到的每一份快照
    const invites = [];        // inviteUrl 收到的權限清單
    const calls = [];          // 對平台的查詢:[方法, 頻道 id]
    let seq = 0;
    const maybeFail = async name => {
        const code = failAt[name];
        if (code != null) throw Object.assign(new Error('缺少權限'), { code });
    };
    const ix = (method, id, rest) => { interactions.push({ method, id, ...rest }); return true; };
    const client = {
        botId: null, listening: false, closed: false,
        async login() { client.botId = BOT; return BOT; },
        listen() { client.listening = true; },
        async sendMessage(channelId, content, { referenceId = null } = {}) {
            sent.push({ channelId, content, referenceId });
            return true;
        },
        async bulkDelete(channelId, count) { deleted.push({ channelId, count }); return true; },
        async deleteMessage(channelId, messageId) { removed.push({ channelId, messageId }); return true; },
        // 發文的回報 id:像真品一樣是雪花(動作表的驗證會擋非雪花,假 id 要過得了)
        async publish(channelId, payload) { published.push({ channelId, payload }); return { id: String(8000000000000000n + BigInt(++seq)) }; },
        async editMessage(channelId, messageId, payload) { edited.push({ channelId, messageId, payload }); return true; },
        async fetchRecent(channelId, limit) { return messages.slice(0, limit); },
        // 最新釘選的訊息 id;newestPin 是 Error 時模擬查詢失敗
        async fetchNewestPin(channelId) {
            calls.push(['fetchNewestPin', channelId]);
            if (newestPin instanceof Error) throw newestPin;
            return newestPin;
        },
        guildIdOf(channelId) { return channelGuilds[channelId] ?? null; },
        async setRoles(guildId, userId, { add, remove, reason }) {
            roleChanges.push({ guildId, userId, add, remove, reason });
            await maybeFail('setRoles');
            return true;
        },
        async timeoutMember(guildId, userId, { minutes, reason }) { timeouts.push({ guildId, userId, minutes, reason }); return true; },
        // 開私人討論串(回傳 { id });failAt.createThread = 模擬平台拒絕(例如缺少權限)
        async createThread(parent, { name, invite = [], text = null }) {
            await maybeFail('createThread');
            const thread = { id: String(7000000000000000n + BigInt(threads.length + 1)), parent, name, invite, text, locked: false };
            threads.push(thread);
            return { id: thread.id };
        },
        async editThread(threadId, { locked = null, name = null }) {
            await maybeFail('editThread');
            const thread = threads.find(item => item.id === String(threadId));
            if (!thread) throw Object.assign(new Error('討論串不存在'), { code: 10003 });
            if (locked != null) thread.locked = locked;
            if (name != null) thread.name = name;
            return true;
        },
        // ── 語音房:開房(id 是雪花形狀)、移動成員、改名與人數上限、關房(從清單移除)──
        async createVoice(guildId, { name, parent = null, userLimit = 0 }) {
            await maybeFail('createVoice');
            const room = { id: String(7500000000000000n + BigInt(voiceChannels.length + 1)), guildId, name, parent, userLimit };
            voiceChannels.push(room);
            return { id: room.id };
        },
        async moveMember(guildId, userId, channelId) {
            await maybeFail('moveMember');
            // 目的地可以是任何語音頻道(觸發頻道、別人的房間):假平台不追蹤伺服器既有的頻道
            moves.push({ guildId, userId, channelId });
            return true;
        },
        async editVoice(channelId, { name = null, userLimit = null }) {
            await maybeFail('editVoice');
            const room = voiceChannels.find(item => item.id === String(channelId));
            if (!room) throw Object.assign(new Error('語音頻道不存在'), { code: 10003 });
            if (name != null) room.name = name;
            if (userLimit != null) room.userLimit = Number(userLimit);
            return true;
        },
        async deleteVoice(channelId) {
            await maybeFail('deleteVoice');
            const at = voiceChannels.findIndex(item => item.id === String(channelId));
            if (at === -1) throw Object.assign(new Error('語音頻道不存在'), { code: 10003 });
            voiceChannels.splice(at, 1);
            return true;
        },
        // ── 語音連線與播音(語音代念):記錄每個呼叫;failAt 可注入失敗 ──
        async connectVoice(guildId, channelId) {
            await maybeFail('connectVoice');
            voiceConnections.push({ guildId, channelId: String(channelId) });
            return { channelId: String(channelId) };
        },
        async playVoice(guildId, filePath, { volume = null } = {}) {
            await maybeFail('playVoice');
            const connected = voiceConnections.at(-1)?.guildId === String(guildId);
            if (!connected) throw new Error('機器人還沒連上這個伺服器的語音');
            voicePlays.push({ guildId, file: String(filePath), volume });
            return { queued: voicePlays.length };
        },
        async leaveVoice(guildId) {
            await maybeFail('leaveVoice');
            voiceLeaves.push({ guildId });
            return true;
        },
        // 記下每個呼叫的參數;components 只有在真的給了時才記
        replyInteraction: (shape, { content, ephemeral, components }) => ix('reply', shape.id, { content, ephemeral, ...(components ? { components } : {}) }),
        deferInteraction: (shape, { ephemeral }) => ix('defer', shape.id, { ephemeral }),
        editOriginal: (shape, { content, components }) => ix('edit', shape.id, { content, ...(components ? { components } : {}) }),
        followUp: (shape, { content, ephemeral, components }) => ix('followUp', shape.id, { content, ephemeral, ...(components ? { components } : {}) }),
        respondChoices: (shape, choices) => ix('choices', shape.id, { choices }),
        showModal: (shape, spec) => ix('modal', shape.id, { spec }),
        deferUpdate: shape => ix('deferUpdate', shape.id),
        async registerCommands(snapshot, { testGuildId = null } = {}) {
            registered.push({ snapshot, testGuildId });
            return { global: snapshot.global.length, guilds: Object.values(snapshot.guilds ?? {}).map(list => list.length) };
        },
        listGuilds() { return guilds.map(({ id, name, memberCount }) => ({ id, name, memberCount })); },
        async describeGuild(guildId) { return guilds.find(guild => guild.id === String(guildId)) ?? null; },
        async inviteUrl(permissions) { invites.push(permissions); return `https://discord.com/oauth2/authorize?client_id=${BOT}&scope=bot+applications.commands`; },
        async close() { client.closed = true; }
    };
    return {
        client, sent, deleted, removed, published, edited, interactions, roleChanges, timeouts, threads, registered, invites,
        voiceChannels, moves, voiceConnections, voicePlays, voiceLeaves, messages, calls, guilds, clientOptions: null,
        message: props => fakeMessage(props)
    };
}

let seq = 1000n;
// 身分組以名稱指定(roles),需要 id 時以 roleIds 對應(沒有對應到的以「role-名稱」為 id)
export function fakeMessage({
    content, authorId = 'alice', username = authorId, isBot = false, channelId = 'c1', channelName = 'general',
    permissions = [], roles = [], roleIds = [], referenceId = null, guildId = GUILD_ID, guildName = '測試伺服器', ownerId = '1'
}) {
    const id = String(++seq);
    const roleList = roles.map((name, index) => ({ id: roleIds[index] ?? `role-${name}`, name }));
    return {
        id,
        author: { id: authorId, username, bot: isBot },
        member: { permissions: { toArray: () => permissions }, roles: { cache: { map: fn => roleList.map(fn) } } },
        channel: { id: channelId, name: channelName },
        guild: guildId == null ? undefined : { id: guildId, name: guildName, ownerId },
        content,
        createdTimestamp: Date.now(),
        reference: referenceId ? { channelId, messageId: referenceId, type: 0 } : null
    };
}

// 假的頻道物件(釘選事件帶的頻道)
export function fakeChannel({ id = 'c1', name = 'general' } = {}) {
    return { id, name };
}

// 假的成員(形狀對照平台函式庫的 GuildMember)。所屬伺服器只描述系統頻道與指定的頻道名稱:
// systemChannelId 為 null = 伺服器沒有系統頻道;systemChannelName 為 null = 頻道名稱不在快取裡;
// channels = { 頻道 id: 名稱 }(語音頻道的名稱查詢)
export function fakeMember({
    id = 'u1', username = id, isBot = false, guildId = GUILD_ID, systemChannelId = 'sys', systemChannelName = 'system',
    roles = [], pending = false, permissions = [], channels = {}
}) {
    const named = { ...(systemChannelId != null && systemChannelName !== null ? { [systemChannelId]: systemChannelName } : {}), ...channels };
    const guild = {
        id: guildId, name: '測試伺服器', systemChannelId,
        channels: { cache: { get: channelId => (channelId in named ? { id: channelId, name: named[channelId] } : undefined) } }
    };
    return {
        id,
        pending,
        user: { id, username, bot: isBot },
        guild,
        permissions: { toArray: () => permissions },
        roles: { cache: { map: () => roles } }
    };
}

// 假的語音狀態(voiceStateUpdate 事件帶的 oldState / newState):人在哪個頻道、是誰
export function fakeVoiceState({ channelId = null, member = fakeMember() } = {}) {
    return { channelId, member, guild: member.guild };
}

// 假的互動形狀(client 薄封裝轉給接入層的純資料;契約見 interactions.mjs 檔頭)。
// subcommand = 子指令名稱(展開成 SUBCOMMAND 選項);options = 其餘選項;args = { 名稱: 值 } 的字串選項
let ixCseq = 5000n;
export function fakeInteraction({
    kind = 'command', id, name = 'ping', subcommand = null, options = [], args = {},
    guildId = GUILD_ID, guildName = '測試伺服器', channelId = 'c1', channelName = 'general',
    userId = 'u1', username = userId, permissions = [], roles = [], pending = false,
    customId = null, values = [], messageId = null, fields = [], focused = null, createdAt = Date.now(), ownerId = '1'
}) {
    const flat = [
        ...Object.entries(args).map(([key, value]) => ({ name: key, type: 3, value, focused: key === focused })),
        ...options
    ];
    return {
        kind, id: id ?? String(++ixCseq), raw: null, createdAt,
        guildId, guildName, ownerId, channelId, channelName, userId, username, isBot: false,
        roleNames: [], roles, pending, permissions, name,
        options: subcommand ? [{ name: subcommand, type: 1, options: flat }] : flat,
        customId, values, messageId, fields
    };
}

// 執行 run 期間攔截 console.log(以及 console.error,若指定),回傳蒐集到的每一行
export async function captureLogs(run, { errors = false } = {}) {
    const lines = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...parts) => { lines.push(parts.join(' ')); };
    if (errors) console.error = (...parts) => { lines.push(parts.join(' ')); };
    try {
        await run();
    } finally {
        console.log = originalLog;
        console.error = originalError;
    }
    return lines;
}

// 執行 run 期間攔截 console.warn,回傳蒐集到的每一行(略過不可逆的動作必須留下紀錄,測試據此驗證)
export async function captureWarnings(run) {
    const warnings = [];
    const original = console.warn;
    console.warn = (...parts) => { warnings.push(parts.join(' ')); };
    try {
        await run();
    } finally {
        console.warn = original;
    }
    return warnings;
}
