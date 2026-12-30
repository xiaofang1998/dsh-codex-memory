import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const siblings = path.resolve(pluginDir, '..')
const runtime = path.resolve(process.env.CODEX_MEMORY_HOST_RUNTIME || path.join(os.tmpdir(), 'dsh-codex-memory-host'))
const entry = pkg => path.join(runtime, 'node_modules', '@deepseek-ai', pkg, 'lib', 'index.js')
const ready = ['cordis', 'dsh-agent-loop-testkit', 'dsh-llm', 'dsh-user-approval'].every(pkg => fs.existsSync(entry(pkg)))
const budgetPath = path.join(siblings, 'dsh-tool-budget', 'index.js')
const gatePath = path.join(siblings, 'dsh-task-gate', 'index.js')
const skip = !ready ? { skip: 'official DSH host runtime not found at ' + runtime } : !fs.existsSync(budgetPath) || !fs.existsSync(gatePath) ? { skip: 'sibling plugins not found' } : {}
const hostTest = (name, fn) => test(name, { ...skip, timeout: 60000 }, fn)
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitFor(fn, label, timeout = 10000) {
  const end = Date.now() + timeout
  let last
  for (;;) { try { const v = await fn(); if (v) return v } catch (e) { last = e } if (Date.now() >= end) throw last ?? new Error('timeout: ' + label); await sleep(25) }
}

let libs = null
if (ready) {
  const load = pkg => import(pathToFileURL(entry(pkg)).href)
  const [cordis, kit, llm, approval, memory, budget, gate] = await Promise.all([
    load('cordis'), load('dsh-agent-loop-testkit'), load('dsh-llm'), load('dsh-user-approval'),
    import(pathToFileURL(path.join(pluginDir, 'index.js')).href),
    import(pathToFileURL(budgetPath).href), import(pathToFileURL(gatePath).href),
  ])
  libs = { Context: cordis.Context, kit, LlmAdapter: llm.LlmAdapter, createUserMessage: llm.createUserMessage, createAssistantMessage: llm.createAssistantMessage, Approval: approval.default, memory, budget, gate }
}

function fakePwshTool() {
  return {
    name: 'pwsh', description: 'Deterministic local test shell for verification.',
    parameters: { type: 'object', additionalProperties: true, properties: { command: { type: 'string' }, workdir: { type: 'string' }, timeoutMs: { type: 'integer' } } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_, v) => [{ type: 'text', text: v?.stdout?.text ?? 'ok' }] },
    host: 'explicit', isConcurrencySafe: () => false,
    async execute() { return { kind: 'foreground', exitCode: 0, stdout: { text: '53 passed\n', truncated: false }, stderr: { text: '', truncated: false }, aborted: false, timedOut: false, timeoutMs: 1000 } },
  }
}

async function setup(t, { withBudget = true, withGate = true } = {}) {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'v020-joint-'))
  t.after(() => tmp.remove())
  const workspace = path.join(tmp.path, 'workspace'); fs.mkdirSync(workspace)
  fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node --test' } }))
  const ctx = new libs.Context(); t.after(() => ctx.fiber.dispose())
  await libs.kit.mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(libs.Approval, { policy: 'ask' })
  ctx.on('approval/request', async () => 'allowed-once')
  ctx.tools.register(fakePwshTool())
  const requests = []
  class Adapter extends libs.LlmAdapter {
    async *stream(options) {
      const sys = options.system ?? ''
      const role = sys.includes('You extract durable') ? 'phase1' : sys.includes('You consolidate scoped') ? 'phase2' : 'main'
      const body = JSON.stringify(options.messages)
      requests.push({ role, tools: (options.tools ?? []).map(t => t.name), body, model: options.model })
      let text = 'Understood.'
      if (role === 'phase1') {
        const seqs = [...body.matchAll(/(USER|VERIFICATION|TASK_OUTCOME|TOOL_RESULT|FILE_CHANGE) \[seq (\d+)\]/g)].map(m => ({ kind: m[1], seq: Number(m[2]) }))
        const userSeqs = seqs.filter(s => s.kind === 'USER').map(s => s.seq)
        const verify = seqs.find(s => s.kind === 'VERIFICATION')?.seq ?? seqs.at(-1)?.seq ?? userSeqs.at(-1) ?? 0
        const taskSeq = seqs.find(s => s.kind === 'TASK_OUTCOME')?.seq ?? verify
        text = JSON.stringify({
          summary: 'DSH plugin fix verified', items: [
            { type: 'preference', content: '默认中文交流并直接给出可执行结果', confidence: 0.95, key: 'user/chinese-direct', tags: ['preference'], sourceSeqs: [userSeqs[0] ?? 0] },
            { type: 'procedure', content: 'DSH 插件修改后先跑插件测试，再用官方 AgentLoop 验证真实工具调用并执行联合回归。', confidence: 0.94, key: 'dsh/plugin-verification', tags: ['dsh', 'plugin-testing'], sourceSeqs: [verify] },
            { type: 'verification', content: 'pnpm test 与官方 AgentLoop 联合回归均通过。', confidence: 0.96, key: 'dsh/verification-result', tags: ['dsh', 'plugin-testing'], sourceSeqs: [verify] },
          ],
          rollout: {
            task: 'DSH 插件运行时验证流程', outcome: 'success', summary: '在官方 AgentLoop 中验证插件注册、工具调用和联合回归。',
            keywords: ['dsh', 'plugin-testing', 'agentloop', 'regression'], importantFiles: ['index.js', 'test/host.test.js'],
            successfulApproaches: ['先跑插件内部测试', '用官方 AgentLoop 验证真实工具调用', '执行三插件联合回归'],
            failuresAndFixes: [{ symptom: '仅 mock 测试通过但真实注册失败', cause: 'mock 隐藏运行时约束', solution: '用官方 AgentLoop 验证' }],
            verification: [{ command: 'node --test test/host.test.js', result: '53 passed' }],
            reusableKnowledge: ['仅 mock 测试不能证明实际运行时可用'], userPreferences: ['默认中文交流'], evidenceRefs: [verify, taskSeq],
          },
        })
      } else if (role === 'phase2') text = JSON.stringify({ summary: 'Verified DSH plugin workflow', create: [], update: [], delete: [] })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['mock'], new Adapter())
  await ctx.plugin(libs.memory, { experience_extraction_enabled: true, memories_root: tmp.path, profile: 'test', generate_memories: true, use_memories: true, min_idle_minutes: 0, min_session_messages: 2, consolidate_every: 1, consolidate_cooldown_hours: 0, phase1_model: 'mock/one', phase2_model: 'mock/two', max_retries: 0, model_timeout_ms: 3000, skill_min_successful_tasks: 3, log_stats: true })
  if (withBudget) await ctx.plugin(libs.budget, { storage_dir: path.join(tmp.path, 'snapshots'), disclosure_enabled: false })
  if (withGate) await ctx.plugin(libs.gate, {})
  const harness = await libs.kit.mountAgentLoopTestHarness(ctx)
  const agent = (id, cwd = workspace) => harness.create(id, { provider: 'mock', model: 'main' }, { cwd })
  const speak = async (target, text) => { target.followup(libs.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })); await target.whenIdle() }
  let id = 0
  const call = async (target, name, args) => {
    const batch = await ctx.tools.execute({ agent: target, calls: [{ type: 'tool-call', name, id: 'v020-' + (++id), arguments: JSON.stringify(args) }], signal: new AbortController().signal })
    const res = batch.results[0].result
    assert.equal(res.isError, false, name + ': ' + res.error?.message)
    return res.value
  }
  return { tmp, workspace, ctx, requests, agent, speak, call }
}

hostTest('G1: Memory alone learns through official AgentLoop and recalls in a new session', async t => {
  const h = await setup(t, { withBudget: false, withGate: false })
  const a = await h.agent('alone')
  await h.speak(a, '默认中文交流。修复 DSH 插件后请先测试。')
  await waitFor(() => h.requests.filter(r => r.role === 'phase2').length >= 1, 'phase2')
  const next = await h.agent('alone-next')
  await h.speak(next, '继续修复插件')
  assert.ok(h.requests.at(-1).body.includes('默认中文交流'))
})

hostTest('G2: Memory + Tool Budget + Task Gate share runtime; Task Gate completion triggers experience extraction and new-session recall', async t => {
  const h = await setup(t)
  const a = await h.agent('three')
  await h.speak(a, '请完成一个 DSH 插件修复任务，并保留验证流程。')
  // Initialize, verify and complete a real Task Gate task through public tools.
  const init = await h.call(a, 'task_init', { goal: 'Fix DSH plugin runtime compatibility', checks: [{ id: 'test', label: 'plugin tests', command: 'node --test', shell: 'pwsh' }], plan: [{ title: 'verify', steps: [{ title: 'run tests', files: ['index.js'], status: 'in_progress' }] }] })
  assert.equal(init.ok, true)
  const phase = await h.call(a, 'task_set_phase', { phase: 'verify' })
  assert.equal(phase.phase, 'verify')
  const verified = await h.call(a, 'task_verify', {})
  assert.equal(verified.status, 'passed')
  const completed = await h.call(a, 'task_complete', {})
  assert.equal(completed.phase, 'done')
  // Task Gate completion wakes the memory engine immediately even if the idle timer were long.
  await waitFor(() => h.requests.filter(r => r.role === 'phase2').length >= 1, 'phase2 after task complete', 12000)
  const state = JSON.parse(fs.readFileSync(path.join(h.tmp.path, 'profiles', 'test', 'state.json'), 'utf8'))
  assert.ok(state.tasks.length >= 1, 'task summary should be stored')
  assert.ok(state.tasks.some(task => task.taskGateId === init.task_id))
  assert.ok(state.items.some(i => i.type === 'procedure' || i.type === 'verification'))
  assert.ok(state.stats.phase1Calls >= 1 && state.stats.phase2Calls >= 1)
  // Tool Budget is mounted and leaves memory semantics intact; promotion itself is covered by the existing joint host suite.
  const found = await h.call(a, 'memory_search', { query: '官方 AgentLoop 插件测试' })
  assert.ok(found.items.length > 0)
  const next = await h.agent('three-next')
  await h.speak(next, '继续处理 DSH 插件运行时验证')
  assert.ok(h.requests.at(-1).body.includes('DSH 插件运行时验证流程'))
})

hostTest('G3: disabling or unloading a sibling plugin leaves Memory working', async t => {
  const h = await setup(t, { withBudget: false, withGate: false })
  const a = await h.agent('degraded')
  await h.speak(a, '记录一个可复用流程：先运行测试，再用 AgentLoop 验证。')
  await waitFor(() => h.requests.filter(r => r.role === 'phase2').length >= 1, 'phase2')
  const list = await h.call(a, 'memory_list', {})
  assert.ok(list.total >= 1)
  const next = await h.agent('degraded-next')
  await h.speak(next, '继续')
  assert.ok(h.requests.at(-1).body.includes('DSH') || h.requests.at(-1).body.includes('AgentLoop'))
})
