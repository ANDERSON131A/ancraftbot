// _contract.mjs — 接入層契約測試:每個平台都跑同一組斷言
// host(組裝、歷史提供者)與內核只倚賴接入層的這幾件事,慣例全文見 src/host/boot.mjs 檔頭。
// 新平台的接入層帶著自己的假平台來跑過這組測試,就接得上;平台特有的行為另在自己的測試檔驗證。
// 這裡不需要內核:接入層 + 內核的端點匯流排 + 假平台,就能驗證送達的路徑。
//
// 用法(見 discord-contract.test.mjs):
//   runAccessLayerContract('discord', {
//       platform: 'discord',               平台名稱(登記表的鍵;接入層的 platform 必須與它相同)
//       botId: '900',                      登入後的 botId(沒有登入的接入層可省略)
//       fake: () => fakePlatform({ messages: [ … ] }),   假平台:client.closed、sent、deleted、message(props)//       create: (options, fake) => adapter,              以指定選項建立接入層(至少支援 { dryRun };活動全部開啟)
//       feed: (adapter, message) => void,                把一則假訊息送進接入層
//       feedActivity: async (adapter, fake, { activity, target }) => void
//                                  可省略:把一則假活動送進接入層(activity 一律是 'join')
//   });

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EndpointsHub } from '../src/core/index.mjs';

// 話題裡的 entry:authorEndpoint 標記「由端點寫進話題」,平台端點只送達這種
const entry = (origin, extra = {}) => ({
    id: 'e1', authorId: 'echo', content: '回應', timestamp: Date.now(),
    replyToId: 'm1', origin, authorEndpoint: 'echo:main', ...extra
});

export function runAccessLayerContract(name, driver) {
    const tag = `[${name}]`;
    // 每個測試各自建立假平台與接入層,互不干擾
    const setup = async (options = {}) => {
        const fake = driver.fake();
        const adapter = driver.create(options, fake);
        if (typeof adapter.login === 'function') await adapter.login();
        return { fake, adapter };
    };
    const mine = { platform: driver.platform, channelId: 'chan' };

    test(`${tag} 平台名稱:登記表的鍵就是接入層的 platform`, () => {
        const adapter = driver.create({}, driver.fake());
        assert.equal(typeof adapter.platform, 'string');
        assert.equal(adapter.platform, driver.platform);
    });

    test(`${tag} 兩段式啟動:login 之後 botId 就緒;startListening 呼叫兩次,訊息仍然只進一次`, async t => {
        const { fake, adapter } = await setup();
        if (typeof adapter.login === 'function') assert.equal(adapter.botId, driver.botId, '登入完成,botId 就緒');
        else t.diagnostic('此接入層沒有 login()(沒有登入概念的平台)');
        const seen = [];
        adapter.on('newMessage', message => seen.push(message));
        if (typeof adapter.startListening === 'function') {
            adapter.startListening();
            adapter.startListening();
        }
        driver.feed(adapter, fake.message({ content: '只收一次' }));
        assert.equal(seen.length, 1);
    });

    test(`${tag} 平台訊息 → newMessage:StandardMessage 的必要欄位齊全;機器人標記 isBot`, async () => {
        const { fake, adapter } = await setup();
        const seen = [];
        adapter.on('newMessage', message => seen.push(message));
        driver.feed(adapter, fake.message({ content: '你好' }));
        driver.feed(adapter, fake.message({ content: '機器人的話', isBot: true }));
        assert.equal(seen.length, 2);
        for (const message of seen) {
            assert.equal(message.platform, driver.platform);
            assert.equal(typeof message.channel.id, 'string', '歷史提供者以頻道 id 的字串比對擁有者');
            assert.equal(typeof message.author.id, 'string');
            assert.equal(typeof message.author.isBot, 'boolean', '內核據此忽略機器人內容');
            assert.equal(typeof message.content, 'string');
        }
        assert.deepEqual(seen.map(message => message.author.isBot), [false, true]);
    });

    test(`${tag} registerTo:註冊 platform:<名稱> 的平台端點,接受直接回覆、訂閱活動事件`, async () => {
        const { adapter } = await setup();
        const hub = new EndpointsHub();
        const endpoint = adapter.registerTo(hub);
        assert.equal(endpoint.id, `platform:${driver.platform}`);
        assert.equal(endpoint.platform, driver.platform);
        assert.equal(endpoint.direct, true, '指令的直接回覆(ctx.reply)要能送到平台');
        assert.equal(endpoint.activities, true, '插件以活動事件表達的平台動作要能送到平台');
        assert.deepEqual(hub.list().filter(e => e.id === endpoint.id).map(e => e.kind), ['platform']);
    });

    test(`${tag} 平台端點只認領自己平台的 entry:別的平台的、人類自己說的都不回送`, async () => {
        const { fake, adapter } = await setup();
        const hub = new EndpointsHub();
        adapter.registerTo(hub);
        hub.dispatch('chan', 't1', [
            entry({ platform: 'other', channelId: 'chan' }),            // 別的平台的頻道
            { ...entry(mine), authorEndpoint: undefined },             // 人類訊息:平台自己已經顯示過
            entry(mine, { content: '給我的回覆' })
        ]);
        await hub.drain();
        assert.deepEqual(fake.sent.map(sent => sent.content), ['給我的回覆']);
        assert.deepEqual(fake.deleted, []);
    });

    test(`${tag} 話題裡的回覆與直接回覆(不經話題)都經平台送出`, async () => {
        const { fake, adapter } = await setup();
        const hub = new EndpointsHub();
        adapter.registerTo(hub);
        hub.dispatch('chan', 't1', [entry(mine, { content: '話題回覆' })]);
        await hub.drain();
        hub.deliverDirect('chan', [entry(mine, { content: '直接回覆', authorEndpoint: 'commands:reply' })]);
        await hub.drain();
        assert.deepEqual(fake.sent.map(sent => [sent.channelId, sent.content]), [['chan', '話題回覆'], ['chan', '直接回覆']]);
    });

    test(`${tag} dry run:{ dryRun: true } 的接入層對平台零寫入`, async () => {
        const { fake, adapter } = await setup({ dryRun: true });
        const hub = new EndpointsHub();
        adapter.registerTo(hub);
        hub.dispatch('chan', 't1', [entry(mine)]);
        await hub.drain();
        hub.deliverDirect('chan', [entry(mine)]);
        await hub.drain();
        assert.deepEqual(fake.sent, [], 'dry run 不呼叫平台的送出');
        assert.deepEqual(fake.deleted, [], 'dry run 不呼叫平台的刪除');
    });

    test(`${tag} 歷史提供者:fetchRecentMessages 回傳內核契約的形狀,origin 指向本平台的頻道`, async t => {
        const { adapter } = await setup();
        if (typeof adapter.getHistoryProvider !== 'function') { t.skip('此接入層沒有歷史提供者'); return; }
        const rows = await adapter.getHistoryProvider().fetchRecentMessages('chan', 10);
        assert.ok(Array.isArray(rows));
        assert.ok(rows.length > 0, '假平台備有歷史,據以驗證形狀');
        for (const row of rows) {
            assert.deepEqual(row.origin, mine);
            for (const key of ['id', 'authorId', 'content', 'timestamp', 'replyToId', 'isBot']) {
                assert.ok(key in row, `歷史 entry 缺少 ${key}`);
            }
        }
    });

    test(`${tag} 平台活動 → kind = 'activity' 的訊息:動詞與對象齊全、動作者不是機器人、內容為「動詞 對象」`, async t => {
        if (!driver.feedActivity) { t.skip('此接入層沒有提供活動事件的假事件'); return; }
        const { fake, adapter } = await setup();
        const seen = [];
        adapter.on('newMessage', message => seen.push(message));
        await driver.feedActivity(adapter, fake, { activity: 'join', target: 'u1' });
        assert.equal(seen.length, 1);
        const [message] = seen;
        assert.equal(message.kind, 'activity');
        assert.equal(message.activity, 'join');
        assert.equal(message.target, 'u1');
        assert.equal(message.author.isBot, false, '機器人內容會被內核略過');
        assert.equal(message.content, 'join u1', '內容是「動詞 對象」');
        assert.equal(message.platform, driver.platform);
    });

    test(`${tag} close:切斷與平台的連線;重複呼叫不丟出例外`, async () => {
        const { fake, adapter } = await setup();
        await adapter.close();
        await adapter.close();
        assert.equal(fake.client.closed, true);
    });
}
