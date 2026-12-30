import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { mergeExecutionFacts, executionFactsInput, isUnverifiedFaultClaim, sanitizeRolloutFailures } from '../src/grounding.js'
import { normalizeConfig } from '../src/config.js'
import { Ledger } from '../src/ledger.js'
import { MemoryEngine } from '../src/engine.js'
import { tempRoot, cleanup, user, assistant, session } from './helpers.js'

test('execution grounding: config flag is validated and independent', () => {
  assert.equal(normalizeConfig({}).execution_grounding_integration_enabled, true)
  assert.equal(normalizeConfig({ execution_grounding_integration_enabled: false }).execution_grounding_integration_enabled, false)
  assert.throws(() => normalizeConfig({ execution_grounding_integration_enabled: 'no' }), /invalid_config/)
})

test('execution grounding: only runtime facts from the current batch are included, without raw output or args', () => {
  const facts = [
    { seq: 3, kind: 'verification', tool: 'pwsh', env: 'pwsh', status: 'success', exitCode: 0 },
    { seq: 9, kind: 'file_modified', tool: 'edit', env: 'edit', status: 'success', paths: ['index.js'] },
  ]
  const block = executionFactsInput(facts, new Set([3]), 1000)
  assert.match(block, /RUNTIME_CONFIRMED_FACTS/)
  assert.match(block, /\[seq 3\].*kind=verification.*tool=pwsh.*exit=0/)
  assert.doesNotMatch(block, /seq 9/)
  assert.doesNotMatch(block, /SECRET|npm test|stdout/)
  assert.equal(executionFactsInput(facts, new Set(), 1000), '')
})

test('execution grounding: assistant-only concrete fault claims are not persisted as facts', () => {
  const evidence = new Map([
    [1, { role: 'assistant', kind: 'assistant_final' }],
    [2, { role: 'tool', tool: 'pwsh', kind: 'tool_result', status: 'success' }],
    [3, { role: 'user', kind: 'user_request', text: '请验证工具是否可用？' }],
    [4, { role: 'user', text: '我确认工具通道不可用。' }],
    [5, { role: 'tool', tool: 'read', status: 'failed' }],
  ])
  assert.equal(isUnverifiedFaultClaim('工具通道不可用，所有工具都失败', [1], evidence, new Set([3]), new Set([2])), true)
  assert.equal(isUnverifiedFaultClaim('工具通道不可用，所有工具都失败', [1, 2], evidence, new Set([3]), new Set([2])), true)
  assert.equal(isUnverifiedFaultClaim('工具通道不可用，所有工具都失败', [1, 3], evidence, new Set([3]), new Set([2])), true)
  assert.equal(isUnverifiedFaultClaim('工具通道不可用', [4], evidence, new Set([4]), new Set()), false)
  assert.equal(isUnverifiedFaultClaim('read 工具失败', [5], evidence, new Set(), new Set([5])), false)
  assert.equal(isUnverifiedFaultClaim('edit 工具失败', [5], evidence, new Set(), new Set([5])), true)
  assert.equal(isUnverifiedFaultClaim('项目使用 pnpm 管理依赖', [1], evidence, new Set([3]), new Set([2])), false)
})

test('execution grounding: rollout failures without confirmed tool evidence are filtered', () => {
  const evidence = new Map([[1, { role: 'assistant' }]])
  const failures = [
    { symptom: '工具通道不可用', cause: '模型推测环境异常', solution: '继续尝试' },
    { symptom: '项目结构较复杂', cause: '说明性文字', solution: '补充文档' },
  ]
  const filtered = sanitizeRolloutFailures(failures, [1], evidence, new Set())
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].symptom, '项目结构较复杂')
})

test('execution grounding: Phase 1 receives runtime facts and drops an assistant-only fault claim', async () => {
  const cwd = path.resolve('.')
  const root = tempRoot('grounding-engine')
  const config = normalizeConfig({
    phase1_model: 'mock/one', phase2_model: 'mock/two', min_session_messages: 2,
    min_idle_minutes: 0, max_retries: 0, consolidate_every: 10, model_timeout_ms: 5000,
  })
  const ledger = new Ledger({ root, config })
  let phase1Input = ''
  const e = new MemoryEngine({
    ledger, config, profile: 'test',
    executionGrounding: () => ({ factsFor: () => [{ seq: 12, kind: 'verification', tool: 'pwsh', env: 'pwsh', status: 'success', exitCode: 0 }] }),
    mockModel: async (request) => {
      if (request.phase === 'phase1') {
        phase1Input = request.input
        return JSON.stringify({
          summary: 'runtime-checked', items: [
            { type: 'project_fact', content: '工具通道不可用，所有工具都失败。', confidence: 0.9, sourceSeqs: [13] },
            { type: 'verification', content: '测试通过', confidence: 0.9, sourceSeqs: [12] },
          ],
        })
      }
      return JSON.stringify({ summary: 'ok', create: [], update: [], delete: [] })
    },
  })
  try {
    const s = session(cwd)
    e.attach(s)
    assert.equal(e.ingest(s, user(10, '请修复并测试。')), true)
    assert.equal(e.ingest(s, { seq: 11, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-1', name: 'pwsh', arguments: '{"command":"npm test"}' } }), false)
    assert.equal(e.ingest(s, {
      seq: 12, type: 'tool/result',
      data: {
        turn: 1, step: 1,
        message: {
          role: 'tool', source: { kind: 'tool', callId: 'call-1' }, toolCallId: 'call-1', isError: false,
          content: [{ type: 'text', text: '3 passed' }],
        },
      },
    }), true)
    assert.equal(e.ingest(s, assistant(13, '工具通道不可用，无法继续。', { turn: 1, step: 1 })), true)
    await e.drain()
    assert.match(phase1Input, /RUNTIME_CONFIRMED_FACTS/)
    assert.match(phase1Input, /\[seq 12\].*kind=verification.*exit=0/)
    assert.ok(e.lastPhase1.dropped.includes('unverified_fault_claim'))
    assert.equal(e.lastPhase1.items.length, 1)
    assert.equal(e.lastPhase1.items[0].content, '测试通过')
  } finally {
    e.stop()
    await ledger.tail
    cleanup(root)
  }
})

const gateHarness = new URL('../../dsh-task-gate/test/grounding-helpers.js', import.meta.url)
test('joint PTC dispatch: Phase 1 uses actual child seq and rejects false passes and unrelated faults', {
  skip: !existsSync(gateHarness) && 'requires sibling Task Gate test harness',
}, async t => {
  const { createGroundingHarness, cleanupProject, results } = await import(gateHarness)
  const h = createGroundingHarness({ visibleTools: ['run_code'], config: { execution_grounding: { persist_verified_facts: false } } })
  const root = tempRoot('joint-ptc')
  const config = normalizeConfig({ phase1_model: 'mock/one', phase2_model: 'mock/two', min_session_messages: 2,
    min_idle_minutes: 0, max_retries: 0, consolidate_every: 10, model_timeout_ms: 5000 })
  const ledger = new Ledger({ root, config })
  let input
  const engine = new MemoryEngine({ ledger, config, profile: 'test', executionGrounding: () => h.service(),
    mockModel: async request => {
      if (request.phase !== 'phase1') return JSON.stringify({ summary: 'ok', create: [], update: [], delete: [] })
      input = request.input
      return JSON.stringify({ summary: 'result', items: [
        { type: 'verification', content: '测试通过', confidence: 0.9, sourceSeqs: [14] },
        { type: 'project_fact', content: '所有工具都失败。', confidence: 0.9, sourceSeqs: [14, 15] },
        { type: 'pitfall', content: 'pwsh 测试执行失败', confidence: 0.9, sourceSeqs: [14] },
      ] })
    } })
  t.after(async () => { engine.stop(); await ledger.tail; h.dispose(); cleanup(root); cleanupProject(h.root) })
  const s = h.session
  s.inheritedEventCount = 0
  s.events = []
  engine.attach(s)
  const both = async event => {
    engine.ingest(s, event, { schedule: false })
    await h.emit('session/event', s, event)
  }
  await both({ seq: 9, type: 'turn/start', data: { turn: 1 } })
  await both(user(10, '请执行测试。'))
  await both({ seq: 11, type: 'tool/call', data: { callId: 'outer', name: 'run_code', arguments: '{}' } })
  const child = { parentCallId: 'outer', rootCallId: 'outer', subCallId: 'inner', name: 'pwsh', arguments: { command: 'npm test' } }
  await both({ seq: 12, type: 'tool/ptc-dispatch-start', data: child })
  await h.emit('tools/result', { ...child, agent: h.agent, parent: {}, callId: 'inner' }, results.shell(1, 'SECRET_CHILD_OUTPUT'))
  await both({ seq: 14, type: 'tool/ptc-dispatch', data: { ...child, content: [{ type: 'text', text: 'SECRET_CHILD_OUTPUT' }] } })
  await both({ seq: 15, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'outer', content: [] } } })
  engine.ingest(s, assistant(16, '所有工具都失败。', { turn: 1, step: 1 }))
  await engine.drain()
  assert.match(input, /RUNTIME_CONFIRMED \[seq 14\] kind=verification tool=pwsh env=run_code status=failed exit=1/)
  assert.doesNotMatch(input, /SECRET_CHILD_OUTPUT/)
  assert.deepEqual(engine.lastPhase1.items.map(x => x.content), ['pwsh 测试执行失败'])
  assert.ok(engine.lastPhase1.dropped.includes('unconfirmed_verification'))
  assert.ok(engine.lastPhase1.dropped.includes('unverified_fault_claim'))
})

test('an older pass cannot confirm a pass after a failure or a write', () => {
  const events = new Map([1, 2].map(seq => [seq, { seq, role: 'tool', tool: 'pwsh', verificationPassed: true }]))
  const pass = { kind: 'verification', tool: 'pwsh', status: 'success', seq: 1 }
  const failed = { ...pass, status: 'failed', seq: 2 }
  const batch = mergeExecutionFacts(events, [pass, failed])
  assert.equal(batch.get(1).verificationPassed, false)
  assert.equal(batch.get(2).verificationPassed, false)
  assert.equal(mergeExecutionFacts(events, [{ ...pass, invalidatedByWrite: true }]).get(1).verificationPassed, false)
  assert.equal(events.get(1).verificationPassed, true)
})
