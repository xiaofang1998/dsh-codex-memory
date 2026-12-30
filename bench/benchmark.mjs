import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizeConfig, codePoints, estimateTokens } from '../src/config.js'
import { Ledger } from '../src/ledger.js'
import { MemoryEngine } from '../src/engine.js'
import { newState, addItem, addTaskSummary, activateTask, injectSelection, injectText, searchState, searchResult, render } from '../src/store.js'
import { projectId } from '../src/pathing.js'
import { buildTopics, buildSkills } from '../src/knowledge.js'
import { session, user, assistant, tempRoot, cleanup } from '../test/helpers.js'

const now = 1_700_000_000_000
const cwd = path.resolve('.')
const scope = 'project:' + projectId({ cwd }).id
const base = normalizeConfig({ experience_extraction_enabled: true, skill_distillation_enabled: true, max_entries: 5000, max_inject_chars: 3000, core_memory_max_chars: 1200, memory_index_max_chars: 1800, progressive_memory_enabled: true, relevance_ranking_enabled: true, min_idle_minutes: 0, min_session_messages: 2, consolidate_every: 1, consolidate_cooldown_hours: 0, max_retries: 0, model_timeout_ms: 2000 })
const legacy = normalizeConfig({ ...base, max_inject_chars: 6000, progressive_memory_enabled: false })

function seed(count) {
  const state = newState()
  const topics = ['serialization', 'tool-budget', 'task-gate', 'plugin-testing', 'memory-lifecycle', 'cordis', 'runtime-api', 'regression']
  for (let n = 0; n < count; n++) {
    const topic = topics[n % topics.length]
    const type = n % 9 === 0 ? 'procedure' : n % 11 === 0 ? 'preference' : 'project_fact'
    const content = (n % 17 === 0 ? 'Validated workflow for ' + topic + ': ' + 'run the official AgentLoop and plugin tests before release. ' : 'Project note ' + n + ' about ' + topic + ': ' + 'stable implementation detail for retrieval. ') + 'detail '.repeat(16)
    addItem(state, { type, content, tags: [topic, 'dsh'], key: 'seed-' + n, scope, sourceKind: n % 11 === 0 ? 'explicit' : 'transcript', via: n % 11 === 0 ? 'user' : 'consolidation', confidence: 0.92 }, base, now - (n % 30) * 86400000)
  }
  // Add reusable task summaries and one repeated workflow cluster.
  for (let n = 0; n < 3; n++) {
    addTaskSummary(state, {
      scope, sessionId: 'seed-task-' + n, task: 'Validate DSH plugin runtime behavior ' + n, outcome: 'success',
      summary: 'Probe the runtime, run unit tests, then validate through official AgentLoop and joint regressions.',
      keywords: ['dsh', 'plugin-testing', 'agentloop', 'runtime-verification'], importantFiles: ['index.js', 'test/host.test.js'],
      successfulApproaches: ['Probe runtime API', 'Run plugin tests', 'Use official AgentLoop', 'Run joint regression'],
      failuresAndFixes: [{ symptom: 'Mock tests pass but real registration fails', cause: 'mock hides runtime behavior', solution: 'verify with official AgentLoop' }],
      verification: [{ command: 'node --test test/host.test.js', result: '53 passed' }], reusableKnowledge: ['Mock-only tests do not prove runtime compatibility'],
    }, base, now - n * 1000)
    const task = state.tasks.at(-1); task.status = 'active'; task.lastVerifiedAt = now
  }
  return state
}

function measure(fn, iterations = 100) {
  const started = process.hrtime.bigint()
  let value
  for (let i = 0; i < iterations; i++) value = fn()
  return { value, ms: Number(process.hrtime.bigint() - started) / 1e6 / iterations }
}

const results = { generatedAt: new Date().toISOString(), config: { newInjectionBudget: base.max_inject_chars, coreBudget: base.core_memory_max_chars, indexBudget: base.memory_index_max_chars, legacyInjectionBudget: legacy.max_inject_chars }, scenarios: [] }

for (const count of [10, 100, 500, 2000]) {
  const state = seed(count)
  const context = { taskText: 'fix dsh plugin serialization runtime regression', paths: ['src/registry.js'], errors: ['ERR_MODULE_NOT_FOUND'] }
  const newSel = measure(() => injectSelection(state, base, scope, { context }), 20)
  const legacyText = measure(() => injectText(state, legacy, scope, legacy.max_inject_chars), 20)
  const disabled = injectSelection(state, { ...base, use_memories: false }, scope, { context })
  const search = measure(() => searchResult(state, scope, 'plugin testing AgentLoop regression', 5, base, context), 20)
  const topicSel = injectSelection(state, base, scope, { context })
  const topics = buildTopics(state, scope, base, now)
  const skills = buildSkills(state, scope, base, now)
  results.scenarios.push({
    memories: count,
    legacyInjectionChars: codePoints(legacyText.value),
    newInjectionChars: newSel.value.chars,
    newInjectionBudgetRespected: newSel.value.chars <= base.max_inject_chars,
    disabledInjectionChars: disabled.chars,
    newMainPathAssemblyMs: Number(newSel.ms.toFixed(3)),
    legacyMainPathAssemblyMs: Number(legacyText.ms.toFixed(3)),
    searchMs: Number(search.ms.toFixed(3)),
    searchHits: search.value.rows.length,
    searchHitIds: search.value.rows.map(r => r.i.id),
    coreIds: newSel.value.coreIds.length,
    indexIds: newSel.value.indexIds.length,
    topics: topics.length,
    skillCandidates: skills.length,
    renderChars: codePoints(render(state, base, { viewScope: scope }).files['MEMORY.md']),
    injectCharsDelta: newSel.value.chars - codePoints(legacyText.value),
  })
}

// Simulated task: without memory vs legacy injection vs new layered injection + on-demand reads.
const state = seed(500)
const context = { taskText: 'fix DSH plugin serialization runtime regression', paths: ['src/registry.js'], errors: ['ERR_MODULE_NOT_FOUND'] }
const query = 'plugin testing AgentLoop runtime verification'
const legacyPrompt = injectText(state, legacy, scope, legacy.max_inject_chars)
const newPrompt = injectSelection(state, base, scope, { context })
const search = searchResult(state, scope, query, 5, base, context)
const topEntry = search.rows[0]?.i
const topDetail = topEntry ? render(state, base, { viewScope: scope }).manual : ''
const onDemand = '\n' + JSON.stringify(search.rows.slice(0, 3).map(r => ({ id: r.i.id, content: r.i.content }))) + (topEntry ? '\n' + topDetail.slice(0, 1200) : '')
results.taskComparison = {
  noMemoryModelInputChars: 0,
  legacyInjectionModelInputChars: codePoints(legacyPrompt),
  layeredInjectionModelInputChars: newPrompt.chars,
  layeredInjectionPlusOnDemandReadChars: newPrompt.chars + codePoints(onDemand),
  layeredSavesVsLegacyPercent: Math.round((1 - newPrompt.chars / Math.max(1, codePoints(legacyPrompt))) * 1000) / 10,
  onDemandSearchHits: search.rows.length,
  relevantHit: search.rows.some(r => r.i.tags.includes('plugin-testing') || r.i.content.includes('AgentLoop')),
  topEntry: topEntry ? { id: topEntry.id, type: topEntry.type, content: topEntry.content } : null,
}

// Deterministic mock Phase 1 / Phase 2 cost and hit-rate comparison through the real engine.
const root = tempRoot('v020-bench')
try {
  const c = normalizeConfig({ ...base, phase1_model: 'mock/one', phase2_model: 'mock/two', max_entries: 100, max_model_input_chars: 8000, max_model_output_chars: 12000 })
  const ledger = new Ledger({ root, config: c })
  const calls = []
  const model = async req => {
    calls.push(req)
    if (req.phase === 'phase1') return JSON.stringify({ summary: 'bench episode', items: [{ type: 'procedure', content: 'Use official AgentLoop after plugin tests', confidence: 0.95, key: 'bench/plugin', sourceSeqs: [0] }], rollout: { task: 'Benchmark plugin verification', outcome: 'success', summary: 'Plugin test and runtime verification passed.', keywords: ['dsh', 'plugin-testing'], successfulApproaches: ['run node --test', 'run AgentLoop'], verification: [{ command: 'node --test', result: 'passed' }] } })
    return JSON.stringify({ summary: 'Consolidated benchmark note', create: [], update: [], delete: [] })
  }
  const engine = new MemoryEngine({ ledger, config: c, profile: 'test', mockModel: model })
  const s = session(cwd, 'bench-session'), w = engine.attach(s)
  engine.ingest(s, user(0, 'Fix the DSH plugin and verify through AgentLoop'), { schedule: false })
  engine.ingest(s, assistant(1, 'Done'), { schedule: false })
  await engine.drain()
  const st = ledger.snapshotSync()
  const phase1 = calls.filter(x => x.phase === 'phase1')
  const phase2 = calls.filter(x => x.phase === 'phase2')
  const bgInputChars = calls.reduce((n, x) => n + codePoints(x.input), 0)
  const bgOutputChars = phase1.length * 900 + phase2.length * 120
  const reopened = new Ledger({ root, config: c }).snapshotSync()
  const recalled = injectText(reopened, c, scope)
  results.backgroundCost = {
    phase1Calls: st.stats.phase1Calls,
    phase2Calls: st.stats.phase2Calls,
    phase1InputChars: phase1.reduce((n, x) => n + codePoints(x.input), 0),
    phase2InputChars: phase2.reduce((n, x) => n + codePoints(x.input), 0),
    backgroundModelInputChars: bgInputChars,
    estimatedInputTokens: estimateTokens(calls.map(x => x.input).join('\n')),
    estimatedOutputTokens: estimateTokens('x'.repeat(bgOutputChars)),
    storedItems: st.items.length,
    storedTasks: st.tasks.length,
    recallHit: recalled.includes('official AgentLoop') || recalled.includes('Benchmark plugin verification'),
    recallInjectionChars: codePoints(recalled),
    skippedConsolidations: st.stats.skippedConsolidations,
  }
  engine.stop(); await ledger.tail
} finally { cleanup(root) }

const out = path.resolve('bench/results-v0.2.json')
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, JSON.stringify(results, null, 2))
console.log(JSON.stringify(results, null, 2))
