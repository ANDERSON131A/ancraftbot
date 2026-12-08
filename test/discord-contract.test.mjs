// discord-contract.test.mjs — Discord 接入層跑一遍共用的接入層契約
// (契約的每一條斷言在 _contract.mjs;這裡只提供 Discord 的假平台與送入方式)

import './_no-net.mjs';
import { runAccessLayerContract } from './_contract.mjs';
import { BOT, fakeMember, fakePlatform } from './_fakes.mjs';
import DiscordCatch from '../src/platforms/discord/DiscordCatch.mjs';

runAccessLayerContract('discord', {
    platform: 'discord',
    botId: BOT,
    fake: () => fakePlatform({ messages: [
        { id: '701', author: { id: 'alice', bot: false }, content: '先前的一則話', createdTimestamp: Date.now() - 1000, reference: null }
    ] }),
    // 活動全部開啟:契約裡的活動測試才進得來(成員活動在實際執行時要明確開啟,見 activities.mjs)
    create: (options, fake) => new DiscordCatch({
        token: 'FAKE_TOKEN', activities: 'pin,unpin,join,leave', clientFactory: () => fake.client, ...options
    }),
    feed: (adapter, message) => adapter.onMessageCreate(message),
    feedActivity: async (adapter, fake, { target }) => {
        await adapter.onActivity('guildMemberAdd', fakeMember({ id: target }));
    }
});
