// rules-feature.test.mjs — 伺服器規則插件:單一文件、/rules 公開查看、/rules set 以表單編輯(預填現行內容)、主控台設定頁

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakeInteraction, fakePlatform } from './_fakes.mjs';

after(cleanupApps);

const ADMIN = { userId: 'admin', permissions: ['ADMINISTRATOR'] };
const MEMBER = { userId: 'mika', roles: ['203'] };
const RULES = '**伺服器規則**\n1. 請對彼此友善\n2. 不要洗版 @everyone';

async function start() {
    const platform = fakePlatform();
    const app = await bootApp(platform, {}, { realFeatures: ['rules'] });
    const send = async props => {
        await app.discord.onInteraction(fakeInteraction(props));
        await settle(app.kernel);
        return platform.interactions.filter(call => call.method !== 'deferUpdate').at(-1) ?? null;
    };
    const env = { guildId: '800', actorId: 'console' };
    const setRules = text => app.services.console.get('rules').settings.set(env, { text });
    return { app, platform, send, env, setRules, rules: (props, who) => send({ name: 'rules', ...who, ...props }) };
}

test('插件載入:/rules 宣告為公開、/rules set 只有執行者看得到;主控台規格', async () => {
    const { app, platform } = await start();
    assert.ok(app.kernel.plugins.list().some(plugin => plugin.id === 'rules'));
    const rules = platform.registered.at(-1).snapshot.global.find(command => command.name === 'rules');
    assert.deepEqual([rules.visibility, rules.options.map(option => [option.name, option.visibility])], ['public', [['set', 'ephemeral']]]);
    const spec = app.services.console.get('rules');
    assert.deepEqual([spec.title, spec.group, spec.settings.fields.map(field => [field.key, field.type, field.max])], ['伺服器規則', '正式功能', [['text', 'textarea', 1900]]]);
});

test('/rules:還沒有規則時只有執行者看得到提示;有了之後公開顯示', async () => {
    const { rules, setRules } = await start();
    const empty = await rules({}, MEMBER);
    assert.deepEqual([empty.method, empty.content, empty.ephemeral], ['reply', '這個伺服器還沒有建立規則。', true], '指令是公開的,但空內容不必讓大家都看到');
    await setRules(`  ${RULES}  `);
    const shown = await rules({}, MEMBER);
    assert.deepEqual([shown.method, shown.content, shown.ephemeral], ['reply', RULES.trim(), false], '公開');
});

test('/rules set:管理員跳出預填現行內容的表單;不是管理員被拒絕;送出後存成新的一版並記事件', async () => {
    const { app, platform, rules, send } = await start();
    const denied = await rules({ subcommand: 'set' }, MEMBER);
    assert.equal(denied.content, '你沒有使用這項功能的權限。');

    const form = await rules({ subcommand: 'set' }, ADMIN);
    assert.deepEqual([form.method, form.spec.title, form.spec.customId], ['modal', '伺服器規則', 'rules:edit']);
    assert.deepEqual(form.spec.fields, [{ customId: 'text', label: '規則內容', style: 'paragraph', required: true, maxLength: 1900, value: '' }]);

    const saved = await send({ kind: 'modal', name: 'rules', customId: 'rules:edit', fields: [{ customId: 'text', value: `  ${RULES}  ` }], ...ADMIN });
    assert.deepEqual([saved.content, saved.ephemeral], ['規則已更新(第 1 版)。', true]);
    assert.equal(app.services.store.read('guilds/800', 'rules').text, RULES, '頭尾空白修掉');
    const event = app.services.events.all('800')[0];   // all():新 → 舊
    assert.deepEqual([event.module, event.kind, event.title, event.detail, event.actorId], ['rules', 'rules.updated', '規則已更新(第 1 版)', `0 字 → ${RULES.length} 字`, 'admin']);

    // 再編輯:表單預填現行內容
    const again = await rules({ subcommand: 'set' }, ADMIN);
    assert.equal(again.spec.fields[0].value, RULES);
    const edited = await send({ kind: 'modal', name: 'rules', customId: 'rules:edit', fields: [{ customId: 'text', value: '' }], ...ADMIN });
    assert.equal(edited.content, '規則已清空(第 2 版)。');
    assert.equal(app.services.events.all('800')[0].detail, `${RULES.length} 字 → 0 字`);

    // 不是管理員的成員直接送出表單、超過上限:都擋下
    assert.equal((await send({ kind: 'modal', name: 'rules', customId: 'rules:edit', fields: [{ customId: 'text', value: '偷改' }], ...MEMBER })).content, '你沒有使用這項功能的權限。');
    const tooLong = await send({ kind: 'modal', name: 'rules', customId: 'rules:edit', fields: [{ customId: 'text', value: '長'.repeat(1901) }], ...ADMIN });
    assert.equal(tooLong.content, '規則最多 1900 字(目前 1901 字)');
    assert.equal(app.services.store.read('guilds/800', 'rules').text, '', '驗證失敗不寫入');
    assert.equal(platform.published.length, 0, '規則是對互動的回覆,不是另發訊息');
});

test('主控台設定頁:讀寫同一份內容,版本不符 CONFLICT,上限與事件;統計', async () => {
    const { app, env, setRules, rules } = await start();
    const spec = app.services.console.get('rules');
    assert.deepEqual(await spec.settings.get(env), { values: { text: '' }, version: 0 });
    await assert.rejects(spec.settings.set(env, { text: 'x'.repeat(1901) }), { code: 'VALIDATION' });
    await spec.settings.set(env, { text: RULES }, { version: 0 });
    await assert.rejects(spec.settings.set(env, { text: '新' }, { version: 0 }), { code: 'CONFLICT', version: 1 });
    const shown = await rules({}, MEMBER);
    assert.deepEqual([shown.content, shown.ephemeral], [RULES, false], 'Discord 端看得到主控台改過的內容');
    assert.deepEqual(await spec.stats(env), [{ label: '字數', value: RULES.length }, { label: '版本', value: 1 }]);
    const event = app.services.events.all('800')[0];   // all():新 → 舊
    assert.deepEqual([event.module, event.kind, event.detail], ['rules', 'settings.updated', `變更:規則內容 — → ${RULES.slice(0, 30)}…`], '事件留下改了什麼(過長的值截斷)');
});
