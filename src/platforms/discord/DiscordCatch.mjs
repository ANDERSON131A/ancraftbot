// DiscordCatch.mjs — Discord 平台接入層
// 職責只有五件事:
//   1. 平台訊息 → StandardMessage → emitMessage()
//   2. 平台活動(釘選、成員加入／離開／通過審核、語音進出)→ 活動事件 → emitMessage()(活動表見 activities.mjs)
//   3. 平台互動(指令、自動完成、表單、按鈕、下拉)→ 訊息或活動事件 → emitMessage()(見 interactions.mjs)
//   4. 註冊 PlatformEndpoint:把端點寫進話題的回覆送回 Discord;插件以活動事件請求的平台動作交給動作表(見 actions.mjs)
//   5. 提供 HistoryProvider:頻道沒有本地容器時,供內核冷啟動重建話題
// 核心對這個平台零知識;這裡相依於核心的只有 MessageCatch / StandardMessage / PlatformEndpoint 三個契約。
// 平台函式庫只在 discordClient.mjs;這裡收到的平台物件形狀都由它轉成純資料

import { MessageCatch, StandardMessage, PlatformEndpoint, ACTIVITY_KIND } from '../../core/index.mjs';
import { createDiscordClient } from './discordClient.mjs';
import { parseActivities } from './activities.mjs';
import { createInteractions } from './interactions.mjs';
import { createActionRunner, REPORTS } from './actions.mjs';
import { toKernelPermission } from './permissions.mjs';

// 平台的訊息引用型別:0 = 回覆某一則訊息(其餘型別例如討論串起始訊息,並非使用者的回覆)
const REFERENCE_TYPE_REPLY = 0;

// 釘選與動作回報的動作者平台沒有提供:以系統身分代表「平台自己回報的事」。
// isBot 為 false:內核略過機器人內容,而活動不是機器人說的話
const SYSTEM_ACTOR = Object.freeze({ id: 'system', tag: 'system', permissions: [], roles: [] });

// 互動邏輯會呼叫的 client 能力:dry run 時全部換成只印不送(對平台零寫入)
const INTERACTION_METHODS = Object.freeze(['replyInteraction', 'deferInteraction', 'editOriginal', 'followUp', 'respondChoices', 'showModal', 'deferUpdate']);

// dry run 用的假 client:每個能力都只印一行
function mutedClient(log) {
    return Object.fromEntries(INTERACTION_METHODS.map(name => [name, async (shape, options) => {
        const detail = typeof options?.content === 'string' ? options.content : Array.isArray(options) ? `${options.length} 個選項` : options?.customId ?? '';
        log(`[dry-run] (未送出)互動 ${name} → ${shape?.id ?? '?'}${detail ? ` ${String(detail).slice(0, 80)}` : ''}`);
        return true;
    }]));
}

// 伺服器的標記:有 id 才帶;名稱與擁有者取得到才帶(與 toStandard 的訊息 meta 同一個形狀,
// 歡迎訊息的 {伺服器}、端點裡的擁有者判斷都靠它)。內核的 meta 是選填欄位
const guildMeta = source => (source?.id != null ? {
    guildId: String(source.id),
    ...(source?.name ? { guildName: String(source.name) } : {}),
    ...(source?.ownerId != null ? { guildOwnerId: String(source.ownerId) } : {})
} : {});

// 讀取範圍:'123, general, #tea' → { '123', 'general', 'tea' };空集合 = 不限制
export function parseChannelRange(raw) {
    return new Set(String(raw ?? '').split(/[\s,]+/).map(s => s.trim().replace(/^#/, '')).filter(Boolean));
}

export default class DiscordCatch extends MessageCatch {
    constructor({
        token = process.env.DISCORD_BOT_TOKEN,
        channels = process.env.DISCORD_CHANNELS,
        dryRun = process.env.DISCORD_DRY_RUN,
        activities = process.env.DISCORD_ACTIVITIES,
        testGuildId = process.env.DISCORD_TEST_GUILD_ID,
        ffmpegPath = process.env.FFMPEG_PATH,
        clientFactory = createDiscordClient,
        timers = {}
    } = {}) {
        super({ platform: 'discord', autoConnect: false, botId: null });
        this.token = token || null;
        this.channelRange = parseChannelRange(channels);
        // 半實連唯讀:'1'/'true' 開啟 —— 真登入、真收訊息、真拉歷史;回覆、指令回應與
        // 平台動作一律只印終端機不送出。預設關 = 真送(dryRun 選項供測試注入)
        this.dryRun = ['1', 'true'].includes(String(dryRun ?? '').toLowerCase());
        // 要進話題的平台活動(預設全部;成員活動需要特權 intent,見 activities.mjs)
        this.activities = new Set(parseActivities(activities));
        // 測試伺服器:設定了就把全域指令也註冊到這裡(立即生效;全域註冊要等最多一小時)
        this.testGuildId = testGuildId || null;
        this.timers = timers;                  // 互動期限的時鐘(測試注入)
        this.actSeq = 0;                    // 活動訊息的流水號
        this.lastPinStamp = new Map();      // channelId → 最後看到的釘選時間戳(同一事件重送時去重)
        this.lastPinTarget = new Map();     // channelId → 到現在為止最新釘選的訊息 id
        this.ffmpegPath = ffmpegPath || null;   // 播音鏈路的 ffmpeg 執行檔(語音代念);空 = 用 PATH 上的
        this.clientFactory = clientFactory;
        this.client = null;
        this.interactions = null;           // 登入之後建立:回覆互動需要 client 的能力
        this.actions = null;                // 動作表(同上)
    }

    // 平台登入:login → ready → 取得 botId(內核以 botId 認得機器人自己的訊息)。
    // 登入與監聽分兩步:核心組裝完成後才開始監聽,組裝期間不會漏掉訊息
    async login() {
        if (!this.token) throw new Error('缺少 DISCORD_BOT_TOKEN(請於 .env 提供:貼在等號後面,該行行首不能有 #)');
        this.client = await this.clientFactory({
            token: this.token,
            onMessageCreate: message => this.onMessageCreate(message),
            activities: [...this.activities],                                     // client 據此決定要求的 intents 與監聽的事件
            onActivity: (event, ...args) => this.onActivity(event, ...args),
            onInteraction: shape => this.onInteraction(shape),
            ffmpegPath: this.ffmpegPath || undefined                              // 播音鏈路的 ffmpeg 執行檔(語音代念)
        });
        this.botId = await this.client.login();
        const log = line => console.log(line);
        this.interactions = createInteractions({
            emit: message => this.emitMessage(message),
            client: this.dryRun ? mutedClient(log) : this.client,
            accept: shape => this.inRange({ id: shape.channelId, name: shape.channelName }),
            log: line => console.error(line),
            ...this.timers
        });
        this.actions = createActionRunner({
            client: this.client,
            interactions: this.interactions,
            guildOf: channelId => this.client.guildIdOf?.(channelId) ?? null,
            dryRun: this.dryRun,
            log,
            warn: line => console.warn(line)
        });
        return this.botId;
    }

    startListening() {
        this.client?.listen();
        this.connected = true;
    }

    // 讀取範圍:未設定 = bot 看得到的全部頻道;設定後只有白名單內的頻道會進入內核
    inRange(channel) {
        if (this.channelRange.size === 0) return true;
        return this.channelRange.has(String(channel.id)) || this.channelRange.has(String(channel.name));
    }

    onMessageCreate(message) {
        const standard = this.toStandard(message);
        if (standard) this.emitMessage(standard);
    }

    // 平台互動(client 薄封裝轉來的純資料形狀)→ 訊息或活動事件。互動邏輯保證不丟出例外
    onInteraction(shape) {
        return this.interactions.receive(shape);
    }

    // 插件宣告的指令有變動:更新登記表(據此決定哪些互動進管線),並向平台註冊。
    // dry run 不註冊(註冊是對平台的寫入)
    async syncCommands(snapshot) {
        this.interactions.commands.set(snapshot);
        const guilds = Object.values(snapshot.guilds ?? {});
        const outline = `全域 ${snapshot.global.length} 個、專屬 ${guilds.length} 個伺服器共 ${guilds.reduce((sum, list) => sum + list.length, 0)} 個`;
        if (this.dryRun) {
            console.log(`[dry-run] (未註冊)指令:${outline}${this.testGuildId ? `(測試伺服器 ${this.testGuildId})` : ''}`);
            return { dryRun: true };
        }
        return this.client.registerCommands(snapshot, { testGuildId: this.testGuildId });
    }

    // 平台活動(client 薄封裝轉來的平台事件)→ 交給對應的處理函式;動詞由事件的形狀決定
    //(釘選時間戳是不是 null),已啟用與否在各處理函式裡判斷。
    // 這裡保證不丟出例外:一則活動處理失敗,不影響後續的訊息
    async onActivity(event, ...args) {
        try {
            if (event === 'channelPinsUpdate') await this.onPinsUpdate(...args);
            else if (event === 'guildMemberAdd') this.onMember('join', ...args);
            else if (event === 'guildMemberRemove') this.onMember('leave', ...args);
            else if (event === 'guildMemberUpdate') this.onMemberUpdate(...args);
            else if (event === 'voiceStateUpdate') this.onVoiceState(...args);
        } catch (error) {
            console.error(`[discord-adapter] 活動事件處理異常(${event}):${error?.message ?? error}`);
        }
    }

    // 釘選清單有變動:時間戳非 null = 新的一次釘選(pin);null = 最後的釘選被解除(unpin)。
    // 時間戳與上次相同就不重複發(同一事件重送、或被解除的是較早的釘選)。
    // 對象:pin 是該頻道最新釘選的訊息(另外查釘選清單);unpin 是「到現在為止最新的釘選」,
    // 也就是剛被解除的那則 —— 先前沒有記錄時對象留空,內容只有動詞
    async onPinsUpdate(channel, time) {
        const raw = time == null ? NaN : (time instanceof Date ? time.getTime() : Number(time));
        const stamp = Number.isNaN(raw) ? null : raw;
        const verb = stamp === null ? 'unpin' : 'pin';
        if (!this.activities.has(verb)) return;
        const key = String(channel.id);
        if (this.lastPinStamp.get(key) === stamp) return;
        this.lastPinStamp.set(key, stamp);
        if (!this.inRange(channel)) {
            console.log(`[discord-adapter] 略過 ${verb} 活動:頻道不在讀取範圍內`);
            return;
        }

        let target;
        if (verb === 'pin') {
            target = await this.lookupNewestPin(channel.id);
            this.lastPinTarget.set(key, target);
        } else {
            target = this.lastPinTarget.get(key) ?? null;
        }
        this.emitMessage(this.activityMessage(channel, SYSTEM_ACTOR, verb, target, guildMeta(channel.guild)));
    }

    // 最新釘選的訊息 id。查詢失敗不打斷活動(對象留空,內容只有動詞),只留一行紀錄
    async lookupNewestPin(channelId) {
        try {
            return await this.client.fetchNewestPin(channelId);
        } catch (error) {
            console.error(`[discord-adapter] 查詢釘選清單失敗(${error?.code ?? error?.name ?? 'Error'}):活動的對象留空`);
            return null;
        }
    }

    // 成員的動作者身分:就是該成員(機器人成員如實標記 isBot,內核會略過)
    memberActor(member) {
        const user = member.user ?? null;
        return {
            id: member.id,
            tag: user?.username ?? String(member.id),
            isBot: user?.bot ?? false,
            permissions: member.permissions?.toArray?.().map(toKernelPermission) ?? [],
            roles: member.roles?.cache?.map(role => role.name) ?? []
        };
    }

    // 成員活動的落點:伺服器的系統頻道。沒有系統頻道、或不在讀取範圍內 → 回 null 並留一行紀錄
    memberChannel(member, verb) {
        const channel = this.systemChannelOf(member);
        if (!channel) {
            console.log(`[discord-adapter] 略過 ${verb} 活動:伺服器沒有系統頻道`);
            return null;
        }
        if (!this.inRange(channel)) {
            console.log(`[discord-adapter] 略過 ${verb} 活動:系統頻道不在讀取範圍內`);
            return null;
        }
        return channel;
    }

    // 成員加入、離開:動作者就是該成員,對象是成員 id,落點是伺服器的系統頻道。
    // client 只轉來已啟用活動的事件,這裡再判斷一次:接入層被直接呼叫時(測試、其他宿主)行為相同
    onMember(verb, member) {
        if (!this.activities.has(verb)) return;
        const channel = this.memberChannel(member, verb);
        if (!channel) return;
        this.emitMessage(this.activityMessage(channel, this.memberActor(member), verb, member.id, guildMeta(member.guild)));
    }

    // 成員通過會員審核:pending 從 true 變 false 的那一次更新才是「通過」
    onMemberUpdate(oldMember, newMember) {
        if (!this.activities.has('verify')) return;
        if (oldMember?.pending !== true || newMember?.pending !== false) return;
        const channel = this.memberChannel(newMember, 'verify');
        if (!channel) return;
        this.emitMessage(this.activityMessage(channel, this.memberActor(newMember), 'verify', newMember.id, guildMeta(newMember.guild)));
    }

    // 語音進出:成員換了頻道才算 —— 離開舊頻道是語音頻道的 leave,進入新頻道是 join。
    // 靜音、拒聽之類的狀態更新(頻道沒變)不是活動
    onVoiceState(oldState, newState) {
        if (!this.activities.has('voice')) return;
        const member = newState?.member ?? oldState?.member;
        if (!member?.id) return;
        const guild = newState?.guild ?? oldState?.guild ?? null;
        const from = oldState?.channelId ?? null;
        const to = newState?.channelId ?? null;
        if (from === to) return;
        const emit = (verb, channelId, other) => {
            const name = guild?.channels?.cache?.get?.(channelId)?.name ?? String(channelId);
            const channel = { id: String(channelId), name };
            if (!this.inRange(channel)) {
                console.log(`[discord-adapter] 略過 ${verb} 活動:語音頻道不在讀取範圍內`);
                return;
            }
            this.emitMessage(this.activityMessage(channel, this.memberActor(member), verb, member.id, {
                ...guildMeta(guild),
                ...(other == null ? {} : { otherChannelId: String(other) })
            }));
        };
        if (from != null) emit('voice.leave', from, to);
        if (to != null) emit('voice.join', to, from);
    }

    // 伺服器的系統頻道(平台張貼成員動態的頻道);沒有設定回 null。名稱取自快取,取不到以 id 呈現
    systemChannelOf(member) {
        const guild = member?.guild;
        const id = guild?.systemChannelId;
        if (!id) return null;
        const cached = guild.channels?.cache?.get?.(id);
        return { id: String(id), name: cached?.name ?? String(id) };
    }

    // 平台活動 → 標準化訊息(kind = 'activity')→ 核心管線。形狀同內核示範接入層的 receiveActivity:
    // content 留 null,由內核補上「動詞 對象」;meta 帶所屬伺服器(插件據此取該伺服器的設定)
    activityMessage(channel, author, activity, target = null, meta = null) {
        return new StandardMessage({
            id: `act-${activity}-${Date.now()}-${++this.actSeq}`,
            platform: this.platform,
            author: { ...author, isBot: Boolean(author.isBot) },
            channel: { id: String(channel.id), name: channel.name ?? String(channel.id) },
            content: null,
            timestamp: Date.now(),
            kind: ACTIVITY_KIND,
            activity,
            target: target == null ? null : String(target),
            meta: meta ?? null,
            raw: null
        });
    }

    // 平台訊息 → StandardMessage(核心唯一認得的形狀);系統訊息與範圍外的頻道回傳 null。
    // meta 帶所屬伺服器:插件據此取該伺服器的設定;內核原樣攜帶、歸檔進話題
    toStandard(message) {
        if (!message?.author || !message.channel) return null;
        if (!this.inRange(message.channel)) return null;

        const member = message.member ?? null;
        const permissions = (member?.permissions?.toArray?.() ?? []).map(toKernelPermission);
        // 身分組:名稱進作者資料;id 進 meta(插件以 id 比對「誰能管理哪個模組」的設定 —— 名稱會改,id 不會)
        const roles = (member?.roles?.cache?.map?.(role => role) ?? []).map(role => (role != null && typeof role === 'object' ? role : { name: String(role) }));
        const reference = message.reference;
        const replyToId = reference?.type === REFERENCE_TYPE_REPLY ? (reference.messageId ?? undefined) : undefined;
        const guild = message.guild ?? message.channel?.guild ?? null;

        return new StandardMessage({
            id: message.id,
            platform: this.platform,
            author: {
                id: message.author.id,
                tag: message.author.username ?? String(message.author.id),
                isBot: message.author.bot ?? false,       // 核心據此忽略機器人內容(含 bot 自己發的)
                permissions,
                roles: roles.map(role => role.name)
            },
            channel: {
                id: message.channel.id,
                name: message.channel.name ?? String(message.channel.id)
            },
            content: message.content ?? '',
            timestamp: message.createdTimestamp ?? Date.now(),
            replyToId,
            meta: guild?.id != null ? {
                guildId: String(guild.id),
                guildName: guild.name ?? null,
                guildOwnerId: guild.ownerId != null ? String(guild.ownerId) : null,
                memberRoles: roles.map(role => String(role.id ?? role.name)),
                authorTag: message.author.username ?? null      // 作者名(語音代念的「xxx說」用)
            } : null,
            raw: message                                    // 核心不觸碰,僅留查
        });
    }

    // HistoryProvider 契約:fetchRecentMessages(channelId, limit) → 新→舊的
    //   [{ id, authorId, content, timestamp, replyToId, origin, isBot }]
    getHistoryProvider() {
        return { fetchRecentMessages: (channelId, limit = 100) => this.fetchHistory(channelId, limit) };
    }

    // 其他機器人的內容比照線上路徑略過(核心在線上同樣忽略它們);
    // bot 自己的舊回覆留下並標記 isBot,內核重播時以非人類 entry 留作上下文
    async fetchHistory(channelId, limit = 100) {
        const list = await this.client.fetchRecent(channelId, limit);
        const out = [];
        for (const m of list) {
            if (!m?.author || typeof m.content !== 'string' || !m.content.trim()) continue;
            const isBot = m.author.bot ?? false;
            if (isBot && m.author.id !== this.botId) continue;
            out.push({
                id: m.id,
                authorId: m.author.id,
                content: m.content,
                timestamp: m.createdTimestamp ?? Date.now(),
                replyToId: m.reference?.type === REFERENCE_TYPE_REPLY ? (m.reference.messageId ?? null) : null,
                origin: { platform: this.platform, channelId: String(channelId) },
                isBot: isBot || m.author.id === this.botId
            });
        }
        return out;
    }

    // 註冊平台端點:認領「端點寫進本平台頻道」的 entry,送回 Discord。四種 entry 四條路:
    //   活動事件        插件請求的平台動作 → 動作表驗證並執行;需要結果的與失敗的以 action.done / action.failed 回報
    //   對互動的回覆    (replyToId 指向互動:閘門的 ctx.reply)→ 互動表回答該互動(可見性依指令的宣告)
    //   其餘的直接回覆    (指令的 ctx.reply)→ 以訊息引用送回
    //   話題裡的回覆      端點寫進話題的內容 → 送回原頻道
    // 超過長度上限由 client 切塊。dry run:一切都只印終端機,對平台零寫入
    registerTo(hub) {
        const dry = this.dryRun;
        const send = async (entry, channelId) => {
            if (entry.kind === 'activity') return this.runAction(entry, channelId);
            const content = String(entry.content ?? '');
            const toInteraction = this.interactions.isInteraction(entry.replyToId);
            if (toInteraction && await this.interactions.answer(entry.replyToId, content)) return;
            if (dry) {
                console.log(`[dry-run] (未送出) → #${channelId} ${entry.authorId}: ${content}`);
                return;
            }
            // 互動已過期時(互動表回 false)改以一般訊息送回頻道,內容不因為遲到而遺失
            await this.client.sendMessage(channelId, content, { referenceId: toInteraction ? null : entry.replyToId ?? null });
        };
        this.endpoint = hub.register(new PlatformEndpoint(this.platform, send));
        return this.endpoint;
    }

    // 活動事件 → 動作表。執行後需要回報結果的動作(見 actions.mjs 的 REPORTS)與一切失敗,以活動事件回報給插件:
    // 對象是請求活動的 id(因此落在同一個話題),meta 帶動詞與結果或錯誤。
    // 動作者是系統身位:平台端點不認領(沒有 authorEndpoint),只有訂閱活動的插件端點收得到
    async runAction(entry, channelId) {
        const outcome = await this.actions.run(entry, channelId);
        if (outcome.status !== 'failed' && !(outcome.status === 'done' && REPORTS.has(outcome.verb))) return outcome;
        const guildId = this.client.guildIdOf?.(channelId);
        const clip = text => String(text ?? '').slice(0, 300);
        const meta = {
            guildId: guildId == null ? null : String(guildId),
            verb: outcome.verb,
            ...(outcome.status === 'done'
                ? { result: outcome.result }
                : { error: clip(outcome.error), code: outcome.code, platformCode: outcome.platformCode ?? null })
        };
        this.emitMessage(this.activityMessage(
            { id: String(channelId), name: String(channelId) },
            SYSTEM_ACTOR,
            outcome.status === 'done' ? 'action.done' : 'action.failed',
            entry.id,
            meta
        ));
        return outcome;
    }

    // ── 主控台與權限體檢用的查詢(原樣轉給 client)────────────────
    listGuilds() {
        return this.client?.listGuilds?.() ?? [];
    }

    describeGuild(guildId) {
        return this.client.describeGuild(guildId);
    }

    inviteUrl(permissions) {
        return this.client.inviteUrl(permissions);
    }

    // 關閉(內核關機流程呼叫):切斷與平台的連線,不再有新訊息進入
    async close() {
        this.connected = false;
        this.interactions?.close();
        await this.client?.close();
    }
}
