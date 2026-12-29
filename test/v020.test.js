import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeConfig, codePoints } from '../src/config.js'
import { Ledger, computeAuthorityHash } from '../src/ledger.js'
import { MemoryEngine } from '../src/engine.js'
import { projectId } from '../src/pathing.js'
import { newState, addItem, addTaskSummary, activateTask, deleteItem, injectText, injectSelection, render, addRollout } from '../src/store.js'
import { buildTopics, buildSkills, safeSlice } from '../src/knowledge.js'
import { maintainState, migrateState } from '../src/lifecycle.js'
import { UsageTracker } from '../src/usage.js'
import { apply } from '../index.js'
import { tempRoot, cleanup, user, assistant, session } from './helpers.js'

const config = (over = {}) => normalizeConfig({ phase1_model: 'mock/one', phase2_model: 'mock/two', min_idle_minutes: 0, min_session_messages: 4, consolidate_every: 1, consolidate_cooldown_hours: 0, max_retries: 0, model_timeout_ms: 5000, ...over })
const pair = (w, base, u, a) => { w.events.set(base, { seq: base, role: 'user', kind: 'user_request', text: u }); w.events.set(base + 1, { seq: base + 1, role: 'assistant', kind: 'assistant_final', text: a }) }
function toolCall(seq, callId, name, args) { return { seq, type: 'tool/call', data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) } } }
function toolResult(seq, callId, text, { isError = false, code = 'ERR_TEST' } = {}) {
  return { seq, type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError, content: [{ type: 'text', text }] }, ...(isError ? { error: { name: 'ToolError', code, message: 'command failed' } } : {}) } }
}
function context() {
  const tools = new Map(), sections = new Map(), listeners = new Map(), effects = []
  const ctx = {
    logger: { warn() {} },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } },
    systemPrompt: { section(s) { sections.set(s.name, s); return () => sections.delete(s.name) } },
    on(event, fn) { const list = listeners.get(event) ?? []; list.push(fn); listeners.set(event, list); return () => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1) } },
    get() { return undefined },
    effect(fn) { const d = fn(); effects.push(d); return d },
  }
  return { ctx, tools, sections, dispose() { for (const fn of effects.splice(0).reverse()) { try { fn?.() } catch {} } } }
}

test('A: tool evidence extracts failed-then-successful experience, task summary and verification', async () => {
  const root = tempRoot('v020-a'), cwd = path.resolve('.'), c = config(), ledger = new Ledger({ root, config: c })
  const calls = []
  const mockModel = async req => {
    calls.push(req)
    if (req.phase === 'phase2') return JSON.stringify({ summary: 'Verified the issue and fix', create: [], update: [], delete: [] })
    return JSON.stringify({
      summary: 'Fixed a failing plugin test',
      items: [
        { type: 'pitfall', content: 'npm test failed because the test module was missing; switching to pnpm test fixed it after the dependency was restored.', confidence: 0.94, key: 'plugin-test/npm-failure', tags: ['dsh', 'plugin-testing'], sourceSeqs: [2] },
        { type: 'procedure', content: 'For this project, inspect the missing module and run pnpm test; the full suite then passes.', confidence: 0.92, key: 'plugin-test/working-command', tags: ['dsh', 'plugin-testing'], sourceSeqs: [2, 6] },
        { type: 'verification', content: 'pnpm test completed with 53 passing tests after the fix.', confidence: 0.96, key: 'plugin-test/verification', tags: ['dsh', 'plugin-testing'], sourceSeqs: [6] },
      ],
      rollout: {
        task: 'Fix DSH plugin test failure', outcome: 'success', summary: 'Missing test module blocked npm test; restoring it and running pnpm test passed.',
        keywords: ['dsh', 'plugin-testing', 'pnpm'], importantFiles: ['src/catalog.js', 'test/engine.test.js'], successfulApproaches: ['Keep complete tool identifiers', 'Run pnpm test after restoring the module'],
        failuresAndFixes: [{ symptom: 'npm test failed', cause: 'missing test module', solution: 'restore the module and use pnpm test' }],
        verification: [{ command: 'pnpm test', result: '53 passed' }], reusableKnowledge: ['Mock-only tests do not prove runtime compatibility'], userPreferences: [], evidenceRefs: [2, 6],
      },
    })
  }
  const e = new MemoryEngine({ ledger, config: c, profile: 'test', mockModel })
  const s = session(cwd, 'session-a'), w = e.attach(s)
  const huge = 'HEAD\n' + 'z'.repeat(4000) + 'RAW_LOG_MARKER' + 'z'.repeat(4000) + '\nTAIL'
  try {
    for (const ev of [
      user(0, '修复插件测试，npm test 报缺少模块'),
      toolCall(1, 'c1', 'pwsh', { command: 'npm test' }),
      toolResult(2, 'c1', huge, { isError: true, code: 'ERR_MODULE_NOT_FOUND' }),
      assistant(3, '已定位到缺少测试模块'),
      user(4, '改为 pnpm test 再验证'),
      toolCall(5, 'c2', 'pwsh', { command: 'pnpm test' }),
      toolResult(6, 'c2', '53 passed\n', { isError: false }),
      assistant(7, '测试全部通过'),
    ]) e.ingest(s, ev, { schedule: false })
    await e.drain()
    const st = ledger.snapshotSync()
    const items = st.items.filter(i => i.valid)
    assert.equal(items.length, 3)
    const pitfall = items.find(i => i.type === 'pitfall')
    assert.ok(pitfall.evidence.some(ev => ev.kind === 'verification' && ev.summary.includes('HEAD')))
    assert.ok(pitfall.evidence.every(ev => !ev.summary.includes('RAW_LOG_MARKER')))
    const procedure = items.find(i => i.type === 'procedure')
    assert.deepEqual(procedure.evidence.map(ev => ev.seq), [2, 6])
    assert.equal(items.some(i => i.type === 'verification'), true)
    assert.equal(st.tasks.length, 1)
    const task = st.tasks[0]
    assert.equal(task.outcome, 'success')
    assert.equal(task.failuresAndFixes[0].cause, 'missing test module')
    assert.equal(task.verification[0].result, '53 passed')
    assert.equal(task.status, 'active')
    assert.ok(task.importantFiles.includes('src/catalog.js'))
    assert.ok(!e.lastPhase1.input.includes('RAW_LOG_MARKER'), 'raw middle of a long log must not be sent to the memory model')
    assert.ok(calls.some(c => c.phase === 'phase1' && c.input.includes('VERIFICATION [seq 2]')))
    const prompt = injectText(st, c, 'project:' + projectId(s.header).id)
    assert.match(prompt, /pnpm test/)
    assert.ok(codePoints(prompt) <= c.max_inject_chars)
  } finally { e.stop(); await ledger.tail; cleanup(root) }
})

test('B: a new session recalls the learned procedure through layered context, search and get; another project is isolated', async () => {
  const root = tempRoot('v020-b'), cwd = path.resolve('.'), c = config({ generate_memories: false, use_memories: true, phase1_model: '', phase2_model: '' })
  const dir = path.join(root, 'profiles', 'test'), ledger = new Ledger({ root: dir, config: c })
  const scope = 'project:' + projectId({ cwd }).id
  const taskId = 'task-a'
  try {
    await ledger.transact(st => {
      const procedure = addItem(st, { type: 'procedure', content: 'Run pnpm test after restoring the missing module; the suite then reports 53 passed.', scope, key: 'plugin-test/working-command', tags: ['dsh', 'plugin-testing', 'pnpm'], sourceKind: 'transcript', via: 'consolidation', confidence: 0.95, events: [{ seq: 6, redacted: 'pnpm test passed' }], evidence: [{ kind: 'verification', seq: 6, summary: 'pnpm test: 53 passed' }], originSessionId: 'session-a' }, c, 100)
      procedure.status = 'active'; procedure.lastVerifiedAt = 100; procedure.needsVerification = false
      addTaskSummary(st, { scope, sessionId: 'session-a', task: 'Fix DSH plugin test failure', outcome: 'success', summary: 'Restored the missing module and verified with pnpm test.', keywords: ['dsh', 'plugin-testing', 'pnpm'], importantFiles: ['src/catalog.js'], successfulApproaches: ['Run pnpm test after restoring the module'], failuresAndFixes: [{ symptom: 'npm test failed', cause: 'missing module', solution: 'restore it then use pnpm test' }], verification: [{ command: 'pnpm test', result: '53 passed' }], reusableKnowledge: ['Mock-only tests do not prove runtime compatibility'], evidenceRefs: [{ kind: 'verification', seq: 6, sessionId: 'session-a', summary: 'pnpm test: 53 passed' }], status: 'active' }, c, 100)
      st.tasks.find(t => t.sessionId === 'session-a').status = 'active'
    })
    const h = context(); apply(h.ctx, { memories_root: root, profile: 'test', generate_memories: false, use_memories: true, phase1_model: '', phase2_model: '' })
    const same = session(cwd, 'session-b'), other = session(tempRoot('v020-b-other'), 'session-b-other')
    const exec = (s, id, args) => ({ name: id, callId: id, arguments: JSON.stringify(args), agent: { session: s } })
    try {
      const prompt = h.sections.get('codex-memory:reference').text({ session: same })
      assert.match(prompt, /Experience index:/)
      assert.match(prompt, /Fix DSH plugin test failure/)
      assert.ok(codePoints(prompt) <= c.max_inject_chars)
      const search = await h.tools.get('memory_search').execute({ query: 'pnpm missing module plugin-testing' }, exec(same, 'search-1', { query: 'pnpm missing module plugin-testing' }))
      assert.ok(search.items.some(i => i.kind === 'topic'))
      const entry = search.items.find(i => i.kind === 'entry' && i.type === 'procedure')
      assert.ok(entry, JSON.stringify(search.items))
      const got = await h.tools.get('memory_get').execute({ id: entry.id }, exec(same, 'get-1', { id: entry.id }))
      assert.equal(got.kind, 'entry')
      assert.match(got.item.content, /pnpm test/)
      assert.ok(got.item.evidence.some(e => e.kind === 'verification' && e.text.includes('53 passed')))
      const topic = search.items.find(i => i.kind === 'topic')
      const detail = await h.tools.get('memory_get').execute({ id: topic.id, kind: 'topic' }, exec(same, 'get-2', { id: topic.id, kind: 'topic' }))
      assert.equal(detail.kind, 'topic')
      assert.match(detail.item.content, /pnpm test/)
      assert.ok(detail.sources.some(s => s.kind === 'rollout'))
      const foreignSearch = await h.tools.get('memory_search').execute({ query: 'pnpm plugin-testing' }, exec(other, 'search-2', { query: 'pnpm plugin-testing' }))
      assert.equal(foreignSearch.items.some(i => i.scope !== 'user'), false)
      const foreignPrompt = h.sections.get('codex-memory:reference').text({ session: other })
      assert.ok(!foreignPrompt.includes('Fix DSH plugin test failure'))
    } finally { h.dispose() }
  } finally { await ledger.tail; cleanup(root) }
})

test('C: progressive disclosure bounds injection and keeps relevant detail retrievable from 10 to 2000 entries', () => {
  const scope = 'project:' + 'f'.repeat(24)
  for (const count of [10, 100, 500, 2000]) {
    const c = normalizeConfig({ max_entries: count, max_inject_chars: 3000, core_memory_max_chars: 1200, memory_index_max_chars: 1800, min_idle_minutes: 0, min_session_messages: 2 })
    const state = newState()
    for (let n = 0; n < count; n++) {
      addItem(state, { type: n % 7 === 0 ? 'procedure' : 'project_fact', content: (n % 10 === 0 ? 'Serialization plugin registry ' : 'Routine project note ') + n + ' ' + 'detail '.repeat(18), tags: ['serialization', 'project-' + (n % 20)], key: 'note-' + n, scope, sourceKind: 'explicit' }, c, 1000 + n)
    }
    const started = process.hrtime.bigint()
    const selected = injectSelection(state, c, scope, { context: { taskText: 'fix serialization plugin registry bug', paths: ['src/registry.js'] } })
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
    assert.ok(codePoints(selected.text) <= 3000)
    assert.match(selected.text, /Experience index:/)
    assert.match(selected.text, /serialization/i)
    assert.ok(selected.chars <= c.max_inject_chars)
    assert.ok(selected.chars >= 200)
    const details = render(state, c, { viewScope: scope })
    assert.match(details.files['MEMORY.md'], /Serialization plugin registry/)
    assert.ok(codePoints(details.files['MEMORY.md']) > 1000)
    assert.ok(elapsedMs < 5000, 'assembly took ' + elapsedMs + 'ms for ' + count)
    const slice = safeSlice(details.files['MEMORY.md'], 0, 200)
    assert.equal(slice.text.length, 200)
    assert.equal(slice.next, 200)
  }
})

test('E: lifecycle archives unused automatic notes, protects explicit/pinned/read notes, and persists batched usage', async () => {
  const root = tempRoot('v020-e'), c = config({ usage_tracking_enabled: true })
  const ledger = new Ledger({ root, config: c })
  try {
    let auto, explicit, pinned, read
    await ledger.transact(st => {
      const old = 1
      auto = addItem(st, { type: 'project_fact', content: 'Unused automatic fact', scope: 'project:' + 'a'.repeat(24), sourceKind: 'transcript', via: 'extraction', confidence: 0.9, key: 'auto-unused' }, c, old)
      auto.status = 'active'; auto.lastVerifiedAt = old; auto.updatedAt = old
      explicit = addItem(st, { type: 'preference', content: 'Explicit long-term preference', scope: 'user', sourceKind: 'explicit' }, c, old)
      pinned = addItem(st, { type: 'procedure', content: 'Pinned reusable procedure', scope: 'project:' + 'a'.repeat(24), sourceKind: 'transcript', via: 'consolidation', confidence: 0.9, key: 'pinned-auto', pinned: true }, c, old)
      pinned.status = 'active'; pinned.lastVerifiedAt = old; pinned.updatedAt = old
      read = addItem(st, { type: 'verification', content: 'Recently read verification', scope: 'project:' + 'a'.repeat(24), sourceKind: 'transcript', via: 'consolidation', confidence: 0.9, key: 'read-auto' }, c, old)
      read.status = 'active'; read.lastVerifiedAt = old; read.updatedAt = old; read.usageCount = 1; read.lastUsedAt = Date.now(); read.usageCount = 0
    })
    await ledger.transact(st => { maintainState(st, c, Date.now() + 1000, { inspectProjectVersion: false }) })
    let st = ledger.snapshotSync()
    assert.equal(st.items.find(i => i.id === auto.id).status, 'archived')
    assert.equal(st.items.find(i => i.id === explicit.id).status, 'active')
    assert.equal(st.items.find(i => i.id === pinned.id).status, 'active')
    assert.equal(st.items.find(i => i.id === read.id).status, 'active')
    // Restore through the same update path used by memory_update.
    await ledger.transact(s => { const item = s.items.find(i => i.id === auto.id); item.status = 'active'; delete item.archivedAt; item.lastVerifiedAt = Date.now(); item.updatedAt = Date.now() })
    const usage = new UsageTracker({ ledger, config: c })
    usage.recordInjection('session-e', [read.id], 500, '1')
    usage.recordRead('session-e', read.id, '1')
    usage.recordRead('session-e', read.id, '1')
    await usage.flush()
    await usage.flush()
    st = ledger.snapshotSync()
    const after = st.items.find(i => i.id === read.id)
    assert.equal(after.injectionCount, 1)
    assert.equal(after.retrievalCount, 1)
    assert.equal(after.usageCount, 1)
    assert.equal(await (async () => { const reopened = new Ledger({ root, config: c }); return reopened.snapshotSync().items.find(i => i.id === read.id).usageCount })(), 1)
  } finally { await ledger.tail; cleanup(root) }
})

test('F: three similar successful tasks produce one reviewable skill draft with sources, boundaries and verification', async () => {
  const c = normalizeConfig({ skill_distillation_enabled: true, skill_min_successful_tasks: 3, skill_auto_publish: false, max_entries: 100 })
  const state = newState(), scope = 'project:' + 'd'.repeat(24)
  for (let n = 0; n < 3; n++) {
    addTaskSummary(state, {
      scope, sessionId: 'workflow-' + n, task: 'Validate DSH plugin runtime behavior ' + n, outcome: 'success',
      summary: 'Probe the runtime API, run unit tests, then validate through the official AgentLoop and joint regressions.',
      keywords: ['dsh', 'plugin-testing', 'agentloop', 'runtime-verification'],
      importantFiles: ['index.js', 'test/host.test.js'], successfulApproaches: ['Probe runtime API before editing', 'Run plugin tests', 'Use official AgentLoop for real tool calls', 'Run joint regression'],
      failuresAndFixes: [{ symptom: 'Mock tests pass but real tool call fails', cause: 'mocked runtime hides registration behavior', solution: 'verify through official AgentLoop' }],
      verification: [{ command: 'node --test test/host.test.js', result: 'passed' }], reusableKnowledge: ['Mock-only tests do not prove runtime compatibility'],
      evidenceRefs: [{ kind: 'verification', seq: 10 + n, sessionId: 'workflow-' + n, summary: 'host test passed' }],
    }, c, 100 + n)
    const task = state.tasks.find(t => t.sessionId === 'workflow-' + n)
    activateTask(state, task.id, 200 + n)
  }
  const skills = buildSkills(state, scope, c, 300)
  assert.equal(skills.length, 1)
  const skill = skills[0]
  assert.equal(skill.status, 'candidate')
  assert.equal(skill.published, false)
  assert.equal(skill.sources.length, 3)
  assert.match(skill.content, /## 适用条件/)
  assert.match(skill.content, /## 操作步骤/)
  assert.match(skill.content, /## 验证标准/)
  assert.match(skill.content, /Mock-only tests do not prove runtime compatibility|official AgentLoop/)
  const selected = injectSelection(state, c, scope, { context: { taskText: 'validate dsh plugin runtime agentloop' } })
  assert.match(selected.text, new RegExp(skill.id))
  const rendered = render(state, c, { viewScope: scope })
  assert.ok(rendered.files['skills/' + skill.slug + '/SKILL.md'])
  const root = tempRoot('v020-f'), ledger = new Ledger({ root, config: c })
  try {
    await ledger.transact(st => { st.epoch = state.epoch; st.secret = state.secret; st.items = state.items; st.tasks = state.tasks; st.skills = skills; st.topics = buildTopics(state, scope, c, 300) })
    const derived = ledger.readDerivedSync('projects/' + scope.slice(8) + '/skills/' + skill.slug + '/SKILL.md')
    assert.ok(derived?.text.includes('## 验证标准'))
  } finally { await ledger.tail; cleanup(root) }
})

test('legacy v0.1 state migrates in memory and keeps existing items readable', async () => {
  const root = tempRoot('v020-migrate'), c = config()
  try {
    const legacy = newState(); legacy.version = 1; legacy.revision = 0
    const item = { id: 'abcdef123456', scope: 'user', type: 'preference', content: 'Keep old preference', tags: [], sourceKind: 'explicit', via: 'user', events: [], createdAt: 1, updatedAt: 1, version: 1, valid: true }
    legacy.items.push(item)
    const migrated = migrateState(legacy, 10)
    assert.equal(migrated.version, 2)
    assert.equal(migrated.items[0].content, 'Keep old preference')
    assert.equal(migrated.items[0].status, 'active')
    assert.ok(Array.isArray(migrated.tasks))
    fs.mkdirSync(path.join(root, 'profiles', 'test'), { recursive: true })
    legacy.authorityHash = computeAuthorityHash(legacy)
    fs.writeFileSync(path.join(root, 'profiles', 'test', 'state.json'), JSON.stringify(legacy))
    const ledger = new Ledger({ root: path.join(root, 'profiles', 'test'), config: c })
    const loaded = ledger.snapshotSync()
    assert.equal(loaded.version, 2)
    assert.equal(loaded.items[0].content, 'Keep old preference')
  } finally { cleanup(root) }
})

test('D: cross-batch and cross-session corrections converge on the latest user source, and deletion clears summaries', async () => {
  const root = tempRoot('v020-d'), cwd = path.resolve('.'), c = config({ min_session_messages: 2, consolidate_every: 100, consolidate_cooldown_hours: 720 })
  const ledger = new Ledger({ root, config: c })
  const replies = []
  const e = new MemoryEngine({ ledger, config: c, profile: 'test', mockModel: async req => {
    if (req.phase === 'phase2') return JSON.stringify({ summary: 'Reviewed latest package manager', create: [], update: [], delete: [] })
    const latest = replies.shift()
    return JSON.stringify({ summary: '', items: [{ type: 'preference', key: 'package-manager', content: latest.content, confidence: 0.95, sourceSeqs: [latest.seq] }] })
  } })
  const first = session(cwd, 'correction-a'), w1 = e.attach(first)
  try {
    replies.push({ content: 'Use npm', seq: 0 })
    e.ingest(first, user(0, 'Use npm'), { schedule: false }); e.ingest(first, assistant(1, 'OK'), { schedule: false })
    await e.phase1Job(w1)
    replies.push({ content: 'Use pnpm', seq: 2 })
    e.ingest(first, user(2, 'Actually use pnpm instead'), { schedule: false }); e.ingest(first, assistant(3, 'OK'), { schedule: false })
    await e.phase1Job(w1)
    let st = ledger.snapshotSync()
    assert.equal(st.items.find(i => i.key === 'package-manager').content, 'Use pnpm')
    // Force the queued Phase 2 pass to activate the pending candidate.
    await ledger.transact(s => { for (const p of s.pending) p.force = true })
    await e.consolidateScopes()
    st = ledger.snapshotSync()
    assert.equal(st.items.find(i => i.key === 'package-manager').content, 'Use pnpm')
    assert.equal(st.items.find(i => i.key === 'package-manager').needsVerification, undefined)
    // A different session makes the final correction back to npm.
    const second = session(cwd, 'correction-b'), w2 = e.attach(second)
    replies.push({ content: 'Use npm', seq: 10 })
    e.ingest(second, user(10, 'Final decision: use npm'), { schedule: false }); e.ingest(second, assistant(11, 'OK'), { schedule: false })
    await e.phase1Job(w2)
    await ledger.transact(s => { for (const p of s.pending) p.force = true })
    await e.consolidateScopes()
    st = ledger.snapshotSync()
    const manager = st.items.find(i => i.key === 'package-manager')
    assert.equal(manager.content, 'Use npm')
    assert.ok(manager.evidence.some(ev => ev.summary.includes('Final decision')))
    const prompt = injectText(st, c, 'project:' + projectId(first.header).id)
    assert.ok(prompt.includes('Use npm') && !prompt.includes('Use pnpm'))
    // Deleting the authoritative entry also removes derived task/topic/skill summaries.
    await ledger.transact(s => { s.pending.push({ id: 'delete-check', scope: manager.scope, createdAt: Date.now(), itemIds: [], taskIds: [], force: true }); addTaskSummary(s, { scope: manager.scope, sessionId: first.id, task: 'Package manager decision', outcome: 'success', summary: 'Use pnpm was replaced by npm', keywords: ['package-manager'] }, c, Date.now()); s.tasks.at(-1).status = 'active' })
    await ledger.transact(s => { deleteItem(s, manager.id, c, Date.now(), { scope: manager.scope }) })
    st = ledger.snapshotSync()
    assert.equal(st.tasks.some(t => t.scope === manager.scope), false)
    assert.ok(!JSON.stringify(st).includes('Final decision'))
  } finally { e.stop(); await ledger.tail; cleanup(root) }
})
