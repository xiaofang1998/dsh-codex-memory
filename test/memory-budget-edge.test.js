// Node 24.4+ 运行 node --test test/memory-budget-edge.test.js
// 回归来源：Codex 联合复核新增边界用例，外加批次边界、失败/取消、冲突策略与阶段二版本回归。
// 仅使用临时目录、虚构样本与模拟模型。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { normalizeConfig } from '../src/config.js'
import { Ledger } from '../src/ledger.js'
import { MemoryEngine } from '../src/engine.js'
import { addItem, injectText, updateItem } from '../src/store.js'
import { projectId, sha } from '../src/pathing.js'
import { user, assistant, session } from './helpers.js'

const empty = JSON.stringify({ summary: '', items: [] })
const review = JSON.stringify({ summary: '', create: [], update: [], delete: [] })

function init(t, opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-edge-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const root = tmp, s = session(root), scope = 'project:' + projectId(s.header).id
  const config = normalizeConfig({ memories_root: root, profile: 'audit', min_session_messages: 2, consolidate_cooldown_hours: 0, ...opts })
  const ledger = new Ledger({ root: path.join(root, 'profiles', 'audit'), config })
  const calls = []
  const e = new MemoryEngine({ ledger, config, profile: 'audit', mockModel: async req => {
    calls.push(req)
    return req.phase === 'phase1' ? empty : review
  } })
  t.after(async () => { e.stop(); await ledger.tail })
  const w = e.attach(s)
  function pair(seq, text, answer = 'OK') {
    e.ingest(s, user(seq, text), { schedule: false })
    e.ingest(s, assistant(seq + 1, answer), { schedule: false })
  }
  const put = (state, content, more = {}) => addItem(state, { type: 'fact', scope, content, ...more }, config, Date.now())
  const auto = (state, content, key = 'theme') => {
    const item = put(state, content, { key, sourceKind: 'transcript', via: 'extraction', confidence: .9 })
    item.needsVerification = true
    return item
  }
  const pending = (state, ids) => state.pending.push({ id: 'batch', scope, itemIds: ids, sessionId: s.id, createdAt: 1, force: false })
  return { root, scope, s, config, ledger, e, w, pair, put, auto, pending, calls }
}

test('达到默认四条消息，首轮较长时同次空闲仍需提取后续偏好', async t => {
  const h = init(t, { min_session_messages: 4, min_idle_minutes: 0 })
  h.pair(0, 'first question', 'long '.repeat(1500))
  h.pair(2, 'late preference marker', 'OK')
  await h.e.drain()
  await new Promise(resolve => setTimeout(resolve, 120))
  await h.e.drain()
  const flow = h.calls.filter(x => x.phase === 'phase1')
  t.diagnostic(JSON.stringify({ calls: h.calls.length, phase1: flow.length, remainingEvents: h.w.events.size }))
  assert.ok(flow.some(x => x.input.includes('late preference marker')))
  assert.equal(flow.length, 2)
  assert.equal(h.w.events.size, 0)
})

test('已开始批次按快照边界续跑，后到消息作为新批次重新判断阈值', async t => {
  const h = init(t, { min_session_messages: 4, min_idle_minutes: 0, max_model_input_chars: 512 })
  h.pair(0, 'first question', 'long '.repeat(500))
  h.pair(2, 'late preference marker')
  let injected = false
  h.e.mockModel = async req => {
    h.calls.push(req)
    if (req.phase === 'phase1' && !injected) { injected = true; h.pair(4, 'new batch marker') }
    return req.phase === 'phase1' ? empty : review
  }
  await h.e.drain()
  const flow = h.calls.filter(x => x.phase === 'phase1')
  assert.equal(flow.length, 2)
  assert.ok(flow.some(x => x.input.includes('late preference marker')))
  assert.ok(flow.every(x => !x.input.includes('new batch marker')))
  assert.deepEqual([...h.w.events.keys()], [4, 5])
  h.pair(6, 'another new marker')
  await h.e.drain()
  const later = h.calls.filter(x => x.phase === 'phase1').slice(2)
  assert.equal(later.length, 1)
  assert.ok(later[0].input.includes('new batch marker') && later[0].input.includes('another new marker'))
  assert.equal(h.w.events.size, 0)
})

test('阶段一失败时停止自动续跑并保留暂存，再次 drain 继续同一快照', async t => {
  const h = init(t, { min_session_messages: 4, min_idle_minutes: 0, max_model_input_chars: 512, max_retries: 0 })
  h.pair(0, 'first question', 'long '.repeat(500))
  h.pair(2, 'late preference marker')
  let fail = true
  h.e.mockModel = async req => {
    h.calls.push(req)
    if (req.phase === 'phase1' && fail) throw new Error('temporary outage')
    return req.phase === 'phase1' ? empty : review
  }
  await h.e.drain()
  assert.equal(h.calls.filter(x => x.phase === 'phase1').length, 1)
  assert.equal(h.w.events.size, 4)
  assert.ok(h.ledger.snapshotSync().stats.failures.phase1.model_failed >= 1)
  fail = false
  await h.e.drain()
  const flow = h.calls.filter(x => x.phase === 'phase1')
  assert.equal(flow.length, 3)
  assert.ok(flow.slice(1).some(x => x.input.includes('late preference marker')))
  assert.equal(h.w.events.size, 0)
})

test('停止引擎会取消进行中的阶段一，不再发起后续请求', async t => {
  const h = init(t, { min_session_messages: 4, min_idle_minutes: 0, max_model_input_chars: 512, max_retries: 0 })
  h.pair(0, 'first question', 'long '.repeat(500))
  h.pair(2, 'late preference marker')
  let entered
  const started = new Promise(resolve => { entered = resolve })
  h.e.mockModel = async req => {
    h.calls.push(req)
    if (req.phase === 'phase1') { entered(); await new Promise(() => {}) }
    return req.phase === 'phase1' ? empty : review
  }
  const running = h.e.drain()
  await started
  h.e.stop()
  await running
  assert.equal(h.calls.filter(x => x.phase === 'phase1').length, 1)
  assert.equal(h.w.events.size, 4)
})

test('Stage 2 只改正文也视为已确认，只写一次版本并立即可注入', async t => {
  const h = init(t, { consolidate_every: 1 })
  let item
  await h.ledger.transact(st => { item = h.auto(st, 'Prefer teal'); h.pending(st, [item.id]) })
  h.e.mockModel = async req => {
    h.calls.push(req)
    return JSON.stringify({ summary: '', create: [], update: [{ id: item.id, version: item.version, content: 'Prefer teal themes' }], delete: [] })
  }
  await h.e.consolidateScopes()
  const st = h.ledger.snapshotSync()
  const cur = st.items.find(i => i.id === item.id)
  assert.equal(cur.content, 'Prefer teal themes')
  assert.equal(cur.needsVerification, undefined)
  assert.equal(cur.version, 2)
  assert.equal(st.pending.length, 0)
  assert.ok(injectText(st, h.config, h.scope).includes('Prefer teal themes'))
})

test('Stage 2 显式保留 needsVerification=true 时不注入，之后确认再注入', async t => {
  const h = init(t, { consolidate_every: 1 })
  let item
  await h.ledger.transact(st => { item = h.auto(st, 'Tentative preference'); h.pending(st, [item.id]) })
  let current = item
  h.e.mockModel = async req => {
    h.calls.push(req)
    return JSON.stringify({ summary: '', create: [], update: [{ id: current.id, version: current.version, content: 'Tentative preference v2', needsVerification: true }], delete: [] })
  }
  await h.e.consolidateScopes()
  let st = h.ledger.snapshotSync()
  let cur = st.items.find(i => i.id === item.id)
  assert.equal(cur.content, 'Tentative preference v2')
  assert.equal(cur.needsVerification, true)
  assert.equal(cur.version, 2)
  assert.ok(!injectText(st, h.config, h.scope).includes('Tentative preference'))
  await h.ledger.transact(s => { h.pending(s, [item.id]); s.stats.lastConsolidateAt = new Date(0).toISOString() })
  current = cur
  h.e.mockModel = async req => {
    h.calls.push(req)
    return JSON.stringify({ summary: '', create: [], update: [{ id: current.id, version: current.version, content: 'Tentative preference confirmed' }], delete: [] })
  }
  await h.e.consolidateScopes()
  st = h.ledger.snapshotSync()
  cur = st.items.find(i => i.id === item.id)
  assert.equal(cur.content, 'Tentative preference confirmed')
  assert.equal(cur.needsVerification, undefined)
  assert.equal(cur.version, 3)
  assert.ok(injectText(st, h.config, h.scope).includes('Tentative preference confirmed'))
})

test('等待整理的候选重复出现时保留旧待办并提交同批新事实', async t => {
  const h = init(t, { consolidate_every: 3, consolidate_cooldown_hours: 6 })
  let old
  await h.ledger.transact(st => {
    old = h.put(st, 'old preference', { key: 'prefs/theme', sourceKind: 'transcript', via: 'extraction', confidence: .9 })
    old.needsVerification = true
    h.pending(st, [old.id])
    st.pending[0].createdAt = Date.now()
    st.stats.lastConsolidateAt = new Date().toISOString()
  })
  h.e.mockModel = async req => {
    h.calls.push(req)
    return req.phase === 'phase2' ? review : JSON.stringify({ summary: '', items: [
      { type: 'fact', content: 'old preference', key: 'prefs/theme', confidence: .9, sourceSeqs: [0] },
      { type: 'fact', content: 'new workspace fact', key: 'workspace/another', confidence: .9, sourceSeqs: [0] },
    ] })
  }
  h.pair(0, 'old preference and new workspace fact')
  await h.e.phase1Job(h.w)
  const st = h.ledger.snapshotSync()
  const kept = st.items.find(i => i.id === old.id)
  t.diagnostic(JSON.stringify({ error: st.sessions[h.s.id]?.lastError, items: st.items.map(x => x.content) }))
  assert.equal(st.sessions[h.s.id]?.lastError, null)
  assert.equal(kept.content, 'old preference')
  assert.equal(kept.version, 1)
  assert.equal(kept.needsVerification, true)
  assert.ok(st.pending.some(p => p.itemIds.includes(old.id)))
  assert.ok(st.items.some(x => x.content === 'new workspace fact'))
  assert.equal(h.w.events.size, 0)
})

test('同键新陈述替换未确认候选，显式与用户修改受保护且同批继续', async t => {
  const h = init(t, { consolidate_every: 3, consolidate_cooldown_hours: 6 })
  let old, manual, edited
  await h.ledger.transact(st => {
    old = h.put(st, 'old preference', { key: 'prefs/theme', sourceKind: 'transcript', via: 'extraction', confidence: .9 })
    old.needsVerification = true
    h.pending(st, [old.id])
    manual = h.put(st, 'manual rule', { key: 'prefs/manual', sourceKind: 'explicit' })
    edited = h.put(st, 'auto before edit', { key: 'prefs/edited', sourceKind: 'transcript', via: 'extraction', confidence: .9 })
    updateItem(st, edited.id, { content: 'user edited rule' }, h.config, Date.now(), { scope: h.scope })
    st.stats.lastConsolidateAt = new Date().toISOString()
  })
  h.e.mockModel = async req => {
    h.calls.push(req)
    return req.phase === 'phase2' ? review : JSON.stringify({ summary: '', items: [
      { type: 'fact', content: 'newer preference', key: 'prefs/theme', confidence: .9, sourceSeqs: [0] },
      { type: 'fact', content: 'rewritten manual', key: 'prefs/manual', confidence: .9, sourceSeqs: [0] },
      { type: 'fact', content: 'rewritten user edit', key: 'prefs/edited', confidence: .9, sourceSeqs: [0] },
      { type: 'fact', content: 'another fact', key: 'workspace/fact', confidence: .9, sourceSeqs: [0] },
    ] })
  }
  h.pair(0, 'newer preference and another fact')
  await h.e.phase1Job(h.w)
  const st = h.ledger.snapshotSync()
  assert.equal(st.sessions[h.s.id]?.lastError, null)
  assert.equal(st.items.find(i => i.id === old.id).content, 'newer preference')
  assert.equal(st.items.find(i => i.id === old.id).version, 2)
  assert.ok(st.pending.some(p => p.itemIds.includes(old.id)))
  assert.equal(st.items.find(i => i.id === manual.id).content, 'manual rule')
  assert.equal(st.items.find(i => i.id === manual.id).version, 1)
  assert.equal(st.items.find(i => i.id === edited.id).content, 'user edited rule')
  assert.equal(st.items.find(i => i.id === edited.id).version, 2)
  assert.ok(st.items.some(x => x.content === 'another fact'))
  assert.equal(h.e.lastPhase1.dropped.filter(x => x === 'pending_verification_conflict').length, 0)
  assert.equal(h.e.lastPhase1.dropped.filter(x => x === 'explicit_priority').length, 2)
})
test('待确认偏好被同键纠正后保留最新陈述与当前来源并最终召回新偏好', async t => {
  const h = init(t, { min_session_messages: 4 })
  h.pair(0, 'Use npm', 'x'.repeat(7500))
  h.pair(2, 'Correction: use pnpm instead')
  const phase2Inputs = []
  h.e.mockModel = async req => {
    h.calls.push(req)
    if (req.phase === 'phase2') { phase2Inputs.push(req.input); return review }
    const latest = req.input.includes('Correction')
    return JSON.stringify({ summary: '', items: [{ type: 'preference', key: 'package-manager', content: latest ? 'Use pnpm' : 'Use npm', confidence: .94, sourceSeqs: [latest ? 2 : 0] }] })
  }
  await h.e.drain()
  const st = h.ledger.snapshotSync()
  const item = st.items.find(i => i.key === 'package-manager')
  const prompt = injectText(st, h.config, h.scope)
  assert.equal(item.content, 'Use pnpm')
  assert.deepEqual(item.events.map(event => event.seq), [2])
  assert.ok(item.events[0].redacted.includes('pnpm'))
  assert.equal(item.needsVerification, undefined)
  assert.ok(phase2Inputs.some(input => input.includes('Use pnpm')))
  assert.ok(prompt.includes('Use pnpm') && !prompt.includes('Use npm'))
  assert.equal(st.pending.length, 0)
})
for (const reversed of [false, true]) {
  test(`同批同键候选按来源序号选择最新${reversed ? '（逆序）' : ''}并保留独立事实`, async t => {
    const h = init(t, { min_session_messages: 4 })
    h.pair(0, 'Use npm')
    h.pair(2, 'Correction: use pnpm instead. Uses TypeScript.')
    const phase2Inputs = []
    h.e.mockModel = async req => {
      h.calls.push(req)
      if (req.phase === 'phase2') { phase2Inputs.push(req.input); return review }
      const items = [
        { type: 'preference', key: 'package-manager', content: 'Use npm', confidence: .94, sourceSeqs: [0] },
        { type: 'preference', key: 'package-manager', content: 'Use pnpm', confidence: .94, sourceSeqs: [2] },
        { type: 'fact', key: 'ts', content: 'Uses TypeScript', confidence: .93, sourceSeqs: [2] },
      ]
      if (reversed) items.reverse()
      return JSON.stringify({ summary: '', items })
    }
    await h.e.drain()
    const st = h.ledger.snapshotSync()
    const prompt = injectText(st, h.config, h.scope)
    const manager = st.items.filter(item => item.key === 'package-manager')
    const fact = st.items.find(item => item.key === 'ts')
    assert.equal(st.sessions[h.s.id]?.lastError, null)
    assert.deepEqual(manager.map(item => item.content), ['Use pnpm'])
    assert.deepEqual(manager[0].events.map(event => event.seq), [2])
    assert.ok(manager[0].events[0].redacted.includes('pnpm'))
    assert.equal(fact?.content, 'Uses TypeScript')
    assert.ok(prompt.includes('Use pnpm') && !prompt.includes('Use npm') && prompt.includes('Uses TypeScript'))
    assert.ok(phase2Inputs.some(input => input.includes('Use pnpm') && !input.includes('Use npm') && input.includes('Uses TypeScript')))
  })
}
test('同批同键无法判定先后时跳过冲突组并保留独立事实', async t => {
  const h = init(t, { min_session_messages: 2 })
  h.pair(0, 'Use npm or pnpm? Uses TypeScript.')
  h.e.mockModel = async req => {
    if (req.phase === 'phase2') return review
    return JSON.stringify({ summary: '', items: [
      { type: 'preference', key: 'package-manager', content: 'Use npm', confidence: .94, sourceSeqs: [0] },
      { type: 'preference', key: 'package-manager', content: 'Use pnpm', confidence: .94, sourceSeqs: [0] },
      { type: 'fact', key: 'ts', content: 'Uses TypeScript', confidence: .93, sourceSeqs: [0] },
    ] })
  }
  await h.e.drain()
  const st = h.ledger.snapshotSync()
  assert.equal(st.sessions[h.s.id]?.lastError, null)
  assert.equal(st.items.some(item => item.key === 'package-manager'), false)
  assert.ok(st.items.some(item => item.key === 'ts' && item.content === 'Uses TypeScript'))
  assert.ok(h.e.lastPhase1.dropped.includes('ambiguous_same_batch_key_conflict'))
})
test('已复核记忆跨会话自动更新时同步正文、当前证据和来源会话', async t => {
  const h = init(t, { min_session_messages: 2 })
  h.pair(0, 'Use npm')
  h.e.mockModel = async req => req.phase === 'phase2' ? review : JSON.stringify({ summary: '', items: [{ type: 'preference', key: 'package-manager', content: 'Use npm', confidence: .94, sourceSeqs: [0] }] })
  await h.e.drain()
  let st = h.ledger.snapshotSync()
  let item = st.items.find(entry => entry.key === 'package-manager')
  assert.equal(item.content, 'Use npm')
  assert.equal(item.needsVerification, undefined)
  assert.equal(item.originSession, sha(h.s.id, 24))
  const second = session(h.root, 'session-second')
  h.e.attach(second)
  h.e.ingest(second, user(10, 'Correction: use pnpm instead'), { schedule: false })
  h.e.ingest(second, assistant(11, 'OK'), { schedule: false })
  h.e.mockModel = async req => req.phase === 'phase2' ? review : JSON.stringify({ summary: '', items: [{ type: 'preference', key: 'package-manager', content: 'Use pnpm', confidence: .94, sourceSeqs: [10] }] })
  await h.e.drain()
  st = h.ledger.snapshotSync()
  item = st.items.find(entry => entry.key === 'package-manager')
  const prompt = injectText(st, h.config, h.scope)
  assert.equal(item.content, 'Use pnpm')
  assert.deepEqual(item.events.map(event => event.seq), [10])
  assert.ok(item.events[0].redacted.includes('pnpm'))
  assert.equal(item.originSession, sha(second.id, 24))
  assert.ok(prompt.includes('Use pnpm') && !prompt.includes('Use npm'))
})
test('一个项目找不到整理模型时保留其待办并继续处理其他项目', async t => {
  const h = init(t, { phase2_model: '' })
  h.e.mockModel = null
  h.e.agents = () => [{ id: 'active', model: { current: () => ({ provider: 'mock', model: 'local' }) } }]
  const routes = [], requests = []
  h.e.callModel = async (route, _system, input) => { routes.push(route); requests.push(input); return review }
  const other = 'project:' + 'b'.repeat(24)
  await h.ledger.transact(st => {
    for (const [scope, id] of [[h.scope, 'closed'], [other, 'active']]) {
      const note = h.put(st, 'item ' + id, { scope, sourceKind: 'transcript', confidence: .99 })
      note.needsVerification = true
      st.pending.push({ id: 'batch-' + id, scope, itemIds: [note.id], sessionId: id, createdAt: 1, force: false })
    }
  })
  await h.e.drain()
  const st = h.ledger.snapshotSync()
  assert.ok(!requests.some(input => input.includes('item closed')))
  assert.ok(requests.some(input => input.includes('item active')))
  assert.deepEqual(routes.map(route => route.provider + '/' + route.model), ['mock/local'])
  assert.deepEqual(st.pending.map(pending => pending.sessionId), ['closed'])
  assert.equal(st.stats.failed.model_unavailable, 1)
})
test('一个项目整理模型调用失败时不阻塞其他项目且本轮不循环重试', async t => {
  const h = init(t, { max_retries: 0 })
  const other = 'project:' + 'c'.repeat(24)
  await h.ledger.transact(st => {
    for (const [scope, id] of [[h.scope, 'failing'], [other, 'healthy']]) {
      const note = h.put(st, 'item ' + id, { scope, sourceKind: 'transcript', confidence: .99 })
      note.needsVerification = true
      st.pending.push({ id: 'batch-' + id, scope, itemIds: [note.id], sessionId: id, createdAt: 1, force: false })
    }
  })
  const requests = []
  h.e.mockModel = async req => {
    if (req.phase === 'phase2') { requests.push(req.input); if (req.input.includes('item failing')) throw new Error('temporary outage'); return review }
    return empty
  }
  await h.e.drain()
  const st = h.ledger.snapshotSync()
  assert.ok(requests.some(input => input.includes('item healthy')))
  assert.ok(st.pending.some(pending => pending.sessionId === 'failing'))
  assert.ok(!st.pending.some(pending => pending.sessionId === 'healthy'))
  assert.equal(st.stats.failures.phase2.model_failed, 1)
})
test('一个项目候选过大时不阻塞其他项目并保留其待办', async t => {
  const h = init(t, { max_model_input_chars: 8000, max_item_chars: 20000 })
  const other = 'project:' + 'd'.repeat(24)
  await h.ledger.transact(st => {
    for (const [scope, id, content] of [[h.scope, 'oversized', 'x'.repeat(9000)], [other, 'small', 'short note']]) {
      const note = h.put(st, content, { scope, sourceKind: 'transcript', confidence: .99 })
      note.needsVerification = true
      st.pending.push({ id: 'batch-' + id, scope, itemIds: [note.id], sessionId: id, createdAt: 1, force: false })
    }
  })
  const requests = []
  h.e.mockModel = async req => {
    if (req.phase === 'phase2') { requests.push(req.input); return review }
    return empty
  }
  await h.e.drain()
  const st = h.ledger.snapshotSync()
  assert.ok(requests.some(input => input.includes('short note')))
  assert.ok(st.pending.some(pending => pending.sessionId === 'oversized'))
  assert.ok(!st.pending.some(pending => pending.sessionId === 'small'))
  assert.equal(st.stats.failures.phase2.snapshot_too_large, 1)
})

test('memory_consolidate 保存发起会话身份，且仅从该会话 Agent 沿用模型', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-edge-consolidate-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const profile = 'edge-consolidate'
  const config = normalizeConfig({ memories_root: root, profile, generate_memories: true, use_memories: true, min_session_messages: 2, phase2_model: '' })
  const s = session(root, 'origin-session')
  const scope = 'project:' + projectId(s.header).id
  const ledger = new Ledger({ root: path.join(root, 'profiles', profile), config })
  await ledger.transact(st => {
    const a = addItem(st, { type: 'fact', scope, content: 'seed auto', key: 'seed', sourceKind: 'transcript', via: 'extraction', confidence: .9 }, config, 1)
    a.needsVerification = true
  })
  const tools = new Map(), effects = []
  const ctx = {
    logger: { warn() {} },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } },
    systemPrompt: { section() { return () => {} } },
    on() { return () => {} },
    get() { return undefined },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
  }
  apply(ctx, { memories_root: root, profile, generate_memories: true, use_memories: true, phase2_model: '' })
  t.after(() => { for (const fn of effects.reverse()) { try { fn?.() } catch {} } })
  const result = await tools.get('memory_consolidate').execute({}, { agent: { session: s }, callId: 'consolidate-1' })
  assert.equal(result.requested, true)
  const st = ledger.snapshotSync()
  const forced = st.pending.find(p => p.force === true)
  assert.equal(forced.sessionId, s.id)
  assert.equal(forced.scope, scope)
  // A source-less queue entry must still never borrow another project's agent.
  const engine = new MemoryEngine({ ledger, config, profile, mockModel: null })
  engine.agents = () => [{ id: 'foreign', session: { id: 'other-session', header: { ...s.header, id: 'other-session' } }, model: { current: () => ({ provider: 'mock', model: 'foreign' }) } }]
  assert.equal(await engine.modelRoute('phase2_model', [null]), null)
  engine.agents = () => [{ id: 'origin-agent', session: { id: s.id, header: s.header }, model: { current: () => ({ provider: 'mock', model: 'current' }) } }]
  assert.deepEqual(await engine.modelRoute('phase2_model', [forced.sessionId]), { phase: 'phase2_model', provider: 'mock', model: 'current' })
})

test('强制整理找不到来源模型时记录可理解状态并保留待办', async t => {
  const h = init(t, { phase2_model: '' })
  h.e.mockModel = null
  let item
  await h.ledger.transact(st => {
    item = h.auto(st, 'needs review')
    st.pending.push({ id: 'forced', scope: h.scope, itemIds: [], sessionId: h.s.id, createdAt: 1, force: true })
  })
  await h.e.consolidateScopes()
  const st = h.ledger.snapshotSync()
  assert.equal(st.pending.length, 1)
  assert.equal(st.pending[0].force, true)
  assert.equal(st.sessions[h.s.id]?.lastError, 'model_unavailable')
  assert.ok((st.stats.failed.model_unavailable ?? 0) >= 1)
  assert.ok(st.items.some(i => i.id === item.id && i.needsVerification === true))
})
for (const reversed of [false, true]) {
  test(`同批同键三轮重复偏好保留最新陈述与全部有效证据${reversed ? '（逆序）' : ''}`, async t => {
    const h = init(t, { min_session_messages: 4 })
    h.pair(0, 'Use npm')
    h.pair(2, 'Use pnpm instead. Uses TypeScript.')
    h.pair(4, 'Final decision: use npm.')
    h.e.mockModel = async req => {
      h.calls.push(req)
      if (req.phase === 'phase2') return review
      const items = [
        { type: 'preference', key: 'package-manager', content: 'Use npm', confidence: .94, sourceSeqs: [0] },
        { type: 'preference', key: 'package-manager', content: 'Use pnpm', confidence: .94, sourceSeqs: [2] },
        { type: 'preference', key: 'package-manager', content: 'Use npm', confidence: .94, sourceSeqs: [4] },
        { type: 'fact', key: 'ts', content: 'Uses TypeScript', confidence: .93, sourceSeqs: [2] },
      ]
      if (reversed) items.reverse()
      return JSON.stringify({ summary: '', items })
    }
    await h.e.drain()
    const st = h.ledger.snapshotSync()
    const prompt = injectText(st, h.config, h.scope)
    const manager = st.items.filter(item => item.key === 'package-manager')
    const fact = st.items.find(item => item.key === 'ts')
    assert.deepEqual(manager.map(item => item.content), ['Use npm'])
    assert.deepEqual(manager[0].events.map(event => event.seq), [0, 4])
    assert.ok(manager[0].events[0].redacted.includes('Use npm'))
    assert.ok(manager[0].events[1].redacted.includes('Final decision'))
    assert.equal(manager[0].originSession, sha(h.s.id, 24))
    assert.equal(fact?.content, 'Uses TypeScript')
    assert.ok(prompt.includes('Use npm') && !prompt.includes('Use pnpm') && prompt.includes('Uses TypeScript'))
    assert.equal(h.e.lastPhase1.items.some(item => item.content === 'Use pnpm'), false)
  })
}
for (const reversed of [false, true]) {
  test(`同批同键四轮重复偏好最终采用最后一次陈述${reversed ? '（逆序）' : ''}`, async t => {
    const h = init(t, { min_session_messages: 4 })
    h.pair(0, 'Use npm')
    h.pair(2, 'Use pnpm instead. Uses TypeScript.')
    h.pair(4, 'Final decision: use npm.')
    h.pair(6, 'Actually use yarn.')
    h.e.mockModel = async req => {
      h.calls.push(req)
      if (req.phase === 'phase2') return review
      const items = [
        { type: 'preference', key: 'package-manager', content: 'Use npm', confidence: .94, sourceSeqs: [0] },
        { type: 'preference', key: 'package-manager', content: 'Use pnpm', confidence: .94, sourceSeqs: [2] },
        { type: 'preference', key: 'package-manager', content: 'Use npm', confidence: .94, sourceSeqs: [4] },
        { type: 'preference', key: 'package-manager', content: 'Use yarn', confidence: .94, sourceSeqs: [6] },
        { type: 'fact', key: 'ts', content: 'Uses TypeScript', confidence: .93, sourceSeqs: [2] },
      ]
      if (reversed) items.reverse()
      return JSON.stringify({ summary: '', items })
    }
    await h.e.drain()
    const st = h.ledger.snapshotSync()
    const prompt = injectText(st, h.config, h.scope)
    const manager = st.items.find(item => item.key === 'package-manager')
    assert.equal(manager?.content, 'Use yarn')
    assert.deepEqual(manager.events.map(event => event.seq), [6])
    assert.ok(manager.events[0].redacted.includes('Actually use yarn'))
    assert.ok(st.items.some(item => item.key === 'ts' && item.content === 'Uses TypeScript'))
    assert.ok(prompt.includes('Use yarn') && !prompt.includes('Use npm') && !prompt.includes('Use pnpm'))
    assert.ok(prompt.includes('Uses TypeScript'))
  })
}
for (const reversed of [false, true]) {
  test(`跨 key 同文候选只保留一条且按最新来源确定性选取${reversed ? '（逆序）' : ''}`, async t => {
    const h = init(t, { min_session_messages: 4 })
    h.pair(0, 'Use npm')
    h.pair(2, 'Final decision: use npm.')
    h.e.mockModel = async req => {
      h.calls.push(req)
      if (req.phase === 'phase2') return review
      const items = [
        { type: 'preference', key: 'old-key', content: 'Use npm', confidence: .94, sourceSeqs: [0] },
        { type: 'preference', key: 'new-key', content: 'Use npm', confidence: .94, sourceSeqs: [2] },
      ]
      if (reversed) items.reverse()
      return JSON.stringify({ summary: '', items })
    }
    await h.e.drain()
    const st = h.ledger.snapshotSync()
    const managers = st.items.filter(item => item.type === 'preference' && item.content === 'Use npm')
    assert.equal(managers.length, 1)
    assert.equal(managers[0].key, 'new-key')
    assert.deepEqual(managers[0].events.map(event => event.seq), [2])
    assert.ok(managers[0].events[0].redacted.includes('Final decision'))
  })
}
for (const reversed of [false, true]) {
  test(`跨 key 同文且来源序号并列时按 key 确定性去重${reversed ? '（逆序）' : ''}`, async t => {
    const h = init(t, { min_session_messages: 2 })
    h.pair(0, 'Use npm')
    h.e.mockModel = async req => {
      h.calls.push(req)
      if (req.phase === 'phase2') return review
      const items = [
        { type: 'preference', key: 'z-key', content: 'Use npm', confidence: .94, sourceSeqs: [0] },
        { type: 'preference', key: 'a-key', content: 'Use npm', confidence: .94, sourceSeqs: [0] },
      ]
      if (reversed) items.reverse()
      return JSON.stringify({ summary: '', items })
    }
    await h.e.drain()
    const st = h.ledger.snapshotSync()
    const managers = st.items.filter(item => item.type === 'preference' && item.content === 'Use npm')
    assert.equal(managers.length, 1)
    assert.equal(managers[0].key, 'a-key')
  })
}
