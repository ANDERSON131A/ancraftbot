// flows-feature.test.mjs — 節點流程:純邏輯(驗證規則、執行、版面、範本、匯入匯出)與插件經宿主組裝
// (新建流程、發布、/flow run 的自動完成與執行、預覽動作、每伺服器上限)

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS, MODES, PRESETS, checkFlow, draftFlow, layoutNodes, matches, packFlow, runFlow, unpackFlow } from '../src/features/flows/engine.mjs';
import { CARD, addNode, connect, disconnect, edgePath, freeSpot, freshId, nodeSummary, pathEdges, removeNode, toneOf, uniqueName, worldSize } from '../src/features/flows/editing.mjs';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakeInteraction, fakePlatform } from './_fakes.mjs';

after(cleanupApps);

const ON = '啟用中';
const BAD_NAME = '名稱必須是 1–32 字的小寫英數、底線、連字號或中文';
const flow = (extra = {}) => ({
    name: 'faq', title: '常見問答', description: '',
    nodes: [
        { id: 'start', type: 'trigger', next: 'ask' },
        { id: 'ask', type: 'condition', mode: 'contains', value: '價格', trueNext: 'price', falseNext: 'fallback' },
        { id: 'price', type: 'reply', text: '請看公告' },
        { id: 'fallback', type: 'reply', text: '請到客服詢問' }
    ], ...extra
});
const problemsOf = input => { const result = checkFlow(input); return result.ok ? [] : result.problems; };
const bare = () => PRESETS[1].build('r').nodes.map(({ x, y, ...node }) => node);

// ── 純邏輯 ───────────────────────────────────────────────────
test('驗證:合格的流程正規化後回傳;名稱、節點數、節點內容、接線、環、孤立節點的問題一次列全', () => {
    const ok = checkFlow(flow({ title: '', nodes: flow().nodes.map(node => ({ ...node, x: 10.4, y: 'x' })) }));
    assert.equal(ok.ok, true);
    assert.deepEqual([ok.flow.title, ok.flow.nodes[0], ok.flow.nodes[3].x, ok.flow.nodes[3].y, ok.flow.nodes[1]],
        ['faq', { id: 'start', type: 'trigger', next: 'ask', x: 10 }, 10, undefined, { id: 'ask', type: 'condition', mode: 'contains', value: '價格', trueNext: 'price', falseNext: 'fallback', x: 10 }],
        '沒有標題時以名稱代替;位置只留整數,條件比對文字前後的空白修掉');

    for (const name of ['FAQ', 'x'.repeat(33), '常見 問答', 'a/b', '']) assert.deepEqual(problemsOf(flow({ name })), [BAD_NAME], JSON.stringify(name));
    for (const name of ['a_b-c9', 'ヷ', '常見問答', 'f1']) assert.equal(checkFlow(flow({ name })).ok, true, `${JSON.stringify(name)} 是合法的名稱`);
    assert.deepEqual(problemsOf(flow({ title: 'x'.repeat(41), description: 'y'.repeat(201) })), ['標題最多 40 字', '說明最多 200 字']);

    const one = flow({ nodes: [{ id: 'start', type: 'trigger' }] });
    assert.deepEqual(problemsOf(one), ['節點數必須是 2–30(目前 1)', 'start:「接著」還沒接到節點'], '接線不完整時就不檢查環與孤立');
    const wide = flow({ nodes: Array.from({ length: LIMITS.nodesMax + 1 }, (_, index) => ({ id: `r${index}`, type: 'reply', text: 'x' })) });
    assert.ok(problemsOf(wide).includes('節點數必須是 2–30(目前 31)'));

    const bad = flow({ nodes: [
        { id: 'start', type: 'trigger', next: 'ask' }, { id: 'ask', type: 'condition', mode: 'maybe', trueNext: 'r1', falseNext: 'nowhere' },
        { id: 'r1', type: 'reply', text: '' }, { id: 'r1', type: 'reply', text: '重複的 id' }, { id: 'r9', type: 'shout', text: 'x' },
        { id: 'has space', type: 'reply', text: 'x' }, { id: 'long', type: 'condition', mode: 'equals', value: 'v'.repeat(201), trueNext: 'r1', falseNext: 'start' },
        { id: 'big', type: 'reply', text: 't'.repeat(1501) }
    ] });
    assert.deepEqual(problemsOf(bad), [
        'ask:比對方式不合法', 'ask:比對文字必須是 1–200 字', 'r1:回覆必須是 1–1500 字', '節點的 id 重複(r1)', 'r9:不認得的節點類型(shout)',
        '節點的 id 不合法(has space)', 'long:比對文字必須是 1–200 字', 'big:回覆必須是 1–1500 字', 'ask:「否」還沒接到節點'
    ], '依節點順序列出,接線的問題最後');

    assert.ok(problemsOf(flow({ nodes: [
        { id: 'start', type: 'trigger', next: 'ask' },
        { id: 'ask', type: 'condition', mode: 'equals', value: 'a', trueNext: 'ask', falseNext: 'r' },
        { id: 'r', type: 'reply', text: 'ok' }
    ] })).includes('流程不能有環:順著箭頭走必須能走到回覆'), '條件指回自己就是環');
    assert.deepEqual(problemsOf(flow({ nodes: [...flow().nodes, { id: 'orphan', type: 'reply', text: '沒接上' }] })),
        ['有 1 個節點沒有接進流程裡(orphan)'], '接到了不存在的節點以外的節點,孤立節點會被列出');
    const both = flow({ nodes: [
        { id: 'start', type: 'trigger', next: 'ask' }, { id: 'ask', type: 'condition', mode: 'equals', value: 'a', trueNext: 'r', falseNext: 'r' },
        { id: 'r', type: 'reply', text: 'ok' }
    ] });
    assert.equal(checkFlow(both).ok, true, '兩個分支接同一個回覆是允許的');
    assert.deepEqual(problemsOf(flow({ nodes: [{ id: 'a', type: 'trigger', next: 'r' }, { id: 'b', type: 'trigger', next: 'r' }, { id: 'r', type: 'reply', text: 'ok' }] })),
        ['必須剛好有一個「觸發」節點(目前 2 個)']);
    assert.deepEqual(problemsOf(null), [BAD_NAME, '節點數必須是 2–30(目前 0)', '必須剛好有一個「觸發」節點(目前 0 個)'], '沒有流程也只要回問題,不丟出例外');
});

test('執行:從觸發出發,條件不分大小寫地比對(包含、完全相符、開頭是),走到回覆;回傳走過的路徑', () => {
    const f = flow();
    assert.deepEqual(runFlow(f, '請問價格多少?'), { reply: '請看公告', path: ['ask', 'price'] });
    assert.deepEqual(runFlow(f, '沒有關鍵字'), { reply: '請到客服詢問', path: ['ask', 'fallback'] });
    const chain = { nodes: [
        { id: 'start', type: 'trigger', next: 'a' }, { id: 'a', type: 'condition', mode: 'starts_with', value: 'join', trueNext: 'j', falseNext: 'b' },
        { id: 'b', type: 'condition', mode: 'equals', value: 'yes', trueNext: 'y', falseNext: 'no' },
        { id: 'j', type: 'reply', text: '加入' }, { id: 'y', type: 'reply', text: '是' }, { id: 'no', type: 'reply', text: '否' }
    ] };
    assert.deepEqual([runFlow(chain, '  JOIN us').reply, runFlow(chain, ' Yes ').reply, runFlow(chain, 'nope').reply, runFlow(chain, 'JOIN').path],
        ['加入', '是', '否', ['a', 'j']], '連續的條件:走到回覆為止');
    assert.deepEqual([matches({ mode: 'equals', value: 'a' }, ' A '), matches({ mode: 'starts_with', value: 'a' }, 'ba'), matches({ mode: 'contains', value: '' }, 'x')],
        [true, false, true], '完全相符與開頭是會修掉輸入前後的空白;空的比對文字什麼都符合(驗證會擋下空的)');
    assert.deepEqual(runFlow({}, 'x'), { reply: '', path: [] }, '沒有流程:不丟出例外');
});

test('版面:橫向依離觸發幾步、縱向依深度優先(是直走、否往下);已經有位置的節點不動', () => {
    const laid = layoutNodes(bare());
    assert.deepEqual(laid.map(node => [node.id, node.x, node.y]), [
        ['start', 40, 40], ['ask-event', 320, 40], ['event', 600, 40], ['ask-join', 600, 190], ['join', 880, 190], ['fallback', 880, 340]
    ]);
    // 兩個條件共用同一個回覆(排在最遠的下游)、以及沒接進流程的節點(排在最後)
    const shared = layoutNodes([
        { id: 'start', type: 'trigger', next: 'a' }, { id: 'a', type: 'condition', mode: 'equals', value: 'x', trueNext: 'r', falseNext: 'b' },
        { id: 'b', type: 'condition', mode: 'equals', value: 'y', trueNext: 'r', falseNext: 'r2' },
        { id: 'r', type: 'reply', text: '1' }, { id: 'r2', type: 'reply', text: '2' }, { id: 'lost', type: 'reply', text: '3' }
    ]);
    assert.deepEqual(shared.map(node => [node.id, node.x, node.y]), [
        ['start', 40, 40], ['a', 320, 40], ['b', 600, 40], ['r', 880, 40], ['r2', 880, 190], ['lost', 40, 340]
    ]);
    // 兩個條件各自的第一個分支都是同一個回覆:同一欄撞位時往下挪
    const diamond = layoutNodes([
        { id: 'start', type: 'trigger', next: 'ask' }, { id: 'ask', type: 'condition', mode: 'equals', value: 'x', trueNext: 'p', falseNext: 'q' },
        { id: 'p', type: 'condition', mode: 'equals', value: 'y', trueNext: 'c', falseNext: 'c1' },
        { id: 'q', type: 'condition', mode: 'equals', value: 'z', trueNext: 'c', falseNext: 'c2' },
        { id: 'c', type: 'reply', text: '0' }, { id: 'c1', type: 'reply', text: '1' }, { id: 'c2', type: 'reply', text: '2' }
    ]);
    assert.deepEqual(diamond.map(node => [node.id, node.x, node.y]), [
        ['start', 40, 40], ['ask', 320, 40], ['p', 600, 40], ['q', 600, 190], ['c', 880, 40], ['c1', 880, 190], ['c2', 880, 340]
    ]);
    assert.equal(new Set(diamond.map(node => `${node.x},${node.y}`)).size, diamond.length, '沒有兩個節點疊在同一個位置');
    assert.deepEqual(layoutNodes([{ id: 'r', type: 'reply', text: 'x', x: 5, y: 7 }]), [{ id: 'r', type: 'reply', text: 'x', x: 5, y: 7 }], '沒有觸發節點就原樣回傳');
    const kept = layoutNodes([...bare().map(node => ({ ...node, x: 1, y: 2 }))]);
    assert.ok(kept.every(node => node.x === 1 && node.y === 2), '已經有位置的節點不動');
});

test('新流程、範本與匯入匯出', () => {
    const draft = draftFlow(' 新流程 ', { title: '標題', description: '說明' });
    assert.deepEqual([draft.name, draft.title, draft.description, draft.nodes, checkFlow(draft).ok],
        ['新流程', '標題', '說明', [{ id: 'start', type: 'trigger', next: 'reply-1', x: 40, y: 40 }, { id: 'reply-1', type: 'reply', text: '在這裡輸入回覆的內容', x: 320, y: 40 }], true],
        '新流程從「觸發 → 回覆」開始,而且是合格的');
    assert.deepEqual(PRESETS.map(preset => preset.id), ['faq', 'router']);
    for (const preset of PRESETS) {
        const built = preset.build(`preset-${preset.id}`);
        assert.equal(checkFlow(built).ok, true, preset.label);
        assert.deepEqual([built.name, built.nodes.length, built.nodes[1].type], [`preset-${preset.id}`, preset.id === 'faq' ? 4 : 6, 'condition']);
        assert.ok(built.nodes.every(node => Number.isFinite(node.x) && Number.isFinite(node.y)), '範本的節點都排好了位置');
    }
    assert.equal(runFlow(PRESETS[0].build('p'), '價格怎麼算').reply, '價目表請看 #公告。');
    assert.equal(runFlow(PRESETS[1].build('p'), '我想加入').reply, '加入的方法:先看 #新手教學。');
    assert.equal(runFlow(PRESETS[1].build('p'), '有活動嗎').reply, '最近的活動在 #活動公告。');

    const packed = packFlow(flow());
    assert.deepEqual([packed.format, packed.version, packed.name, packed.title, packed.description, packed.nodes.length], ['anc-flow', 1, 'faq', '常見問答', '', 4]);
    assert.equal(unpackFlow(JSON.stringify(packed)).ok, true);
    assert.equal(unpackFlow(JSON.stringify(flow()), { name: 'renamed' }).flow.name, 'renamed', '沒有包裝的流程物件也收;名稱可以改');
    assert.deepEqual([unpackFlow('not json').problems, unpackFlow('{"format":"other"}').problems, unpackFlow('{"name":"x"}').problems, unpackFlow('[1,2]').problems],
        [['不是合法的 JSON'], ['不認得的格式(other)'], ['裡面沒有流程(需要 name 與 nodes)'], ['裡面沒有流程(需要 name 與 nodes)']]);
    assert.deepEqual(unpackFlow(JSON.stringify({ ...packed, nodes: [{ id: 'a', type: 'trigger' }] })).problems.slice(0, 1), ['節點數必須是 2–30(目前 1)'], '匯入的內容同樣要驗證');
    assert.deepEqual(MODES.map(mode => mode.value), ['contains', 'equals', 'starts_with']);
});

test('編輯操作:新增與刪除節點、接線與拆線、預覽走的連線、連線的幾何、畫布大小、取名', () => {
    const draft = draftFlow('demo');
    const { nodes } = draft;
    const ask = addNode(draft, 'condition', { x: 300.4, y: 60.6 });
    assert.deepEqual([ask, freshId(nodes, 'condition'), freshId(nodes, 'reply')], [
        { id: 'condition-1', type: 'condition', mode: 'contains', value: '', trueNext: null, falseNext: null, x: 300, y: 61 }, 'condition-2', 'reply-2'
    ]);
    assert.deepEqual(problemsOf(draft), ['condition-1:比對文字必須是 1–200 字', 'condition-1:「是」還沒接到節點', 'condition-1:「否」還沒接到節點'], '新節點還沒接上:問題指得到它');
    assert.throws(() => addNode(draft, 'trigger', { x: 0, y: 0 }), /只能新增條件與回覆節點/);
    const full = draftFlow('full');
    while (full.nodes.length < LIMITS.nodesMax) addNode(full, 'reply', { x: 0, y: 0 });
    assert.throws(() => addNode(full, 'reply', { x: 0, y: 0 }), /每個流程最多 30 個節點/);

    // 接線:把觸發改接條件,條件的兩個分支接原本的回覆與一個新回覆
    assert.equal(connect(draft, 'start', 'next', 'condition-1'), null);
    assert.equal(connect(draft, 'condition-1', 'trueNext', 'reply-1'), null);
    const extra = addNode(draft, 'reply', { x: 560, y: 160 });
    assert.equal(connect(draft, 'condition-1', 'falseNext', extra.id), null);
    ask.value = '價格'; extra.text = '請到客服詢問';
    assert.equal(checkFlow(draft).ok, true, '接好以後是合格的流程');
    assert.deepEqual([connect(draft, 'condition-1', 'trueNext', 'condition-1'), connect(draft, 'start', 'next', 'nowhere'), connect(draft, 'reply-1', 'next', 'start'), connect(draft, 'start', 'next', 'condition-1')],
        ['節點不能接回自己', '這條線接不上', '這條線接不上', null], '不能接回自己、目標要存在、回覆沒有出口');

    // 預覽走的連線
    assert.deepEqual([pathEdges(nodes, '價格多少'), pathEdges(nodes, '你好')], [['start.next', 'condition-1.trueNext'], ['start.next', 'condition-1.falseNext']]);
    assert.deepEqual(pathEdges([{ id: 'start', type: 'trigger', next: 'condition-1' }, ask], '你好'), ['start.next', 'condition-1.falseNext'], '線斷了就走到斷掉為止');
    assert.deepEqual(pathEdges([], 'x'), []);

    // 拆線與刪除:接到被刪節點的線一併拆掉;觸發不能刪
    assert.deepEqual([disconnect(draft, 'condition-1', 'falseNext'), disconnect(draft, 'condition-1', 'falseNext'), disconnect(draft, 'start', 'trueNext')],
        [true, false, false]);
    connect(draft, 'condition-1', 'falseNext', extra.id);
    assert.equal(removeNode(draft, extra.id).id, extra.id);
    assert.deepEqual([nodes.length, ask.falseNext, removeNode(draft, 'start'), removeNode(draft, 'nope'), checkFlow(draft).ok],
        [3, null, null, null, false], '拆掉以後「否」就斷了');
    assert.equal(removeNode({ nodes: [{ id: 'a', type: 'condition', trueNext: 'b', falseNext: 'b' }, { id: 'b', type: 'reply' }] }, 'b').id, 'b');

    assert.deepEqual([nodeSummary(nodes[0]), nodeSummary({ ...ask, value: ' 價格 ' }), nodeSummary({ ...ask, value: '' }), nodeSummary({ type: 'reply', text: '' }), nodeSummary({ type: 'reply', text: '你好' })],
        ['成員執行 /flow run 時從這裡開始', '包含「價格」', '包含「…」', '(還沒有內容)', '你好']);
    assert.deepEqual([toneOf('next'), toneOf('trueNext'), toneOf('falseNext'), toneOf('x')], ['trigger', 'true', 'false', '']);
    assert.deepEqual([edgePath(100, 50, 400, 50), edgePath(400, 50, 100, 250), edgePath(100.6, 50.2, 196, 50)],
        ['M 100 50 C 250 50, 250 50, 400 50', 'M 400 50 C 550 50, -50 250, 100 250', 'M 101 50 C 149 50, 148 50, 196 50'], '彎度至少 48;座標取整數');
    assert.deepEqual([worldSize(nodes), worldSize(nodes, { width: 900, height: 600 }), worldSize([], { width: 900, height: 600 })],
        [{ width: 320 + CARD.width + CARD.margin, height: 61 + CARD.height + CARD.margin }, { width: 900, height: 600 }, { width: 900, height: 600 }]);
    const spot = freeSpot([{ x: 300, y: 40 }, { x: 328, y: 68 }], 300, 40);
    assert.deepEqual([spot, freeSpot([{ x: 300, y: 40 }], 900, 700), freeSpot([], 10, 10)], [{ x: 380, y: 280 }, { x: 900, y: 700 }, { x: 10, y: 10 }], '會壓到別的卡片就往右下挪');
    assert.deepEqual([uniqueName('faq', []), uniqueName('faq', ['faq']), uniqueName('faq', ['FAQ', 'faq-2']), uniqueName('', ['flow']), uniqueName('路由', ['路由'])],
        ['faq', 'faq-2', 'faq-3', 'flow-2', '路由-2']);
});

test('編輯器的頁面腳本:在 Node 裡也載入得起來(頂層不碰 DOM),對外是 mount 與 unmount', async () => {
    const editor = await import('../src/features/flows/editor.js');
    assert.deepEqual([typeof editor.mount, typeof editor.unmount], ['function', 'function']);
    assert.ok(editor.mount.length >= 2, 'mount(panel, 工具)');
});

// ── 經宿主組裝 ────────────────────────────────────────────────
const MEMBER = { userId: 'mika', roles: ['203'] };
async function start() {
    const platform = fakePlatform();
    const app = await bootApp(platform, {}, { realFeatures: ['flows'] });
    const send = async props => {
        await app.discord.onInteraction(fakeInteraction(props));
        await settle(app.kernel);
        return platform.interactions.filter(call => call.method !== 'deferUpdate').at(-1) ?? null;
    };
    const spec = app.services.console.get('flows');
    const env = { guildId: '800', actorId: 'console' };
    const publish = async input => {
        const { record } = await spec.records.save(env, input);
        await spec.records.transition(env, record.id, ON);
        return record;
    };
    return { app, platform, send, spec, env, publish };
}
const run = (send, args, who = MEMBER) => send({ name: 'flow', subcommand: 'run', args, ...who });

test('插件載入:一個閘門、/flow 指令;管理頁的規格', async () => {
    const { app, platform, spec } = await start();
    const plugin = app.kernel.plugins.list().find(item => item.id === 'flows');
    assert.deepEqual([plugin.gates.length, plugin.endpoints.length], [1, 0]);
    assert.deepEqual(platform.registered.at(-1).snapshot.global.map(command => command.name), ['flow']);
    assert.deepEqual([spec.records.name, spec.records.statuses, spec.records.transitions.map(step => step.label)], ['流程', ['草稿', ON, '已停用'], ['發布', '停用', '重新發布', '收回']]);
    assert.deepEqual([spec.custom.script, spec.custom.tab, spec.records.fields.map(field => field.key)], ['/features/flows/editor.js', '編輯器', ['name', 'title', 'description']]);
});

test('新建的流程從「觸發 → 回覆」開始;編輯器送來的節點經同一套驗證;名稱不能重複', async () => {
    const { spec, env } = await start();
    const { record } = await spec.records.save(env, { name: 'welcome', title: '歡迎', description: '' });
    assert.deepEqual([record.status, record.title, record.nodes.map(node => [node.id, node.type]), record.nodes[0].next], ['草稿', '歡迎', [['start', 'trigger'], ['reply-1', 'reply']], 'reply-1']);

    // 只改標題(管理頁的表單):節點留著
    const renamed = await spec.records.save(env, { id: record.id, name: 'welcome', title: '歡迎新成員', description: '第一句話' }, { version: record.version });
    assert.deepEqual([renamed.record.title, renamed.record.description, renamed.record.nodes.length], ['歡迎新成員', '第一句話', 4 - 2]);

    // 編輯器儲存:帶著節點。不合格的節點:問題一次列全、不寫入
    const broken = { id: record.id, name: 'welcome', title: '歡迎', description: '', nodes: [
        { id: 'start', type: 'trigger', next: 'ask' }, { id: 'ask', type: 'condition', mode: 'contains', value: '', trueNext: 'start', falseNext: 'nowhere' }
    ] };
    await assert.rejects(spec.records.save(env, broken, { version: renamed.record.version }), {
        code: 'VALIDATION', message: 'ask:比對文字必須是 1–200 字;ask:「否」還沒接到節點'
    });
    assert.equal((await spec.records.list(env)).records[0].nodes.length, 2, '驗證失敗不寫入');
    await spec.records.save(env, { ...flow({ name: 'welcome' }), id: record.id }, { version: renamed.record.version });
    assert.equal((await spec.records.list(env)).records[0].nodes.length, 4);

    await assert.rejects(spec.records.save(env, { name: 'welcome', title: '' }), { code: 'VALIDATION', message: '已經有一個叫「welcome」的流程' });
    await assert.rejects(spec.records.save(env, { name: 'Bad Name' }), { code: 'VALIDATION', message: BAD_NAME });
    // 版本不符(編輯器開著的期間,管理頁改過同一筆):不覆蓋別人的修改
    await assert.rejects(spec.records.save(env, { ...flow({ name: 'welcome' }), id: record.id }, { version: renamed.record.version }), { code: 'CONFLICT' });
    assert.equal((await spec.records.list(env)).records.length, 1, '新的流程一律存成新記錄:重名擋下、版本不符也擋下');
});

test('/flow run:自動完成只列啟用中的流程;執行結果公開;停用或不存在就說找不到', async () => {
    const { app, send, spec, env, publish } = await start();
    await publish(flow());
    await publish(flow({ name: 'other', title: '其他', nodes: PRESETS[1].build('other').nodes }));
    const draft = await spec.records.save(env, { name: 'draft-flow', title: '草稿流程' });
    const choices = await send({ kind: 'autocomplete', name: 'flow', subcommand: 'run', args: { name: '問' }, focused: 'name', ...MEMBER });
    assert.deepEqual(choices.choices, [{ name: '常見問答', value: 'faq' }], '以名稱或標題比對正在輸入的文字;值是名稱');
    const all = await send({ kind: 'autocomplete', name: 'flow', subcommand: 'run', args: { name: '' }, focused: 'name', ...MEMBER });
    assert.deepEqual([all.choices.map(choice => choice.value), all.method], [['faq', 'other'], 'choices'], '草稿不出現');

    const reply = await run(send, { name: 'faq', input: '價格怎麼算' });
    assert.deepEqual([reply.method, reply.content, reply.ephemeral], ['reply', '請看公告', false], '/flow run 是公開的');
    assert.equal((await run(send, { name: 'faq', input: '你好' })).content, '請到客服詢問');
    assert.equal((await run(send, { name: 'other', input: '我想加入' })).content, '加入的方法:先看 #新手教學。');

    assert.equal((await run(send, { name: 'draft-flow', input: 'x' })).content, '找不到這個流程(可能已經停用)。', '草稿還不能執行');
    await spec.records.transition(env, draft.record.id, ON);
    assert.equal((await run(send, { name: 'draft-flow', input: 'x' })).content, '在這裡輸入回覆的內容');
    await spec.records.transition(env, draft.record.id, '已停用');
    const gone = await run(send, { name: 'draft-flow', input: 'x' });
    assert.deepEqual([gone.content, gone.ephemeral], ['找不到這個流程(可能已經停用)。', true], '找不到的回覆只有執行者看得到');
    assert.equal((await run(send, { name: 'nope', input: 'x' })).content, '找不到這個流程(可能已經停用)。');
    assert.equal((await run(send, { name: 'faq', input: 'x' }, { userId: 'u9', roles: [] })).content, '請到客服詢問', '任何成員都能執行');
    assert.equal(app.services.events.query('800', { module: 'flows' }).events.length, 7, '執行不記事件;建立與狀態變化才記');
    assert.deepEqual(app.services.events.query('800', { module: 'flows' }).events.map(event => [event.kind, event.title]),
        [['record.status', '流程:草稿流程 → 已停用'], ['record.status', '流程:草稿流程 → 啟用中'], ['record.created', '流程:草稿流程'], ['record.status', '流程:其他 → 啟用中'], ['record.created', '流程:其他'],
            ['record.status', '流程:常見問答 → 啟用中'], ['record.created', '流程:常見問答']], '事件以記錄的標題呈現');
});

test('預覽動作(不送出)與每伺服器 100 個啟用中流程的上限', async () => {
    const { app, platform, spec, env, publish } = await start();
    await publish(flow());
    assert.deepEqual(await spec.actions.preview.run(env, { name: 'faq', input: '價格' }), { message: '回覆:請看公告', reply: '請看公告', path: ['ask', 'price'] });
    await assert.rejects(async () => spec.actions.preview.run(env, { name: 'nope', input: 'x' }), { code: 'NOT_FOUND' });
    assert.deepEqual([platform.published.length, platform.interactions.length, platform.sent.length], [0, 0, 0], '預覽不碰任何平台動作');

    for (let index = 1; index < LIMITS.perGuild; index++) await publish(flow({ name: `f-${index}` }));
    assert.equal((await spec.records.list(env, { limit: 100 })).records.filter(record => record.status === ON).length, LIMITS.perGuild);
    const extra = await spec.records.save(env, { name: 'one-too-many' });
    await assert.rejects(spec.records.transition(env, extra.record.id, ON), { code: 'VALIDATION', message: '每個伺服器最多 100 個啟用中的流程' });
    assert.equal((await spec.records.list(env, { status: '草稿' })).records.length, 1, '上限擋下後還是草稿');
});
