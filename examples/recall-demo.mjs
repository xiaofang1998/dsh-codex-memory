import path from 'node:path'
import fs from 'node:fs'
import { normalizeConfig } from '../src/config.js'
import { Ledger } from '../src/ledger.js'
import { MemoryEngine } from '../src/engine.js'
import { projectId } from '../src/pathing.js'
import { injectText } from '../src/store.js'
import { apply } from '../index.js'
import { tempRoot, cleanup, user, assistant, session } from '../test/helpers.js'

const toolCall = (seq, callId, name, args) => ({ seq, type: 'tool/call', data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) } })
const toolResult = (seq, callId, text, isError) => ({ seq, type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError, content: [{ type: 'text', text }] }, ...(isError ? { error: { name: 'ToolError', code: 'ERR_MODULE_NOT_FOUND', message: 'missing module' } } : {}) } })

const root = tempRoot('v020-demo'), cwd = path.resolve('.'), c = normalizeConfig({ experience_extraction_enabled: true, phase1_model: 'mock/one', phase2_model: 'mock/two', min_idle_minutes: 0, min_session_messages: 4, consolidate_every: 1, consolidate_cooldown_hours: 0, max_retries: 0, model_timeout_ms: 2000 })
const profileRoot = path.join(root, 'profiles', 'demo')
const ledger = new Ledger({ root: profileRoot, config: c })
const engine = new MemoryEngine({ ledger, config: c, profile: 'demo', mockModel: async req => {
  if (req.phase === 'phase2') return JSON.stringify({ summary: 'Verified the plugin fix', create: [], update: [], delete: [] })
  return JSON.stringify({
    summary: 'Fixed the plugin test failure',
    items: [
      { type: 'pitfall', content: 'npm test failed in this project because the test module was missing; restoring it and using pnpm test resolved the failure.', confidence: 0.94, key: 'demo/npm-failure', tags: ['dsh', 'plugin-testing'], sourceSeqs: [2] },
      { type: 'procedure', content: 'For this project run plugin tests with pnpm test after restoring the missing module, then verify with the official AgentLoop.', confidence: 0.93, key: 'demo/plugin-test', tags: ['dsh', 'plugin-testing', 'agentloop'], sourceSeqs: [2, 6] },
      { type: 'verification', content: 'pnpm test reports 53 passing tests and the official AgentLoop joint regression passes.', confidence: 0.96, key: 'demo/verification', tags: ['dsh', 'plugin-testing'], sourceSeqs: [6] },
    ],
    rollout: { task: 'Fix DSH plugin test failure', outcome: 'success', summary: 'Missing module blocked npm test; restoring it and running pnpm test fixed the chain.', keywords: ['dsh', 'plugin-testing', 'pnpm', 'agentloop'], importantFiles: ['src/catalog.js', 'test/host.test.js'], successfulApproaches: ['Restore the missing module', 'Run pnpm test', 'Verify with official AgentLoop'], failuresAndFixes: [{ symptom: 'npm test failed', cause: 'missing test module', solution: 'restore it and run pnpm test' }], verification: [{ command: 'pnpm test', result: '53 passed' }], reusableKnowledge: ['Mock-only tests do not prove runtime compatibility'], userPreferences: [], evidenceRefs: [2, 6] },
  })
} })
const first = session(cwd, 'demo-history'), w = engine.attach(first)
for (const ev of [
  user(0, '修复插件测试，npm test 报缺少模块'),
  toolCall(1, 'c1', 'pwsh', { command: 'npm test' }),
  toolResult(2, 'c1', 'Error: Cannot find module test module', true),
  assistant(3, '已定位缺少测试模块'),
  user(4, '改用 pnpm test 并验证'),
  toolCall(5, 'c2', 'pwsh', { command: 'pnpm test' }),
  toolResult(6, 'c2', '53 passed', false),
  assistant(7, '测试全部通过'),
]) engine.ingest(first, ev, { schedule: false })
await engine.drain()
const state = ledger.snapshotSync()
const scope = 'project:' + projectId(first.header).id
const prompt = injectText(state, c, scope, c.max_inject_chars, { taskText: '处理类似 DSH 插件测试失败' })

function harness() {
  const tools = new Map(), sections = new Map(), effects = []
  const ctx = { logger: { warn() {} }, tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } }, systemPrompt: { section(s) { sections.set(s.name, s); return () => sections.delete(s.name) } }, on() { return () => {} }, get() { return undefined }, effect(fn) { const d = fn(); effects.push(d); return d } }
  return { ctx, tools, sections, dispose() { for (const fn of effects.splice(0).reverse()) { try { fn?.() } catch {} } } }
}
const h = harness(); apply(h.ctx, { memories_root: root, profile: 'demo', generate_memories: false, use_memories: true })
const second = session(cwd, 'demo-new-session')
const call = (name, args) => h.tools.get(name).execute(args, { agent: { session: second }, callId: name })
const search = await call('memory_search', { query: 'pnpm missing module plugin-testing' })
const entry = search.items.find(i => i.kind === 'entry' && i.type === 'procedure')
const detail = await call('memory_get', { id: entry.id })
h.dispose()
const out = {
  history: { session: first.header.id, events: 8, items: state.items.map(i => ({ type: i.type, status: i.status, content: i.content, evidence: i.evidence.map(e => e.kind + ':' + e.seq) })), task: state.tasks[0] && { id: state.tasks[0].id, task: state.tasks[0].task, outcome: state.tasks[0].outcome, verification: state.tasks[0].verification, status: state.tasks[0].status } },
  newSession: { id: second.header.id, injectedPrompt: prompt, searchKinds: search.items.map(i => ({ kind: i.kind, id: i.id, title: i.title })), detail: { id: detail.item.id, content: detail.item.content, evidence: detail.item.evidence, sources: detail.sources } },
  files: { summary: fs.existsSync(path.join(ledger.root, 'projects', scope.slice(8), 'memory_summary.md')), manual: fs.existsSync(path.join(ledger.root, 'projects', scope.slice(8), 'MEMORY.md')), skill: fs.existsSync(path.join(ledger.root, 'projects', scope.slice(8), 'skills')) },
}
fs.writeFileSync(path.resolve('docs/demo-output.json'), JSON.stringify(out, null, 2))
console.log(JSON.stringify(out, null, 2))
engine.stop(); await ledger.tail; cleanup(root)
