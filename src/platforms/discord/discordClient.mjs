// discordClient.mjs — discord.js 的薄封裝(本資料夾裡唯一「對平台做事」的地方)
// 對外只暴露接入層需要的能力,而且一律以純資料溝通 —— 接入層、互動邏輯與動作表因此不必認識 discord.js:
//   登入、開始監聽(訊息、活動、互動)、拉歷史、查釘選清單
//   訊息:送出、發布(文字 + 內嵌 + 元件)、編輯、刪除、批次刪除
//   互動:回覆、延期、編輯、追加、自動完成的選項、確認元件互動、跳出表單
//   成員:身分組加減、禁言
//   討論串:開私人討論串(並加入指定的身分組)、上鎖/解鎖/改名
//   語音房:開/移動/改/刪;語音連線與播音(進房、佇列播放音檔、離開)—— @discordjs/voice 只在這裡載入
//   伺服器:頻道與身分組清單(主控台用)、頻道所屬的伺服器、邀請連結
//   指令註冊
// discord.js 以動態 import 載入:未安裝時在啟動階段給出明確錯誤;
// 離線測試則整個換成假 client,這裡的程式碼一行都不必執行。
// 活動事件只註冊已啟用活動會用到的平台事件;要求的 intents = 基礎 ∪ 已啟用活動所需的
// 平台物件 → 純資料的轉換也在這裡:互動進來時就轉成形狀(見 interactions.mjs 檔頭)

import { spawn } from 'node:child_process';
import { ACTIVITY_TABLE, extraIntents } from './activities.mjs';
import { toKernelPermission } from './permissions.mjs';
import { splitContent } from './text.mjs';

export { splitContent } from './text.mjs';   // 切塊的定義在 text.mjs:互動的回覆也用得到

const LOGIN_TIMEOUT_MS = 30000;   // 登入等待上限:網路不通或閘道無回應時及早失敗

// 基礎 intents:伺服器與頻道、伺服器訊息、訊息內容(特權:需在開發者門戶開啟)、私訊、語音狀態
const BASE_INTENTS = Object.freeze(['Guilds', 'GuildMessages', 'MessageContent', 'DirectMessages', 'GuildVoiceStates']);

// 接入層要向平台要求的 intents 名稱(對應 GatewayIntentBits 的鍵):基礎 ∪ 已啟用活動所需的。
// 成員活動(join / leave / verify)需要 Server Members Intent(特權)—— 門戶沒開就要求它,整個登入會被閘道拒絕。
// 活動預設全部啟用,所以預設會要求它;門戶不能開時,以 DISCORD_ACTIVITIES 明確列出不含成員活動的清單
export function intentNamesFor(activities) {
    return [...new Set([...BASE_INTENTS, ...extraIntents(activities)])];
}

// 釘選清單(平台回傳的訊息陣列,各帶 pinned_at 釘選時間)→ 最新釘選的訊息 id;沒有可辨認的釘選回 null
export function newestPinId(pins) {
    let newest = null;
    for (const pin of Array.isArray(pins) ? pins : []) {
        const at = Date.parse(pin?.pinned_at ?? '');
        if (!pin?.id || Number.isNaN(at)) continue;
        if (newest === null || at > newest.at) newest = { id: String(pin.id), at };
    }
    return newest?.id ?? null;
}

export async function createDiscordClient({ token, onMessageCreate, activities = [], onActivity = null, onInteraction = null, ffmpegPath = null }) {
    let discord;
    try {
        discord = await import('discord.js');
    } catch (error) {
        throw new Error('載入 discord.js 失敗:請先在 repo 根目錄執行 npm install', { cause: error });
    }
    const { Client, GatewayIntentBits, Partials, Routes, MessageFlags, ChannelType, InteractionType } = discord;
    const builders = await import('./builders.mjs');
    const client = new Client({
        intents: intentNamesFor(activities).map(name => GatewayIntentBits[name]),
        partials: [Partials.User, Partials.Channel, Partials.Message, Partials.GuildMember, Partials.Reaction]
    });
    const listening = { onMessageCreate: null, onInteraction: null };
    // 已啟用活動會用到的平台事件(已去重)
    const activityEvents = [...new Set(activities.map(name => ACTIVITY_TABLE[name].event))];

    // ── 語音連線(臨時語音房的開房;語音代念的播音)──────────
    // 每個伺服器一條連線 + 一個播放器 + 播放佇列:@discordjs/voice 只在真的用到時才載入,
    // ffmpeg 的執行檔由呼叫端指定(FFMPEG_PATH → ./ffmpeg/ffmpeg.exe → PATH)
    let voiceKit = null;
    const voiceOf = new Map();          // guildId → { connection, player, queue: [resource], playing }
    const loadVoiceKit = async () => {
        if (voiceKit == null) {
            try {
                voiceKit = await import('@discordjs/voice');
            } catch (error) {
                throw new Error('載入 @discordjs/voice 失敗:請先在 repo 根目錄執行 npm install', { cause: error });
            }
        }
        return voiceKit;
    };
    const resolveVoiceState = async guildId => {
        const kit = await loadVoiceKit();
        let state = voiceOf.get(String(guildId));
        if (state == null) {
            const player = kit.createAudioPlayer();
            state = { connection: null, player, queue: [], playing: false };
            player.on('idle', () => {
                const next = state.queue.shift();
                if (next == null) { state.playing = false; return; }
                state.playing = true;
                state.player.play(next);
            });
            voiceOf.set(String(guildId), state);
        }
        return state;
    };
    const spawnFfmpeg = filePath => {
        const command = ffmpegPath || 'ffmpeg';
        return spawn(command, ['-i', filePath, '-map', '0:a:0', '-vn', '-f', 's16le', '-acodec', 'pcm_s16le', '-ar', '48000', '-ac', '2', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    };

    const ephemeralFlags = ephemeral => (ephemeral ? { flags: MessageFlags.Ephemeral } : {});

    // ── 平台物件 → 純資料 ────────────────────────────────────
    // 互動的形狀(契約見 interactions.mjs 檔頭)。實體型選項的 value 本來就是 id
    const optionShape = option => ({
        name: option.name, type: option.type, value: option.value, focused: option.focused === true,
        options: option.options?.map(optionShape)
    });
    function shapeOfInteraction(interaction) {
        const member = interaction.member;
        const user = interaction.user;
        let kind = 'other';
        if (interaction.type === InteractionType.ApplicationCommand) kind = 'command';
        else if (interaction.type === InteractionType.ApplicationCommandAutocomplete) kind = 'autocomplete';
        else if (interaction.type === InteractionType.ModalSubmit) kind = 'modal';
        else if (interaction.type === InteractionType.MessageComponent) kind = interaction.isAnySelectMenu() ? 'select' : 'button';
        return {
            kind, id: interaction.id, raw: interaction, createdAt: interaction.createdTimestamp,
            guildId: interaction.guildId ?? null, guildName: interaction.guild?.name ?? null, ownerId: interaction.guild?.ownerId ?? null,
            channelId: interaction.channelId, channelName: interaction.channel?.name ?? null,
            userId: user?.id ?? null, username: user?.username ?? null, isBot: user?.bot ?? false,
            roleNames: member?.roles?.cache?.map(role => role.name) ?? [],
            roles: member?.roles?.cache?.map(role => role.id) ?? [],
            pending: member?.pending === true,
            permissions: member?.permissions?.toArray?.() ?? [],
            name: interaction.commandName ?? null,
            options: (interaction.options?.data ?? interaction.data?.options ?? []).map(optionShape),
            customId: interaction.customId ?? null,
            values: interaction.values ?? [],
            messageId: interaction.message?.id ?? null,
            fields: interaction.fields?.fields ? [...interaction.fields.fields.values()].map(field => ({ customId: field.customId, value: field.value })) : []
        };
    }
    const channelKind = type => ({
        [ChannelType.GuildText]: 'text', [ChannelType.GuildAnnouncement]: 'text',
        [ChannelType.GuildVoice]: 'voice', [ChannelType.GuildStageVoice]: 'voice',
        [ChannelType.GuildCategory]: 'category'
    }[type] ?? 'other');

    // ── 物件取得(快取優先,其次向平台查)──────────────────────
    const guildOf = async guildId => client.guilds.cache.get(String(guildId)) ?? client.guilds.fetch(String(guildId));
    const channelOf = async channelId => client.channels.cache.get(String(channelId)) ?? client.channels.fetch(String(channelId));
    const memberOf = async (guildId, userId) => {
        const guild = await guildOf(guildId);
        return guild.members.cache.get(String(userId)) ?? guild.members.fetch(String(userId));
    };
    const messageOf = async (channelId, messageId) => {
        const channel = await channelOf(channelId);
        return channel.messages.cache.get(String(messageId)) ?? channel.messages.fetch(String(messageId));
    };
    const noChannel = () => { throw new Error('頻道不存在或機器人沒有權限'); };
    const canSend = channel => channel && typeof channel.send === 'function';

    return {
        botId: null,

        // 平台登入:login → 等到 ready → 記下機器人自己的 id(內核以它認得機器人的訊息)。
        // 門戶沒開的特權 intent 會讓閘道拒絕登入:在這裡換成說明下一步的訊息
        async login() {
            await new Promise((resolve, reject) => {
                const timer = setTimeout(() => { cleanup(); reject(new Error(`登入逾時(${LOGIN_TIMEOUT_MS}ms)`)); }, LOGIN_TIMEOUT_MS);
                const cleanup = () => {
                    clearTimeout(timer);
                    client.off('clientReady', onReady);
                    client.off('error', onError);
                };
                const onReady = () => { cleanup(); resolve(); };
                const onError = error => { cleanup(); reject(error); };
                client.once('clientReady', onReady);
                client.once('error', onError);
                client.login(token).catch(error => { cleanup(); reject(error); });
            }).catch(error => {
                if (error?.code === 'DisallowedIntents') {
                    throw new Error('登入被平台拒絕:要求的特權 intent 沒有開啟。請到 Discord Developer Portal → Bot 開啟 Message Content Intent 與 Server Members Intent,或以 DISCORD_ACTIVITIES 關閉成員活動', { cause: error });
                }
                throw error;
            });
            // ready 之後的閘道錯誤只記錄:平台函式庫的 'error' 事件沒有監聽者會讓行程直接結束
            client.on('error', error => console.error('[discord] 閘道錯誤:', error?.message ?? error));
            this.botId = client.user.id;
            return this.botId;
        },

        // 開始監聽新訊息、已啟用活動的平台事件與互動(核心組裝完成後才呼叫,避免組裝期間漏掉)
        listen() {
            if (listening.onMessageCreate) return;
            listening.onMessageCreate = message => {
                try { onMessageCreate(message); }
                catch (error) { console.error('[discord] 訊息轉換異常:', error?.message ?? error); }
            };
            client.on('messageCreate', listening.onMessageCreate);
            for (const event of activityEvents) {
                client.on(event, (...args) => {
                    try { onActivity?.(event, ...args); }
                    catch (error) { console.error(`[discord] 活動事件(${event})轉發異常:`, error?.message ?? error); }
                });
            }
            if (onInteraction) {
                listening.onInteraction = interaction => {
                    try { onInteraction(shapeOfInteraction(interaction)); }
                    catch (error) { console.error('[discord] 互動轉換異常:', error?.message ?? error); }
                };
                client.on('interactionCreate', listening.onInteraction);
            }
        },

        // ── 查詢 ──────────────────────────────────────────────
        // 該頻道最新釘選的訊息 id。平台的釘選事件不帶訊息,要另外查一次釘選清單
        async fetchNewestPin(channelId) {
            return newestPinId(await client.rest.get(Routes.channelMessagesPins(channelId)));
        },

        // 頻道近期訊息,新→舊(snowflake 隨時間遞增,以 BigInt 比大小)
        async fetchRecent(channelId, limit) {
            const channel = await channelOf(channelId);
            if (!channel?.messages?.fetch) return [];
            const messages = await channel.messages.fetch({ limit });
            return [...messages.values()].sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : BigInt(b.id) < BigInt(a.id) ? -1 : 0));
        },

        // 頻道所屬的伺服器 id(快取裡找得到才算);找不到回 null
        guildIdOf(channelId) {
            return client.channels.cache.get(String(channelId))?.guildId ?? null;
        },

        // 伺服器一覽(bot 加入的伺服器)
        listGuilds() {
            return [...client.guilds.cache.values()].map(guild => ({ id: guild.id, name: guild.name, memberCount: guild.memberCount }));
        },

        // 伺服器的描述:頻道、身分組與機器人自己的權限(主控台的表單與權限體檢用)
        async describeGuild(guildId) {
            const guild = await guildOf(guildId);
            const listed = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.GuildStageVoice, ChannelType.GuildCategory]);
            return {
                id: guild.id, name: guild.name, memberCount: guild.memberCount, ownerId: guild.ownerId,
                channels: guild.channels.cache
                    .filter(channel => listed.has(channel.type))
                    .sorted((a, b) => a.rawPosition - b.rawPosition)
                    .map(channel => ({ id: channel.id, name: channel.name, type: channelKind(channel.type) })),
                roles: guild.roles.cache
                    .sorted((a, b) => b.position - a.position)
                    .map(role => ({ id: role.id, name: role.name, color: role.color, managed: role.managed, everyone: role.id === guild.id })),
                permissions: (guild.members.me?.permissions?.toArray() ?? []).map(toKernelPermission)
            };
        },

        // 邀請連結:以內核寫法的權限名稱計算所需的權限
        async inviteUrl(permissions) {
            return client.generateInvite({ scopes: ['bot', 'applications.commands'], permissions: builders.permissionsInteger(permissions) });
        },

        // ── 訊息 ──────────────────────────────────────────────
        // 送出一則內容;referenceId 找得到就以訊息引用回覆該則(找不到就當一般訊息送出)
        async sendMessage(channelId, content, { referenceId = null } = {}) {
            const channel = await channelOf(channelId);
            if (!canSend(channel)) return false;
            const chunks = splitContent(content);
            for (let i = 0; i < chunks.length; i++) {
                const options = { content: chunks[i] };
                if (i === 0 && referenceId) options.reply = { messageReference: referenceId, failIfNotExists: false };
                await channel.send(options);
            }
            return chunks.length > 0;
        },

        // 發布一則訊息(文字 + 內嵌 + 元件);回傳 { id }
        async publish(channelId, payload) {
            const channel = await channelOf(channelId);
            if (!canSend(channel)) noChannel();
            const message = await channel.send(builders.messageOptions(payload));
            return { id: message.id };
        },

        // 編輯一則訊息(機器人自己發的才改得動)。
        // 編輯的內容沒帶元件時,原本的元件列要拿掉(面板關閉、抽獎結束)—— 不帶這個鍵,平台會保留原狀
        async editMessage(channelId, messageId, payload) {
            const options = builders.messageOptions(payload);
            if (!options.components) options.components = [];
            await (await messageOf(channelId, messageId)).edit(options);
            return true;
        },

        // 刪除一則訊息
        async deleteMessage(channelId, messageId) {
            await (await messageOf(channelId, messageId)).delete();
            return true;
        },

        // 批次刪除該頻道最近 count 則訊息(purge 活動的執行者)。
        // 平台限制:一次最多 100 則、只能刪 14 天內的訊息;私訊頻道沒有這個能力。
        // 回傳是否實際執行
        async bulkDelete(channelId, count) {
            const channel = await channelOf(channelId);
            if (typeof channel?.bulkDelete !== 'function') return false;
            const n = Math.min(Math.max(1, Math.floor(Number(count) || 0)), 100);
            await channel.bulkDelete(n, true);
            return true;
        },

        // ── 互動(對象是互動的原生物件,由接入層的互動表保管)────
        // components = 元件列的純資料(按鈕、下拉);沒給就不帶
        replyInteraction: (shape, { content, ephemeral, components }) => shape.raw.reply({ ...builders.messageOptions({ content, components }), ...ephemeralFlags(ephemeral) }),
        deferInteraction: (shape, { ephemeral }) => shape.raw.deferReply(ephemeralFlags(ephemeral)),
        editOriginal: (shape, { content, components }) => shape.raw.editReply(builders.messageOptions({ content, components })),
        followUp: (shape, { content, ephemeral, components }) => shape.raw.followUp({ ...builders.messageOptions({ content, components }), ...ephemeralFlags(ephemeral) }),
        respondChoices: async (shape, choices) => { await shape.raw.respond(choices.map(({ name, value }) => ({ name, value }))); },
        showModal: (shape, spec) => shape.raw.showModal(builders.modalBuilder(spec)),
        deferUpdate: shape => shape.raw.deferUpdate(),

        // ── 成員 ──────────────────────────────────────────────
        // 身分組加減(先減後加);reason 進伺服器的審查記錄
        async setRoles(guildId, userId, { add, remove, reason }) {
            const member = await memberOf(guildId, userId);
            if (remove.length > 0) await member.roles.remove(remove, reason);
            if (add.length > 0) await member.roles.add(add, reason);
            return true;
        },

        // 禁言 minutes 分鐘
        async timeoutMember(guildId, userId, { minutes, reason }) {
            await (await memberOf(guildId, userId)).timeout(minutes * 60_000, reason);
            return true;
        },

        // ── 討論串 ────────────────────────────────────────────
        // 在 parent 之下開一個私人討論串,把指定的身分組加進來(負責處理的人看得到),再貼出第一則訊息。回傳 { id }
        async createThread(parentId, { name, invite = [], text = null }) {
            const channel = await channelOf(parentId);
            if (typeof channel?.threads?.create !== 'function') noChannel();
            const thread = await channel.threads.create({ name, type: ChannelType.PrivateThread, invitable: false, reason: '客服工單' });
            // 加入身分組失敗不讓整個動作失敗:討論串已經開好了,缺的人由外層的訊息告知
            for (const roleId of invite) {
                await thread.members.add(roleId, '客服工單:加入負責的身分組').catch(error => console.error(`[discord] 討論串加入身分組 ${roleId} 失敗:`, error?.message ?? error));
            }
            if (text) await thread.send(text);
            return { id: thread.id };
        },
        // 討論串上鎖或解鎖、改名(結案時上鎖、重開時解鎖)
        async editThread(threadId, { locked = null, name = null }) {
            const thread = await channelOf(threadId);
            if (!thread || thread.isThread?.() !== true) noChannel();
            await thread.edit({ ...(locked == null ? {} : { locked }), ...(name == null ? {} : { name }) });
            return true;
        },

        // ── 語音房(臨時語音房功能用)──────────────────────────
        // 開一個語音頻道;parent 是分類頻道 id(null = 伺服器最上層),userLimit 0 = 不限
        async createVoice(guildId, { name, parent = null, userLimit = 0 }) {
            const guild = await guildOf(guildId);
            const channel = await guild.channels.create({
                name,
                type: ChannelType.GuildVoice,
                ...(parent != null ? { parent } : {}),
                ...(Number(userLimit) > 0 ? { userLimit: Number(userLimit) } : {}),
                reason: '臨時語音房'
            });
            return { id: channel.id };
        },
        // 把成員移動到指定的語音頻道
        async moveMember(guildId, userId, channelId) {
            const member = await memberOf(guildId, userId);
            if (!member?.voice?.setChannel) noChannel();
            await member.voice.setChannel(String(channelId));
            return true;
        },
        // 語音頻道改名、人數上限(臨時語音房的 /voice limit、/voice name)
        async editVoice(channelId, { name = null, userLimit = null }) {
            const channel = await channelOf(channelId);
            if (!channel || channel.isVoice?.() !== true) noChannel();
            await channel.edit({
                ...(name == null ? {} : { name }),
                ...(userLimit == null ? {} : { userLimit: Number(userLimit) })
            });
            return true;
        },
        // 刪掉語音頻道(空的房間回收)
        async deleteVoice(channelId) {
            const channel = await channelOf(channelId);
            if (!channel || channel.isVoice?.() !== true) noChannel();
            await channel.delete();
            return true;
        },

        // ── 語音連線與播音(語音代念;@discordjs/voice 只在這裡載入)──────
        // 機器人進入語音頻道(已連線就移動過去)。回傳 { channelId }(實際所在的頻道)
        async connectVoice(guildId, channelId) {
            const kit = await loadVoiceKit();
            const guild = await guildOf(guildId);
            const channel = guild?.channels?.cache?.get(String(channelId)) ?? guild?.channels?.cache?.get?.(String(channelId));
            if (guild == null || channel == null) noChannel();
            const state = await resolveVoiceState(guildId);
            if (state.connection == null) {
                state.connection = kit.joinVoiceChannel({ channelId: String(channelId), guildId: String(guildId), adapterCreator: guild.voiceAdapterCreator, selfDeaf: true });
            } else {
                state.connection.rejoin({ channelId: String(channelId), selfDeaf: true });
            }
            return { channelId: String(channelId) };
        },
        // 把音檔排進該伺服器的播放佇列(依序播放;ffmpeg 轉成 48kHz 立體聲 PCM 再交給播放器)。
        // 機器人還沒連上語音時明確失敗(上層據此先 connectVoice)
        async playVoice(guildId, filePath, { volume = null } = {}) {
            const kit = await loadVoiceKit();
            const state = voiceOf.get(String(guildId));
            if (state?.connection == null) throw new Error('機器人還沒連上這個伺服器的語音');
            const pcm = spawnFfmpeg(String(filePath));
            pcm.on('error', error => console.error(`[discord] 播音的 ffmpeg 失敗(${filePath}):`, error?.message ?? error));
            const resource = kit.createAudioResource(pcm.stdout, { inputType: kit.StreamType.Raw, inlineVolume: volume != null });
            if (resource.volume != null && volume != null) resource.volume.setVolume(Math.max(0, Math.min(1, Number(volume) || 0)));
            state.queue.push(resource);
            if (!state.playing) {
                const next = state.queue.shift();
                state.playing = true;
                state.player.play(next);
                if (state.connection.state?.subscription !== undefined && state.connection.state.subscription == null) {
                    state.connection.subscribe(state.player);
                }
            }
            return { queued: state.queue.length + (state.playing ? 1 : 0) };
        },
        // 機器人離開語音(佇列清空、播放器停止)
        async leaveVoice(guildId) {
            const state = voiceOf.get(String(guildId));
            if (state == null) return false;
            state.queue.length = 0;
            try { state.player.stop(); } catch { /* 已停止 */ }
            try { state.connection?.destroy(); } catch { /* 已銷毀 */ }
            voiceOf.delete(String(guildId));
            return true;
        },

        // ── 指令註冊 ──────────────────────────────────────────
        // 全域指令註冊到整個應用程式;伺服器專屬的註冊到該伺服器。
        // testGuildId:測試期間把全域指令也註冊到指定伺服器(伺服器專屬的註冊立即生效,全域的要等最多一小時)。
        // 該伺服器因此同時有「自己的專屬指令 + 全域指令」:同名時專屬的優先(與互動登記表的查找順序相同)
        async registerCommands({ global, guilds }, { testGuildId = null } = {}) {
            const applicationId = client.application.id;
            const own = Object.fromEntries(Object.entries(guilds ?? {}).map(([guildId, list]) => [String(guildId), list]));
            if (testGuildId) {
                const mine = own[testGuildId] ?? [];
                const taken = new Set(mine.map(decl => decl.name));
                own[testGuildId] = [...mine, ...global.filter(decl => !taken.has(decl.name))];
            } else {
                await client.rest.put(Routes.applicationCommands(applicationId), { body: global.map(builders.commandToJSON) });
            }
            const counts = [];
            for (const [guildId, list] of Object.entries(own)) {
                await client.rest.put(Routes.applicationGuildCommands(applicationId, guildId), { body: list.map(builders.commandToJSON) });
                counts.push(list.length);
            }
            return { global: testGuildId ? 0 : global.length, guilds: counts };
        },

        async close() {
            // 語音連線先收掉(播放器停止、閘道連線銷毀),再關主連線
            for (const guildId of [...voiceOf.keys()]) {
                try { await this.leaveVoice(guildId); } catch { /* 已銷毀 */ }
            }
            client.destroy();
        }
    };
}
