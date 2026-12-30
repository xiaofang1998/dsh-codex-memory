import crypto from 'node:crypto'
import { clip, codePoints, estimateTokens, validModelRoute } from './config.js'
import { redact } from './sanitize.js'
import { projectId as getProjectId, sha } from './pathing.js'
import {
  TYPES, MemoryError, USER_SCOPE, addItem, updateItem, addRollout, bumpError,
  compactError, usableItems, isSafeScope, normalizeTags, comparePriority, isDeletedContent,
  normalizeKey, normalizeEvidence, normalizeEvidenceRefs, replacePendingCandidate, addTaskSummary,
  activateTask, refreshKnowledge,
} from './store.js'
import {
  userEvent, assistantEvent, toolCallInfo, toolResultEvent, eventLine, cacheToolResult,
  isMemoryTool, summarizeToolResult,
} from './events.js'
import { maintainState } from './lifecycle.js'
import { mergeExecutionFacts, executionFactsInput, isUnverifiedFaultClaim, sanitizeRolloutFailures } from './grounding.js'

import { extractionPrompt, reviewPrompt, durableCandidate, sourceExcerpt, canCompare } from './policy.js'

function cleanModelText(s) {
  return redact(String(s ?? '')).replace(/<\/?[A-Za-z][^>]{0,80}>/g, ' ').replace(/\{\{|\}\}/g, ' ').replace(/\r\n?/g, '\n').trim()
}
function isObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v) }
function onlyKeys(v, allowed) { return Object.keys(v).every(k => allowed.includes(k)) }
function abortable(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) { promise.catch?.(() => {}); return Promise.reject(signal.reason ?? new Error('aborted')) }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}
function delay(ms, signal) {
  let timer
  const promise = new Promise((resolve, reject) => {
    timer = setTimeout(resolve, Math.min(Math.max(0, ms), 2147483647))
    timer.unref?.()
    if (signal) {
      const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')) }
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true })
      promise.finally(() => signal.removeEventListener('abort', onAbort)).catch(() => {})
    }
  })
  return promise
}
function latestSeq(item) { return Math.max(-1, ...(item.events ?? []).map(e => Number.isInteger(e.seq) ? e.seq : -1), ...(item.evidence ?? []).map(e => Number.isInteger(e.seq) ? e.seq : -1)) }

function mergePhase1Candidates(items, scope, dropped) {
  const groups = new Map()
  for (const item of items) {
    const groupKey = JSON.stringify([scope, item.type, item.key])
    const group = groups.get(groupKey)
    if (group) group.push(item); else groups.set(groupKey, [item])
  }
  const merged = []
  for (const group of groups.values()) {
    const byContent = new Map()
    for (const item of group) {
      const prior = byContent.get(item.content)
      if (!prior) { byContent.set(item.content, { ...item, events: normalizeEvidence(item.events), evidence: normalizeEvidenceRefs(item.evidence) }); continue }
      prior.confidence = Math.max(prior.confidence, item.confidence)
      prior.tags = [...new Set([...prior.tags, ...item.tags])]
      prior.events = normalizeEvidence([...prior.events, ...item.events])
      prior.evidence = normalizeEvidenceRefs([...prior.evidence, ...item.evidence])
    }
    const candidates = [...byContent.values()]
    if (candidates.length === 1) { merged.push(candidates[0]); continue }
    const ranked = candidates.map(item => ({ item, latest: latestSeq(item) })).sort((a, b) => b.latest - a.latest)
    if (ranked[0].latest < 0 || ranked[0].latest === ranked[1].latest) { dropped.push('ambiguous_same_batch_key_conflict'); continue }
    merged.push(ranked[0].item)
  }
  const byTypeContent = new Map()
  for (const item of merged) {
    const marker = JSON.stringify([item.type, item.content])
    const prior = byTypeContent.get(marker)
    if (!prior) { byTypeContent.set(marker, item); continue }
    const newer = latestSeq(item) - latestSeq(prior)
    if (newer > 0 || (newer === 0 && String(item.key ?? '') < String(prior.key ?? ''))) byTypeContent.set(marker, item)
  }
  return [...byTypeContent.values()]
}

function cleanList(values, max = 12, length = 260) {
  const out = []
  for (const v of Array.isArray(values) ? values : []) {
    if (typeof v !== 'string') continue
    const s = clip(cleanModelText(v).replace(/\s+/g, ' '), length)
    if (s && !out.includes(s)) out.push(s)
    if (out.length >= max) break
  }
  return out
}
function cleanFailures(values) {
  const out = []
  for (const v of Array.isArray(values) ? values : []) {
    if (!isObject(v)) continue
    const e = { symptom: clip(cleanModelText(v.symptom), 260), cause: clip(cleanModelText(v.cause), 260), solution: clip(cleanModelText(v.solution), 320) }
    if (!e.symptom && !e.solution) continue
    out.push(e)
    if (out.length >= 8) break
  }
  return out
}
function cleanVerification(values) {
  const out = []
  for (const v of Array.isArray(values) ? values : []) {
    if (!isObject(v)) continue
    const e = { command: clip(cleanModelText(v.command), 260), result: clip(cleanModelText(v.result), 260) }
    if (!e.command && !e.result) continue
    out.push(e)
    if (out.length >= 8) break
  }
  return out
}
function normalizeOutcome(value) { return ['success', 'partial', 'failed', 'uncertain'].includes(value) ? value : 'uncertain' }
function normalizeRollout(raw) {
  if (!isObject(raw)) return null
  const task = clip(cleanModelText(raw.task), 240)
  const summary = clip(cleanModelText(raw.summary ?? raw.taskSummary), 2400)
  if (!task && !summary) return null
  const evidenceRefs = (Array.isArray(raw.evidenceRefs) ? raw.evidenceRefs : []).filter(Number.isInteger).slice(0, 12)
  return {
    task: task || clip(summary, 120), outcome: normalizeOutcome(raw.outcome), summary,
    keywords: cleanList(raw.keywords, 12, 64), importantFiles: cleanList(raw.importantFiles, 16, 300),
    successfulApproaches: cleanList(raw.successfulApproaches, 12, 360), failuresAndFixes: cleanFailures(raw.failuresAndFixes),
    verification: cleanVerification(raw.verification), reusableKnowledge: cleanList(raw.reusableKnowledge, 12, 360),
    userPreferences: cleanList(raw.userPreferences, 12, 360), evidenceRefs,
  }
}
function parseRollout(parsed) {
  if (isObject(parsed.rollout)) return normalizeRollout(parsed.rollout)
  if (typeof parsed.task === 'string' || typeof parsed.taskSummary === 'string') {
    return normalizeRollout({
      task: parsed.task, outcome: parsed.outcome, summary: parsed.taskSummary ?? parsed.summary,
      keywords: parsed.keywords, importantFiles: parsed.importantFiles, successfulApproaches: parsed.successfulApproaches,
      failuresAndFixes: parsed.failuresAndFixes, verification: parsed.verification, reusableKnowledge: parsed.reusableKnowledge,
      userPreferences: parsed.userPreferences, evidenceRefs: parsed.evidenceRefs,
    })
  }
  return null
}
function reviewableNote(i, scope) {
  return i.valid && i.scope === scope && !i.pinned && !['archived', 'stale', 'deleted'].includes(i.status)
    && i.sourceKind !== 'explicit' && i.via !== 'user' && i.via !== 'corrected'
}
function reviewableTask(t, scope) {
  return t.scope === scope && ['active', 'provisional'].includes(t.status)
}
function taskManifest(state, scope) {
  const items = (state.items ?? []).filter(i => reviewableNote(i, scope))
    .map(i => ({ id: i.id, version: i.version, type: i.type, key: i.key ?? '' })).sort((a, b) => a.id.localeCompare(b.id))
  const tasks = (state.tasks ?? []).filter(t => reviewableTask(t, scope)).map(t => ({ id: t.id, version: t.version, status: t.status })).sort((a, b) => a.id.localeCompare(b.id))
  const tombstones = (state.tombstones ?? []).filter(t => t.scope === scope).map(t => t.id).sort()
  return { hash: sha(JSON.stringify({ items, tasks, tombstones }), 32), items, tasks }
}

export class MemoryEngine {
  constructor({ ledger, config, profile, now = () => Date.now(), llm = null, logger = null, mockModel = null, persistence = null, taskGate = null, executionGrounding = null, retrieval = null, usage = null }) {
    this.ledger = ledger; this.config = config; this.profile = profile; this.now = now
    Object.defineProperty(this, 'llm', { get: () => typeof llm === 'function' ? llm() : llm, enumerable: true })
    this.logger = logger; this.mockModel = mockModel; this.calls = []
    this.taskGate = taskGate; this.executionGrounding = executionGrounding; this.retrieval = retrieval; this.usage = usage
    Object.defineProperty(this, 'persistence', { get: () => typeof persistence === 'function' ? persistence() : persistence, set: v => { persistence = v }, enumerable: true })
    this.stopped = false; this.busy = null; this.timer = null; this.timerAt = 0; this.started = false
    this.live = new Map(); this.waiting = new Map(); this.aborts = new Set(); this.generation = new Map(); this.agents = () => []
    this.projectIdFor = session => { try { return getProjectId(session?.header)?.id } catch { return undefined } }
  }
  stop() {
    this.stopped = true
    if (this.timer) { clearTimeout(this.timer); this.timer = null; this.timerAt = 0 }
    for (const w of this.waiting.values()) { if (w.timer) clearTimeout(w.timer); w.timer = null }
    this.waiting.clear()
    for (const ac of this.aborts) ac.abort(new MemoryError('stopped', 503))
    this.aborts.clear()
  }
  invalidateScope(scope) { this.generation.set(scope, (this.generation.get(scope) ?? 0) + 1) }
  generationOf(scope) { return this.generation.get(scope) ?? 0 }
  fail(phase, err) {
    const code = compactError(err?.code && /^[a-z][a-z0-9_]{1,63}$/.test(err.code) ? err.code : 'internal_error')
    this.calls.push({ phase, code })
    this.logger?.warn?.(`codex-memory ${phase}: ${code}`)
  }
  eligible(header) {
    return !!header && header.origin !== 'subagent' && header.origin !== 'side' && (header.delegationDepth ?? 0) === 0 && !header.isSeeded && header.parentSession === undefined
  }
  attach(session) {
    if (!session?.header?.id) return null
    const id = session.header.id
    const prior = this.live.get(id)
    if (prior && prior.session === session) return prior
    const w = { id, session, header: session.header, events: new Map(), chars: 0, agentId: null, batchBoundary: null, toolCalls: new Map(), toolResults: new Map() }
    this.live.set(id, w)
    return w
  }
  onCreated(session) { this.attach(session) }
  onAgent(agent) {
    const w = this.attach(agent?.session), id = w?.id ?? agent?.id ?? agent?.session?.id
    if (!id) return
    if (w) w.agentId = agent.id ?? id
    const wait = this.waiting.get(id); if (wait && agent?.status === 'running' && wait.timer) { clearTimeout(wait.timer); wait.timer = null }
  }
  findAgent(id) {
    try { return this.agents().find(a => a.id === id || a.session?.id === id || a.session?.header?.id === id) ?? null } catch { return null }
  }
  taskGateFor(session) {
    if (!this.config.task_gate_integration_enabled) return null
    try {
      const service = typeof this.taskGate === 'function' ? this.taskGate() : this.taskGate
      return service?.current?.(session) ?? null
    } catch { return null }
  }
  executionFactsFor(session) {
    if (!this.config.execution_grounding_integration_enabled) return []
    try {
      const service = typeof this.executionGrounding === 'function' ? this.executionGrounding() : this.executionGrounding
      const facts = service?.factsFor?.(session, { limit: 40 })
      return Array.isArray(facts) ? facts : []
    } catch { return [] }
  }
  onToolResult(exec, result) {
    try {
      if (!exec?.agent?.session || isMemoryTool(exec.name)) return
      if (!this.config.generate_memories && !this.config.use_memories) return
      const w = this.attach(exec.agent.session); if (!w) return
      const cached = cacheToolResult(exec, result)
      if (!cached) return
      if (w.toolResults.size >= 64) w.toolResults.delete(w.toolResults.keys().next().value)
      w.toolResults.set(cached.callId, cached)
      if (exec.name === 'task_complete' && result?.isError === false && this.config.task_gate_integration_enabled) this.onTaskGateComplete(exec.agent.session)
    } catch (err) { this.fail('tool-result', err) }
  }
  onTaskGateComplete(session) {
    if (this.stopped || !this.config.generate_memories) return
    const w = this.attach(session); if (!w) return
    let wait = this.waiting.get(w.id)
    if (!wait) { wait = { id: w.id, session: w.session, timer: null, running: false }; this.waiting.set(w.id, wait) }
    if (wait.timer) { clearTimeout(wait.timer); wait.timer = null }
    wait.session = w.session; wait.due = this.now(); wait.immediate = true
    if (this.findAgent(w.id)?.status !== 'running') this.armSession(wait, 0)
  }
  extractEvent(event, w) {
    if (!event || !Number.isInteger(event.seq) || event.seq < 0) return null
    const user = userEvent(event)
    if (user) return { ...user, seq: event.seq, text: clip(user.text, this.config.max_model_input_chars) }
    const assistant = assistantEvent(event)
    if (assistant) return { ...assistant, seq: event.seq, text: clip(assistant.text, this.config.max_model_input_chars) }
    if (!this.config.tool_evidence_enabled) return null
    if (event.type === 'tool/ptc-dispatch' && this.config.execution_grounding_integration_enabled && this.executionGrounding) {
      const name = event.data?.name
      if (typeof name !== 'string' || !name || isMemoryTool(name)) return null
      // Grounding may receive this event after Memory. Join it at extraction.
      return { role: 'tool', ptc: true, tool: name, status: 'unknown', seq: event.seq, text: 'PTC' }
    }
    if (event.type !== 'tool/result') return null
    const d = event.data, msg = d?.message
    const callId = msg?.toolCallId ?? msg?.source?.callId ?? d?.callId ?? null
    const cache = callId ? w?.toolResults.get(callId) : null
    const call = callId ? w?.toolCalls.get(callId) : null
    const tool = cache?.name ?? call?.tool ?? 'tool'
    if (isMemoryTool(tool)) return null
    const tg = /^task_/.test(tool) ? this.taskGateFor(w.session) : null
    const ev = toolResultEvent(event, { cache, call, taskGate: tg, limit: this.config.max_evidence_chars_by_event })
    if (!ev) return null
    return { ...ev, seq: event.seq, text: ev.summary, summary: clip(ev.summary, this.config.max_evidence_chars_by_event) }
  }
  ingest(session, event, { schedule = true } = {}) {
    if (!this.config.generate_memories || !this.eligible(session.header)) return false
    if (!event || !Number.isInteger(event.seq) || event.seq < (session.inheritedEventCount ?? 0)) return false
    const w = this.attach(session); if (!w || w.header.id !== session.header.id) return false
    if (event.type === 'tool/call') {
      const call = toolCallInfo(event)
      if (!call) return false
      if (w.toolCalls.size >= 64) w.toolCalls.delete(w.toolCalls.keys().next().value)
      w.toolCalls.set(call.callId, call)
      return false
    }
    const e = this.extractEvent(event, w); if (!e) return false
    const prior = w.events.get(event.seq); if (prior) w.chars -= prior.text.length
    w.events.set(event.seq, { ...e, seq: event.seq }); w.chars += e.text.length
    while (w.chars > this.config.max_session_chars && w.events.size > 1) {
      const oldest = Math.min(...w.events.keys()), ent = w.events.get(oldest); w.chars -= ent.text.length; w.events.delete(oldest)
    }
    if (schedule) this.scheduleSession(w)
    return true
  }
  onEvent(session, event) {
    try {
      if (this.ingest(session, event)) return
      if (event?.type === 'tool/call' && this.config.generate_memories) this.ingest(session, event, { schedule: false })
    } catch (err) { this.fail('ingress', err) }
  }
  onStatus(agent, status) {
    const id = agent?.session?.header?.id ?? agent?.id; if (!id) return
    const w = this.attach(agent.session)
    if (w && (agent.id || id)) w.agentId = agent.id ?? id
    if (status === 'running') { const wait = this.waiting.get(id); if (wait?.timer) { clearTimeout(wait.timer); wait.timer = null }; return }
    if (status !== 'idle') return
    if (w && this.resumeOnIdle) {
      this.resumeOnIdle = false
      this.scheduleConsolidate(0)
    }
    if (!w?.events.size) return
    let waiting = this.waiting.get(id)
    if (!waiting) { waiting = { id, session: w.session, timer: null, running: false }; this.waiting.set(id, waiting) }
    if (waiting.timer) clearTimeout(waiting.timer)
    waiting.timer = null; waiting.session = w.session
    const immediate = waiting.immediate === true
    waiting.immediate = false
    waiting.due = immediate ? this.now() : this.now() + this.config.min_idle_minutes * 60000
    this.armSession(waiting, Math.max(0, waiting.due - this.now()))
  }
  scheduleSession(w) {
    if (this.stopped || !this.config.generate_memories) return
    let wait = this.waiting.get(w.id)
    if (!wait) { wait = { id: w.id, session: w.session, timer: null, running: false }; this.waiting.set(w.id, wait) }
    wait.session = w.session; wait.due = this.now() + this.config.min_idle_minutes * 60000; wait.immediate = false
    if (wait.timer) clearTimeout(wait.timer)
    wait.timer = null
    if (this.findAgent(w.id)?.status === 'running') return
    this.armSession(wait, this.config.min_idle_minutes * 60000)
  }
  armSession(w, ms) {
    if (this.stopped || this.findAgent(w.id)?.status === 'running') return
    w.timer = setTimeout(() => { w.timer = null; void this.wakeSession(w).catch(err => this.fail('timer', err)) }, Math.min(Math.max(0, ms), 2147483647))
    w.timer.unref?.()
  }
  async wakeSession(w) {
    if (this.stopped || this.waiting.get(w.id) !== w || w.running) return
    if (this.now() < w.due) { this.armSession(w, w.due - this.now()); return }
    const agent = this.findAgent(w.id)
    if (agent && agent.status === 'running') return
    w.running = true
    try { await this.drain() } catch (err) { this.fail('timer', err) } finally { w.running = false }
  }
  episodes(w) {
    const ents = [...w.events.values()].sort((a, b) => a.seq - b.seq)
    const eps = []
    for (let n = 0; n < ents.length; n++) {
      const u = ents[n]; if (u.role !== 'user') continue
      let a = null
      for (let j = n + 1; j < ents.length && ents[j].role !== 'user'; j++) if (ents[j].role === 'assistant') a = ents[j]
      if (a) eps.push({ user: u, assistant: a })
    }
    return eps
  }
  releaseEvents(w, seqs) {
    for (const seq of seqs) {
      const ent = w.events.get(seq)
      if (ent) { w.chars = Math.max(0, w.chars - ent.text.length); w.events.delete(seq) }
      w.toolCalls.delete(seq)
    }
  }
  async recordModelUsage(route, input, output, error = null) {
    const phase = route.phase === 'phase1_model' ? 'phase1' : 'phase2'
    try {
      await this.ledger.transact(state => {
        state.stats[phase + 'Calls'] = (state.stats[phase + 'Calls'] ?? 0) + 1
        state.stats.modelInputChars = (state.stats.modelInputChars ?? 0) + codePoints(input)
        state.stats.modelOutputChars = (state.stats.modelOutputChars ?? 0) + codePoints(output ?? '')
        state.stats.estimatedInputTokens = (state.stats.estimatedInputTokens ?? 0) + estimateTokens(input)
        state.stats.estimatedOutputTokens = (state.stats.estimatedOutputTokens ?? 0) + estimateTokens(output ?? '')
        if (error) { state.stats.lastError = compactError(error.code ?? 'model_failed'); state.stats.lastErrorAt = new Date(this.now()).toISOString() }
      })
    } catch (err) { this.fail('usage', err) }
  }
  taskGateInput(session) {
    const tg = this.taskGateFor(session)
    if (!tg) return ''
    const checks = Array.isArray(tg.last_verify?.checks) ? tg.last_verify.checks.map(c => c.id + ':' + (c.passed ? 'pass' : 'fail')).join(',') : ''
    const files = Array.isArray(tg.scope_coverage?.current_files) ? tg.scope_coverage.current_files.slice(0, 10) : []
    const parts = [
      tg.task_id && 'task_id=' + tg.task_id, tg.goal && 'goal=' + clip(tg.goal, 240), tg.phase && 'phase=' + tg.phase,
      tg.verification_passed !== undefined && 'verification_passed=' + tg.verification_passed,
      tg.completion?.verification && 'completion=' + tg.completion.verification,
      checks && 'checks=' + checks, files.length && 'files=' + files.join(','),
      Array.isArray(tg.blockers) && tg.blockers.length && 'blockers=' + tg.blockers.map(b => clip(String(b.reason ?? b), 100)).join('; '),
    ].filter(Boolean)
    return parts.length ? 'TASK_GATE: ' + parts.join('; ') : ''
  }
  async phase1Job(w) {
    const session = w.session, id = w.id
    const all = this.episodes(w)
    let boundary = w.batchBoundary ?? null
    if (boundary !== null && !all.some(ep => ep.assistant.seq <= boundary)) boundary = w.batchBoundary = null
    if (boundary === null) {
      if (all.length * 2 < this.config.min_session_messages) return false
      let opening = -1
      for (const seq of w.events.keys()) if (seq > opening) opening = seq
      boundary = w.batchBoundary = opening
    }
    const eps = all.filter(ep => ep.assistant.seq <= boundary)
    if (!eps.length) return false
    const max = this.config.max_model_input_chars
    const facts = this.config.tool_evidence_enabled ? this.executionFactsFor(session) : []
    const batchEvents = mergeExecutionFacts(w.events, facts)
    for (const [seq, event] of batchEvents) if (event.ptc && !event.summary) batchEvents.delete(seq)
    const maxEvidence = Math.max(256, this.config.max_evidence_chars)
    const selected = []
    let evidenceChars = 0
    for (const ep of eps) {
      const prefix = 'USER [seq ' + ep.user.seq + ']: ', middle = '\nASSISTANT [seq ' + ep.assistant.seq + ']: '
      let userText = ep.user.text, assistantText = ep.assistant.text
      const allEvents = [...batchEvents.values()].filter(e => e.seq > ep.user.seq && e.seq < ep.assistant.seq && e.role === 'tool').sort((a, b) => a.seq - b.seq)
      const toolLines = []
      for (const e of allEvents) {
        if (evidenceChars >= maxEvidence) break
        const line = clip(eventLine(e), Math.min(this.config.max_evidence_chars_by_event, Math.max(64, maxEvidence - evidenceChars)))
        if (!line) continue
        toolLines.push({ seq: e.seq, line })
        evidenceChars += codePoints(line)
      }
      // Fit the user message plus the final answer first, then add bounded tool evidence.
      const baseOverhead = codePoints(prefix + middle)
      if (baseOverhead + 2 > max) continue
      const available = max - baseOverhead
      if (codePoints(userText) + codePoints(assistantText) > available) {
        const userBudget = Math.max(16, Math.min(codePoints(userText), Math.floor(available * 0.55)))
        userText = clip(userText, userBudget)
        assistantText = clip(assistantText, Math.max(0, available - codePoints(userText)))
      }
      let toolText = ''
      const toolSeqs = []
      for (const { line, seq } of toolLines) {
        const candidate = toolText ? '\n' + line : line
        if (codePoints(prefix + userText + toolText + candidate + middle + assistantText) > max) continue
        toolText += candidate
        toolSeqs.push(seq)
      }
      if (codePoints(userText) < 1 || codePoints(assistantText) < 1) continue
      const part = prefix + userText + (toolText ? '\n' + toolText : '') + middle + assistantText
      const next = [...selected.map(item => item.part), part].join('\n\n')
      if (codePoints(next) > max) { if (selected.length) break; selected.push({ ...ep, part: clip(part, max, '') }); break }
      selected.push({ ...ep, part, toolSeqs })
      if (codePoints(next) >= max * 0.75) break
    }
    if (!selected.length) return false
    const selectedEventMap = new Map()
    for (const ep of selected) for (const [seq, ev] of batchEvents) if (seq >= ep.user.seq && seq <= ep.assistant.seq) selectedEventMap.set(seq, ev)
    const selectedEvents = [...selectedEventMap.values()].sort((a, b) => a.seq - b.seq)
    const route = await this.modelRoute('phase1_model', id)
    if (!route) { await this.recordRouteFailure('phase1', id, session.header); return false }
    let input = selected.map(ep => ep.part).join('\n\n')
    const taskGate = this.taskGateInput(session)
    if (taskGate && codePoints(input + '\n\n' + taskGate) <= max) input += '\n\n' + taskGate
    const confirmedToolSeqs = new Set(selectedEvents
      .filter((ev) => ev.role === 'tool' && ['success', 'failed'].includes(ev.status))
      .map((ev) => ev.seq))
    const userSeqs = new Set(selected.map(ep => ep.user.seq))
    // Only cite events actually included in the bounded model input.
    const allSeqs = new Set(selected.flatMap(ep => [ep.user.seq, ep.assistant.seq, ...(ep.toolSeqs ?? [])]))
    const runtimeFacts = executionFactsInput(facts, allSeqs, Math.min(1400, Math.max(256, Math.floor(max * 0.2))))
    if (runtimeFacts && codePoints(input + '\n\n' + runtimeFacts) <= max) input += '\n\n' + runtimeFacts
    let out
    try {
      out = await this.callModel(route, extractionPrompt(this.config), input)
      await this.recordModelUsage(route, input, out)
    } catch (err) {
      await this.recordModelUsage(route, input, '', err)
      if (!this.stopped && err?.code !== 'stopped') await this.recordFailure('phase1', err)
      return false
    }
    if (this.stopped) return false
    let parsed
    try {
      parsed = JSON.parse(out)
      const allowed = ['summary', 'items', 'rollout', 'rolloutSlug', 'task', 'outcome', 'taskSummary', 'keywords', 'importantFiles', 'successfulApproaches', 'failuresAndFixes', 'verification', 'reusableKnowledge', 'userPreferences', 'evidenceRefs']
      if (!isObject(parsed) || !onlyKeys(parsed, allowed) || typeof parsed.summary !== 'string' || (parsed.items !== undefined && !Array.isArray(parsed.items)) || (parsed.items?.length ?? 0) > 100) throw new Error('invalid_output')
    } catch (err) { if (!this.stopped) await this.recordFailure('phase1', err); return false }
    const evidence = new Map(selectedEvents.map(ev => [ev.seq, ev]))
    const dropped = [], valid = []
    for (const raw of parsed.items ?? []) {
      if (!isObject(raw) || !onlyKeys(raw, ['type', 'content', 'confidence', 'key', 'tags', 'sourceSeqs', 'evidence']) || !TYPES.has(raw.type)
        || typeof raw.content !== 'string' || typeof raw.confidence !== 'number' || !Number.isFinite(raw.confidence) || raw.confidence < 0.6 || raw.confidence > 1) { dropped.push('invalid_item'); continue }
      const rawSeqs = []
      if (raw.sourceSeqs !== undefined) {
        if (!Array.isArray(raw.sourceSeqs) || raw.sourceSeqs.length > 8 || raw.sourceSeqs.some(q => !Number.isInteger(q))) { dropped.push('invalid_evidence'); continue }
        rawSeqs.push(...raw.sourceSeqs)
      }
      if (raw.evidence !== undefined) {
        if (!Array.isArray(raw.evidence) || raw.evidence.length > 8 || raw.evidence.some(e => !isObject(e) || !Number.isInteger(e.seq) || !onlyKeys(e, ['seq', 'kind', 'summary']))) { dropped.push('invalid_evidence'); continue }
        rawSeqs.push(...raw.evidence.map(e => e.seq))
      }
      const seqs = [...new Set(rawSeqs)].sort((a, b) => a - b)
      if (!seqs.length || seqs.length > 8 || seqs.some(q => !allSeqs.has(q))) { dropped.push('invalid_evidence'); continue }
      if ((raw.type === 'preference' || raw.type === 'user_fact' || raw.type === 'fact') && seqs.some(q => !userSeqs.has(q))) { dropped.push('invalid_user_evidence'); continue }
      if (raw.type === 'verification') {
        const latest = seqs.map(q => evidence.get(q)).findLast(ev => typeof ev?.verificationPassed === 'boolean')
        if (latest?.verificationPassed !== true) { dropped.push('unconfirmed_verification'); continue }
      }
      if (isUnverifiedFaultClaim(raw.content, seqs, evidence, userSeqs, confirmedToolSeqs)) { dropped.push('unverified_fault_claim'); continue }
      if (!seqs.some(q => userSeqs.has(q) || confirmedToolSeqs.has(q))) { dropped.push('unsupported_source'); continue }
      const content = cleanModelText(raw.content).replace(/\s*\n\s*/g, ' ')
      if (!content || codePoints(content) > this.config.max_item_chars) { dropped.push('invalid_content'); continue }
      try {
        const key = raw.key === undefined ? 'auto/' + sha(JSON.stringify([raw.type, content.toLowerCase()]), 12) : normalizeKey(raw.key)
        const tags = normalizeTags(raw.tags ?? [])
        const evRefs = seqs.map(seq => {
          const ev = evidence.get(seq)
          return { kind: ev?.kind ?? 'event', seq, sessionId: id, summary: this.config.experience_extraction_enabled ? clip(ev?.summary ?? ev?.text ?? '', 180) : sourceExcerpt(ev, content) }
        })
        valid.push({
          type: raw.type, content, confidence: raw.confidence, key, tags, sourceKind: 'transcript', via: 'extraction',
          originSession: sha(id, 24), originSessionId: id,
          events: normalizeEvidence(evRefs.map(({seq, summary}) => ({ seq, redacted: summary }))),
          evidence: normalizeEvidenceRefs(evRefs),
        })
      } catch { dropped.push('invalid_metadata') }
    }
    const summary = clip(cleanModelText(parsed.summary), Math.min(480, this.config.max_rollout_chars))
    let rolloutRaw = parseRollout(parsed)
    if (rolloutRaw) {
      const refs = [...new Set(rolloutRaw.evidenceRefs)]
      if (refs.some(seq => !allSeqs.has(seq)) || !refs.some(seq => userSeqs.has(seq) || confirmedToolSeqs.has(seq))) {
        dropped.push('unsupported_rollout')
        rolloutRaw = null
      } else {
        rolloutRaw.evidenceRefs = refs
        rolloutRaw.failuresAndFixes = sanitizeRolloutFailures(rolloutRaw.failuresAndFixes, refs, evidence, confirmedToolSeqs, userSeqs)
        if (!refs.some(seq => userSeqs.has(seq))) rolloutRaw.userPreferences = []
        if (!refs.some(seq => evidence.get(seq)?.verificationPassed === true)) rolloutRaw.verification = []
        if (rolloutRaw.outcome === 'success' && !refs.some(seq => confirmedToolSeqs.has(seq) && evidence.get(seq)?.status === 'success')) rolloutRaw.outcome = 'uncertain'
        if (isUnverifiedFaultClaim(rolloutRaw.summary, refs, evidence, userSeqs, confirmedToolSeqs)) {
          dropped.push('unverified_rollout_fault')
          rolloutRaw = null
        }
      }
    }
    if (!this.config.experience_extraction_enabled) rolloutRaw = null
    const rolloutSlug = clip(cleanModelText(parsed.rolloutSlug ?? ''), 80)
    const processed = new Set(selectedEvents.map(e => e.seq))
    // Release unmatched child placeholders with their episode as well.
    for (const [seq, event] of w.events) {
      if (event.ptc && selected.some(ep => seq > ep.user.seq && seq < ep.assistant.seq)) processed.add(seq)
    }
    const pid = typeof this.projectIdFor === 'function' ? this.projectIdFor(session) : undefined
    if (!pid && this.config.scoped_project_memory && (valid.length || rolloutRaw)) {
      this.lastPhase1 = { summary, items: valid, dropped, route: route.provider + '/' + route.model, input, counts: { extracted: valid.length } }
      await this.ledger.transact(s => { const ss = s.sessions[id] ??= { id, header: session.header }; ss.lastError = 'project_identity_required'; bumpError(s, ss.lastError) }).catch(err => this.fail('phase1 identity', err))
      return false
    }
    const scope = this.config.scoped_project_memory && pid ? 'project:' + pid : 'project:global'
    const merged = mergePhase1Candidates(valid, scope, dropped)
    const admitted = this.config.experience_extraction_enabled ? merged : merged.filter(item => durableCandidate(item, evidence))
    for (let n = admitted.length; n < merged.length; n++) dropped.push('not_durable')
    this.lastPhase1 = { summary, items: merged, dropped, route: route.provider + '/' + route.model, input, counts: { extracted: merged.length, admitted: admitted.length }, rollout: rolloutRaw, rolloutSlug }
    const before = w.events.size
    try {
      await this.ledger.transact(state => {
        if (this.stopped) throw new MemoryError('stopped', 503)
        const s = state.sessions[id] ??= {}
        s.header = session.header
        const candidates = []
        for (const item of admitted) {
          const inputItem = { ...item, scope }
          if (isDeletedContent(state, scope, item.type, item.content)) { dropped.push('tombstoned_content'); continue }
          const existing = state.items.find(i => i.valid && i.scope === scope && i.type === item.type && i.key === item.key)
          if (existing) {
            if (!reviewableNote(existing, scope)) { dropped.push('explicit_priority'); continue }
            if (existing.content === inputItem.content) continue
            candidates.push({ kind: existing.needsVerification ? 'replace' : 'update', id: existing.id, input: inputItem })
          } else if (state.items.some(i => i.valid && i.scope === scope && i.content === inputItem.content && i.type === inputItem.type)) continue
          else candidates.push({ kind: 'create', input: inputItem })
        }
        const taskInput = rolloutRaw ? {
          ...rolloutRaw, scope, sessionId: id, status: 'provisional',
          taskGateId: this.taskGateFor(session)?.task_id ?? null, taskGateVersion: this.taskGateFor(session)?.revision ?? null,
          evidenceRefs: normalizeEvidenceRefs((rolloutRaw.evidenceRefs ?? []).map(seq => {
            const ev = evidence.get(seq)
            return { kind: ev.kind, seq, sessionId: id, summary: clip(ev.summary ?? ev.text ?? '', 180) }
          })),
        } : null
        if (!candidates.length && !taskInput) {
          const last = selected.at(-1).assistant.seq
          s.watermark = Math.max(s.watermark ?? -1, last)
          s.lastError = null; s.lastSuccessAt = new Date(this.now()).toISOString(); state.stats.extractions++
          state.stats.phase1NoOutput = (state.stats.phase1NoOutput ?? 0) + 1
          state.stats.lastExtractAt = s.lastSuccessAt; state.stats.lastSuccessAt = s.lastSuccessAt
          return
        }
        if (state.pending.filter(p => !p.force).length >= this.config.max_pending_batches) throw new MemoryError('capacity_pending', 409)
        const ids = [], taskIds = []
        for (const c of candidates) {
          if (c.kind === 'replace') {
            const u = replacePendingCandidate(state, c.id, c.input, this.config, this.now(), { scope })
            ids.push(u.id)
          } else if (c.kind === 'update') {
            // Preserve the last approved value until a same-key proposal passes review.
            const previous = state.items.find(i => i.id === c.id)
            const u = updateItem(state, c.id, { content: c.input.content, tags: c.input.tags, confidence: c.input.confidence, needsVerification: true }, this.config, this.now(), { automatic: true, scope, via: 'extraction', events: c.input.events, originSession: c.input.originSession })
            u.previous = previous
            u.evidence = normalizeEvidenceRefs(c.input.evidence)
            if (c.input.originSessionId) u.originSessionId = c.input.originSessionId
            ids.push(u.id)
          } else {
            const created = addItem(state, { ...c.input, scope }, this.config, this.now(), { strict: false, scope })
            created.needsVerification = true
            created.status = 'provisional'
            ids.push(created.id)
          }
        }
        if (taskInput) {
          const task = addTaskSummary(state, taskInput, this.config, this.now())
          if (task.status === 'provisional' && !state.pending.some(p => p.taskIds?.includes(task.id))) taskIds.push(task.id)
        }
        s.watermark = Math.max(s.watermark ?? -1, ...processed)
        s.lastError = null; s.lastSuccessAt = new Date(this.now()).toISOString()
        s.lastBatchHash = sha(JSON.stringify([...processed].sort((a, b) => a - b).map(seq => [seq, selectedEventMap.get(seq)?.text?.slice(0, 80) ?? ''])), 24)
        state.stats.extractions++
        state.stats.lastExtractAt = s.lastSuccessAt; state.stats.lastSuccessAt = s.lastSuccessAt
        state.stats.phase1NoOutput = (state.stats.phase1NoOutput ?? 0) + (ids.length ? 0 : 1)
        // A closed agent cannot supply model.current() on restart. Only
        // remember the original default route, never provider credentials.
        const inherited = !this.mockModel && !this.config.phase1_model && !this.config.phase2_model
        const routeName = route.provider + '/' + route.model
        if (ids.length || taskIds.length) state.pending.push({
          id: sha(crypto.randomUUID(), 16), sessionId: id, scope, createdAt: this.now(),
          itemIds: [...new Set(ids)], taskIds: [...new Set(taskIds)], force: false,
          ...(inherited && validModelRoute(routeName) ? { reviewRoute: routeName } : {}),
        })
      })
    } catch (err) {
      if (this.stopped || err?.code === 'stopped') return false
      this.fail('phase1 commit', err)
      await this.ledger.transact(s => { const ss = s.sessions[id] ??= { id, header: session.header }; ss.lastError = compactError(err?.code ?? 'phase1_commit'); bumpError(s, ss.lastError) }).catch(() => {})
      return false
    }
    this.releaseEvents(w, processed)
    for (const [seq, call] of w.toolCalls) if (seq <= Math.max(...processed)) w.toolCalls.delete(seq)
    if (w.batchBoundary === boundary && !this.episodes(w).some(ep => ep.assistant.seq <= boundary)) w.batchBoundary = null
    if (!this.stopped) this.scheduleConsolidate(0)
    return w.events.size < before
  }
  async callModel(route, system, input) {
    if (!this.llm && !this.mockModel) throw new MemoryError('model_unavailable', 503)
    const ac = new AbortController(); this.aborts.add(ac)
    const timeoutCode = 'model_timeout'
    const timer = setTimeout(() => ac.abort(new MemoryError(timeoutCode, 504)), this.config.model_timeout_ms); timer.unref?.()
    const maxOutput = this.config.max_model_output_chars
    const cap = Math.min(32000, Math.max(1, Math.ceil(maxOutput * 2)))
    const signal = ac.signal
    try {
      for (let attempt = 0; attempt <= this.config.max_retries; attempt++) {
        if (this.stopped) throw new MemoryError('stopped', 503)
        let text = '', iter, modelTask = null
        try {
          if (this.mockModel) {
            modelTask = Promise.resolve().then(() => this.mockModel({ phase: route.phase === 'phase1_model' ? 'phase1' : 'phase2', provider: route.provider, model: route.model, system, messages: [{ role: 'user', content: [{ type: 'text', text: input }] }], input, maxTokens: cap, signal, timeoutMs: this.config.model_timeout_ms }))
            text = await abortable(modelTask, signal)
            if (typeof text !== 'string') throw new MemoryError('invalid_model_output', 502)
          } else {
            const prepared = await abortable(this.llm.prepareCall({ provider: route.provider, model: route.model, maxTokens: cap, ...(route.phase === 'phase1_model' ? { temperature: 0 } : {}) }, signal), signal)
            const opts = { ...prepared.config, provider: route.provider, model: route.model, messages: [{ role: 'user', content: [{ type: 'text', text: input }] }], system, signal }
            iter = prepared.stream(opts)[Symbol.asyncIterator](); let finished = false
            for (;;) {
              const step = await abortable(iter.next(), signal); if (step.done) break
              const chunk = step.value
              if (chunk?.type === 'text-delta') {
                if (finished || typeof chunk.text !== 'string') throw new MemoryError('invalid_model_output', 502)
                text += chunk.text
                if (codePoints(text) > maxOutput) throw new MemoryError('output_too_long', 413)
              } else if (chunk?.type === 'finish') {
                if (finished) throw new MemoryError('invalid_model_output', 502)
                finished = true
                if (chunk.reason?.kind !== 'stop') throw new MemoryError(chunk.reason?.kind === 'max-tokens' ? 'model_output_truncated' : chunk.reason?.kind === 'aborted' ? 'model_aborted' : 'model_failed', 502)
              } else if (chunk?.type === 'error' || chunk?.type === 'tool-call-delta') throw new MemoryError('model_failed', 502)
            }
            if (!finished) throw new MemoryError('invalid_model_output', 502)
          }
          if (signal.aborted) throw signal.reason ?? new MemoryError(timeoutCode, 504)
          if (this.stopped) throw new MemoryError('stopped', 503)
          if (codePoints(text) > maxOutput) throw new MemoryError('output_too_long', 413)
          return text
        } catch (err) {
          modelTask?.catch?.(() => {})
          try { await iter?.return?.() } catch {}
          if (attempt >= this.config.max_retries || signal.aborted || this.stopped || /^(invalid_model_output|output_too_long|model_output_truncated)$/.test(err?.code)) throw err
          await delay(Math.min(250, Math.floor(this.config.model_timeout_ms / 4)) * (attempt + 1), signal)
        }
      }
      throw new MemoryError('model_failed', 502)
    } finally { clearTimeout(timer); this.aborts.delete(ac) }
  }
  async recordFailure(phase, err) {
    if (this.stopped) return
    const code = err?.code === 'model_timeout' ? 'model_timeout' : /^[a-z][a-z0-9_]{1,63}$/.test(err?.code ?? '') ? err.code : err?.name === 'SyntaxError' ? 'invalid_output' : 'model_failed'
    try { await this.ledger.transact(state => { bumpError(state, code); const f = state.stats.failures ??= { phase1: {}, phase2: {} }; const bucket = f[phase] ??= {}; bucket[code] = (bucket[code] ?? 0) + 1 }) } catch (e) { this.fail('failure accounting', e) }
  }
  async recordRouteFailure(phase, sessionId, header) {
    if (this.stopped) return
    await this.recordFailure(phase, new MemoryError('model_unavailable', 503))
    if (!sessionId) return
    await this.ledger.transact(state => {
      const s = state.sessions[sessionId] ??= { id: sessionId }
      if (header) s.header = header
      s.lastError = 'model_unavailable'
    }).catch(err => this.fail(phase + ' route', err))
  }
  applyOp(state, op) {
    if (op.kind === 'create') return addItem(state, op.args[0], this.config, this.now(), { strict: false, scope: op.args[0].scope })
    if (op.kind === 'update') {
      const [id, changes, options] = op.args
      return updateItem(state, id, changes, this.config, this.now(), options)
    }
    // Rejecting an unpublished candidate is not a user erasure. Leave
    // other tasks, evidence and tombstones in this scope untouched.
    if (op.kind !== 'reject') throw new MemoryError('invalid_model_output', 502)
    const pos = state.items.findIndex(i => i.id === op.id)
    const item = state.items[pos]
    if (!item?.needsVerification) throw new MemoryError('version_conflict', 409)
    if (item.previous) state.items[pos] = { ...item.previous, version: item.version + 1 }
    else state.items.splice(pos, 1)
  }
  async modelRoute(configured, sessionId, pending = []) {
    if (this.mockModel) { const p = configured === 'phase1_model' ? 'phase1' : 'phase2'; return { phase: configured, provider: 'mock', model: p } }
    let candidate = this.config[configured]
    if (!candidate) {
      const ids = Array.isArray(sessionId) ? sessionId : [sessionId]
      for (const id of ids) {
        if (!id) continue
        try {
          const sel = this.findAgent(id)?.model?.current?.()
          if (sel && typeof sel.provider === 'string' && typeof sel.model === 'string') { candidate = sel.provider + '/' + sel.model; break }
        } catch {}
      }
    }
    if (!candidate && configured === 'phase2_model' && pending.length) {
      const saved = pending[0].reviewRoute
      if (validModelRoute(saved) && pending.every(p => p.reviewRoute === saved)) candidate = saved
    }
    if (!candidate) return null
    const [provider, ...rest] = candidate.split('/'); const model = rest.join('/')
    if (!provider || !model) return null
    return { phase: configured, provider, model }
  }
  scheduleConsolidate(ms) {
    if (this.stopped || !this.config.generate_memories || (!this.llm && !this.mockModel)) return
    const at = this.now() + Math.max(0, ms)
    if (this.timerAt <= at && this.timer) return
    if (this.timer) clearTimeout(this.timer)
    this.timerAt = at
    this.timer = setTimeout(() => { this.timer = null; this.timerAt = 0; if (!this.stopped) void this.drain().catch(err => this.fail('consolidation timer', err)) }, Math.min(Math.max(0, ms), 2147483647))
    this.timer.unref?.()
  }
  async drain() {
    if (this.stopped) return
    while (this.busy) { await this.busy.catch(() => {}); if (this.stopped) return }
    const job = (async () => {
      for (const w of [...this.live.values()]) {
        if (this.stopped) return
        if (!w.events.size || this.findAgent(w.id)?.status === 'running') continue
        const wait = this.waiting.get(w.id); if (wait && this.now() < wait.due && this.config.min_idle_minutes > 0) continue
        for (;;) {
          if (this.stopped) return
          if (this.findAgent(w.id)?.status === 'running') break
          const quiet = this.waiting.get(w.id); if (quiet && this.now() < quiet.due && this.config.min_idle_minutes > 0) break
          let progressed
          try { progressed = await this.phase1Job(w) } catch (err) { if (!this.stopped) this.fail('phase1', err); break }
          if (!progressed) break
        }
      }
      await this.consolidateScopes()
      if (this.usage) void this.usage.flush().catch(() => {})
    })()
    this.busy = job
    try { await job } catch (err) { if (!this.stopped) this.fail('job', err) } finally { if (this.busy === job) this.busy = null }
  }
  async consolidateScopes() {
    const attempted = new Set()
    while (!this.stopped) {
      const snap = this.ledger.snapshotSync(); if (!snap) return
      const scopes = [...new Set(snap.pending.filter(p => p.scope && (!p.force || p.force === true)).map(p => p.scope))].filter(scope => isSafeScope(scope) && !attempted.has(scope))
      let ran = false
      for (const scope of scopes) {
        if (this.stopped) return
        const s = this.ledger.snapshotSync(), pending = s.pending.filter(p => p.scope === scope)
        if (!pending.length) continue
        const forced = pending.some(p => p.force === true), cooldown = this.config.consolidate_cooldown_hours * 3600000
        const last = s.stats.lastConsolidateByScope?.[scope] ?? s.stats.lastConsolidateAt
        const lastMs = last ? Date.parse(last) : 0, oldest = Math.min(...pending.filter(p => !p.force).map(p => p.createdAt), Infinity)
        const due = forced || pending.filter(p => !p.force).length >= this.config.consolidate_every || cooldown === 0 || this.now() - lastMs >= cooldown || this.now() - oldest >= cooldown
        if (!due) { this.scheduleConsolidate(Math.max(1000, Math.max(lastMs, oldest) + cooldown - this.now())); continue }
        ran = true
        const manifest = taskManifest(s, scope), prior = s.consolidation?.[scope]
        const hasPendingWork = pending.some(p => (p.itemIds?.length ?? 0) > 0 || (p.taskIds?.length ?? 0) > 0)
        if (!forced && !hasPendingWork && prior?.manifestHash === manifest.hash) {
          const skipGeneration = this.generationOf(scope)
          await this.ledger.transact(st => {
            if (this.generationOf(scope) !== skipGeneration) throw new MemoryError('policy_changed', 409)
            const ids = new Set(pending.map(p => p.id))
            st.pending = st.pending.filter(p => !ids.has(p.id))
            st.stats.skippedConsolidations = (st.stats.skippedConsolidations ?? 0) + 1
            st.stats.phase2NoChanges = (st.stats.phase2NoChanges ?? 0) + 1
            const at = new Date(this.now()).toISOString(); st.stats.lastConsolidateAt = at; (st.stats.lastConsolidateByScope ??= {})[scope] = at
          }).catch(err => this.fail('phase2 skip', err))
          break
        }
        const pendingItemIds = new Set(pending.flatMap(p => p.itemIds ?? []))
        const pendingTaskIds = new Set(pending.flatMap(p => p.taskIds ?? []))
        const candidates = s.items.filter(i => reviewableNote(i, scope) && (!hasPendingWork || pendingItemIds.has(i.id))).sort((a, b) => {
          const verify = (a.needsVerification ? 0 : 1) - (b.needsVerification ? 0 : 1)
          if (verify) return verify
          return comparePriority(a, b)
        })
        const tasks = (s.tasks ?? []).filter(t => reviewableTask(t, scope) && (!hasPendingWork || pendingTaskIds.has(t.id))).sort((a, b) => {
          return ((a.status === 'provisional' ? 0 : 1) - (b.status === 'provisional' ? 0 : 1)) || (b.updatedAt || 0) - (a.updatedAt || 0) || a.id.localeCompare(b.id)
        })
        if (!candidates.length && !tasks.length) {
          const generation = this.generationOf(scope)
          await this.ledger.transact(st => {
            if (this.generationOf(scope) !== generation) throw new MemoryError('policy_changed', 409)
            const ids = new Set(pending.map(p => p.id))
            for (const p of pending) { const current = st.pending.find(x => x.id === p.id); if (!current || current.scope !== scope) throw new MemoryError('stale_batch', 409) }
            st.pending = st.pending.filter(p => !ids.has(p.id))
            st.stats.consolidationBatches = st.stats.consolidationBatches ?? {}; st.stats.consolidationBatches[scope] = (st.stats.consolidationBatches[scope] ?? 0) + 1
            const at = new Date(this.now()).toISOString(); st.stats.lastConsolidateAt = at; (st.stats.lastConsolidateByScope ??= {})[scope] = at
          }).catch(err => this.fail('phase2 empty', err))
          break
        }
        const entryText = i => '[' + i.id + ' v' + i.version + ' ' + i.type + (i.sourceKind === 'transcript' ? ' confidence=' + i.confidence : '') + (i.needsVerification ? ' provisional' : ' corroborated') + (i.evidence?.some(e => e.kind === 'user_correction') ? ' user-correction' : '') + (i.key ? ' key=' + i.key : '') + ']: ' + clip(i.content, this.config.max_item_chars) + (i.tags.length ? '\ntags=' + JSON.stringify(i.tags) : '')
        const taskText = t => '[task-' + t.id + ' v' + t.version + ' outcome=' + t.outcome + ' status=' + t.status + (t.taskGateId ? ' taskGate=' + t.taskGateId : '') + ']: task=' + clip(t.task, 200) + '; summary=' + clip(t.summary, 700) + (t.reusableKnowledge?.length ? '; reusable=' + JSON.stringify(t.reusableKnowledge.slice(0, 6)) : '') + (t.failuresAndFixes?.length ? '; failures=' + JSON.stringify(t.failuresAndFixes.slice(0, 4)) : '') + (t.verification?.length ? '; verification=' + JSON.stringify(t.verification.slice(0, 4)) : '')
        const headerText = n => 'REVIEW SCOPE ' + scope + '; pending batches: ' + pending.length + '; automatically extracted notes in this bounded prefix: ' + n + '.'
        const chosen = []
        for (const candidate of candidates) {
          if (chosen.length >= this.config.max_snapshot_entries) break
          const text = entryText(candidate)
          const next = headerText(chosen.length + 1) + '\n' + [...chosen.map(entry => entry.text), text].join('\n')
          if (codePoints(next) > this.config.max_model_input_chars) continue
          chosen.push({ item: candidate, text })
        }
        const chosenTasks = []
        for (const task of tasks) {
          if (chosen.length + chosenTasks.length >= this.config.max_snapshot_entries) break
          const text = taskText(task)
          const next = headerText(chosen.length + chosenTasks.length + 1) + '\n' + [...chosen.map(entry => entry.text), ...chosenTasks.map(entry => entry.text), text].join('\n')
          if (codePoints(next) > this.config.max_model_input_chars) continue
          chosenTasks.push({ task, text })
        }
        if (!chosen.length && !chosenTasks.length) { await this.recordFailure('phase2', new MemoryError('snapshot_too_large', 413)); attempted.add(scope); continue }
        const items = chosen.map(entry => entry.item)
        const chosenTaskObjects = chosenTasks.map(entry => entry.task)
        const route = await this.modelRoute('phase2_model', pending.map(p => p.sessionId).filter(id => typeof id === 'string'), pending)
        if (!route) {
          const source = pending.find(p => p.force === true && typeof p.sessionId === 'string')?.sessionId ?? pending.find(p => typeof p.sessionId === 'string')?.sessionId ?? null
          await this.recordRouteFailure('phase2', source, null); attempted.add(scope); continue
        }
        const generation = this.generationOf(scope), pendingIds = pending.map(p => p.id).sort()
        const versions = Object.fromEntries(items.map(i => [i.id, i.version])), taskVersions = Object.fromEntries(chosenTaskObjects.map(t => [t.id, t.version]))
        let input = headerText(items.length + chosenTaskObjects.length) + '\n' + [...chosen.map(entry => entry.text), ...chosenTasks.map(entry => entry.text)].join('\n')
        // Give the reviewer a small comparison set without authorizing edits
        // to unrelated notes or consuming another page's pending work.
        const priorNotes = new Map()
        const proposals = items.filter(i => i.needsVerification)
        if (proposals.length) {
          const tags = new Set(items.flatMap(i => i.tags))
          const peers = s.items.filter(i => reviewableNote(i, scope) && !i.needsVerification
            && !pendingItemIds.has(i.id) && !Object.hasOwn(versions, i.id) && proposals.some(p => canCompare(i, p)))
          const overlap = i => i.tags.some(tag => tags.has(tag))
          peers.sort((a,b) => Number(overlap(b)) - Number(overlap(a)) || b.updatedAt - a.updatedAt)
          for (const peer of peers) {
            if (priorNotes.size >= Math.min(8, this.config.max_snapshot_entries - items.length - chosenTaskObjects.length)) break
            const line = '\nPRIOR ' + entryText(peer)
            if (codePoints(input + line) > this.config.max_model_input_chars) continue
            input += line
            priorNotes.set(peer.id, peer)
          }
        }
        const auth = { generation, pendingIds, versions, taskVersions }
        let out
        try {
          out = await this.callModel(route, reviewPrompt(this.config), input)
          await this.recordModelUsage(route, input, out)
        } catch (err) {
          await this.recordModelUsage(route, input, '', err)
          if (!this.stopped && err?.code !== 'stopped') await this.recordFailure('phase2', err)
          attempted.add(scope); continue
        }
        if (this.stopped) return
        let parsed
        try {
          parsed = JSON.parse(out)
          if (!isObject(parsed) || !onlyKeys(parsed, ['summary', 'create', 'update', 'delete', 'supersede']) || (parsed.supersede !== undefined && !Array.isArray(parsed.supersede)) || typeof parsed.summary !== 'string' || !Array.isArray(parsed.create) || !Array.isArray(parsed.update) || !Array.isArray(parsed.delete)) throw new MemoryError('invalid_model_output', 502)
        } catch (err) { await this.recordFailure('phase2', err); attempted.add(scope); continue }
        this.lastPhase2 = { scope, route: route.provider + '/' + route.model, input, auth }
        try {
          await this.ledger.transact(st => {
            if (this.stopped) throw new MemoryError('stopped', 503)
            if (this.generationOf(scope) !== generation) throw new MemoryError('policy_changed', 409)
            if (pendingIds.some(id => !st.pending.some(p => p.id === id && p.scope === scope))) throw new MemoryError('stale_batch', 409)
            const snapItem = (id, version) => {
              if (typeof id !== 'string' || !Object.hasOwn(versions, id) || !Number.isInteger(version)) throw new MemoryError('invalid_model_output', 502)
              const item = st.items.find(i => i.id === id && i.valid)
              if (!item || !reviewableNote(item, scope)) throw new MemoryError('explicit_priority', 409)
              if (item.version !== version || versions[id] !== version) throw new MemoryError('version_conflict', 409)
              return item
            }
            if (parsed.create.length + parsed.update.length + parsed.delete.length + (parsed.supersede?.length ?? 0) > this.config.max_snapshot_entries * 2) throw new MemoryError('invalid_model_output', 502)
            for (const item of items) snapItem(item.id, item.version)
            for (const task of chosenTaskObjects) {
              const current = st.tasks.find(t => t.id === task.id && t.scope === scope)
              if (!current || current.version !== task.version || current.status !== task.status) throw new MemoryError('stale_batch', 409)
            }
            const ops = [], touched = new Set()
            let unsupported = 0
            for (const raw of parsed.create) {
              if (!isObject(raw) || !onlyKeys(raw, ['type', 'content', 'confidence', 'key', 'tags', 'evidenceIds']) || typeof raw.content !== 'string' || codePoints(raw.content) > this.config.max_item_chars || !TYPES.has(raw.type) || typeof raw.confidence !== 'number' || !Number.isFinite(raw.confidence) || raw.confidence < 0.6 || raw.confidence > 1) throw new MemoryError('invalid_model_output', 502)
              const content = cleanModelText(raw.content); if (!content) throw new MemoryError('invalid_model_output', 502)
              const evidenceIds = raw.evidenceIds
              if (!Array.isArray(evidenceIds) || !evidenceIds.length || evidenceIds.length > 8 || evidenceIds.some(id => typeof id !== 'string' || (!Object.hasOwn(versions, id) && !Object.hasOwn(taskVersions, id)))) throw new MemoryError('invalid_model_output', 502)
              const evidenceItems = [...new Set(evidenceIds)].filter(id => Object.hasOwn(versions, id)).map(id => items.find(i => i.id === id)).filter(Boolean)
              const evidenceTasks = [...new Set(evidenceIds)].filter(id => Object.hasOwn(taskVersions, id)).map(id => chosenTaskObjects.find(t => t.id === id)).filter(Boolean)
              // A consolidation model has no new primary evidence.
              const userType = ['preference', 'user_fact', 'fact'].includes(raw.type)
              if ((userType && (evidenceTasks.length || !evidenceItems.every(i => ['preference', 'user_fact', 'fact'].includes(i.type))))
                || (raw.type === 'verification' && !evidenceItems.some(i => i.type === 'verification'))) {
                unsupported++
                continue
              }
              if (st.items.some(i => i.valid && i.scope === scope && i.type === raw.type && i.content === content)
                || ops.some(op => op.kind === 'create' && op.args[0].type === raw.type && op.args[0].content === content)) continue
              if (!this.config.experience_extraction_enabled) { unsupported++; continue }
              const events = evidenceItems.flatMap(i => (i.events ?? []).map(e => ({ seq: e.seq, redacted: e.redacted }))).slice(0, 8)
              const refs = normalizeEvidenceRefs([
                ...evidenceItems.flatMap(i => (i.evidence ?? []).map(e => ({ ...e }))),
                ...evidenceTasks.flatMap(t => (t.evidenceRefs ?? []).map(e => ({ ...e }))),
              ])
              let key, tags
              try { key = raw.key === undefined ? 'auto/' + sha(JSON.stringify([raw.type, content.toLowerCase()]), 12) : raw.key; tags = normalizeTags(raw.tags ?? []) } catch { throw new MemoryError('invalid_model_output', 502) }
              if (ops.some(op => op.kind === 'create' && op.args[0].type === raw.type && op.args[0].key === key)) throw new MemoryError('conflict_need_approval', 409)
              ops.push({ kind: 'create', args: [{
                type: raw.type, content, confidence: raw.confidence, key, tags, sourceKind: 'transcript', scope, via: 'consolidation',
                originSession: pending.find(p => p.sessionId)?.sessionId ?? null, originSessionId: pending.find(p => p.sessionId)?.sessionId ?? null,
                events, evidence: refs, evidenceIds: [...new Set(evidenceIds)],
                ...(evidenceTasks.length ? { sourceTaskIds: evidenceTasks.map(t => t.id) } : {}),
              }] })
            }
            for (const raw of parsed.update) {
              if (!isObject(raw) || !onlyKeys(raw, ['id', 'version', 'content', 'type', 'key', 'tags', 'confidence', 'needsVerification'])) throw new MemoryError('invalid_model_output', 502)
              const item = snapItem(raw.id, raw.version); if (touched.has(raw.id)) throw new MemoryError('conflict_need_approval', 409); touched.add(raw.id)
              const ch = { ...raw }; delete ch.id; delete ch.version
              if (!Object.keys(ch).length) throw new MemoryError('no_changes')
              if (ch.content !== undefined) { if (typeof ch.content !== 'string' || codePoints(ch.content) > this.config.max_item_chars) throw new MemoryError('invalid_model_output', 502); ch.content = cleanModelText(ch.content).replace(/\s*\n\s*/g, ' '); if (!ch.content) throw new MemoryError('invalid_model_output', 502) }
              if (ch.type !== undefined && !TYPES.has(ch.type)) throw new MemoryError('invalid_model_output', 502)
              if (ch.type && ch.type !== item.type && (!this.config.experience_extraction_enabled || ['preference', 'user_fact', 'fact', 'verification'].includes(ch.type))) throw new MemoryError('invalid_model_output', 502)
              if (ch.confidence !== undefined && (typeof ch.confidence !== 'number' || !Number.isFinite(ch.confidence) || ch.confidence < 0 || ch.confidence > 1 || (ch.needsVerification !== true && ch.confidence < 0.6))) throw new MemoryError('invalid_model_output', 502)
              if (ch.needsVerification !== undefined && typeof ch.needsVerification !== 'boolean') throw new MemoryError('invalid_model_output', 502)
              if (ch.key !== undefined && (typeof ch.key !== 'string' || ch.key.length === 0)) throw new MemoryError('invalid_model_output', 502)
              if (ch.tags !== undefined && (!Array.isArray(ch.tags) || ch.tags.some(t => typeof t !== 'string'))) throw new MemoryError('invalid_model_output', 502)
              if (ch.needsVerification === undefined) ch.needsVerification = false
              if (Object.keys(ch).length === 1 && ch.needsVerification === false && !item.needsVerification) continue
              ops.push({ kind: 'update', id: item.id, args: [item.id, ch, { automatic: true, scope, via: 'consolidation' }] })
            }
            for (const raw of parsed.delete) {
              if (!isObject(raw) || !onlyKeys(raw, ['id', 'version'])) throw new MemoryError('invalid_model_output', 502)
              const item = snapItem(raw.id, raw.version); if (touched.has(raw.id)) throw new MemoryError('conflict_need_approval', 409); touched.add(raw.id)
              if (!item.needsVerification) throw new MemoryError('invalid_model_output', 502)
              ops.push({ kind: 'reject', id: item.id })
            }
            for (const item of items) {
              if (touched.has(item.id) || !item.needsVerification) continue
              snapItem(item.id, versions[item.id])
              ops.push({ kind: 'update', id: item.id, args: [item.id, { needsVerification: false }, { automatic: true, scope, via: 'consolidation' }] })
            }
            const superseded = new Set()
            for (const pair of parsed.supersede ?? []) {
              if (!isObject(pair) || !onlyKeys(pair, ['prior', 'by'])) throw new MemoryError('invalid_model_output', 502)
              const prior = priorNotes.get(pair.prior)
              const replacement = items.find(i => i.id === pair.by)
              if (!prior || !replacement?.needsVerification || !canCompare(prior, replacement) || superseded.has(prior.id)) throw new MemoryError('invalid_model_output', 502)
              const live = st.items.find(i => i.id === prior.id)
              if (!live || live.version !== prior.version || live.needsVerification || !reviewableNote(live, scope)) throw new MemoryError('version_conflict', 409)
              const use = ops.find(o => o.id === replacement.id)
              if (use?.kind !== 'update' || use.args[1].needsVerification !== false || (use.args[1].type ?? replacement.type) !== replacement.type) throw new MemoryError('invalid_model_output', 502)
              superseded.add(prior.id)
            }
            // Ledger commits only if the whole transaction succeeds.
            for (const op of ops) this.applyOp(st, op)
            for (const item of st.items) if (superseded.has(item.id)) {
              item.status = 'archived'
              item.archivedAt = item.updatedAt = this.now()
              item.archiveReason = 'superseded'
              item.version++
              delete item.key
            }
            if (superseded.size) st.rollouts = st.rollouts.filter(r => !r.cites?.some(id => superseded.has(id)))
            const processedIds = new Set(items.map(i => i.id))
            const processedTaskIds = new Set(chosenTaskObjects.map(t => t.id))
            for (const task of chosenTaskObjects) if (task.status === 'provisional') activateTask(st, task.id, this.now())
            st.pending = st.pending.flatMap(p => {
              if (!pendingIds.includes(p.id)) return [p]
              if (p.force === true) return []
              const remaining = (p.itemIds ?? []).filter(id => !processedIds.has(id) && candidates.some(i => i.id === id))
              const remainingTasks = (p.taskIds ?? []).filter(id => !processedTaskIds.has(id) && tasks.some(t => t.id === id))
              return remaining.length || remainingTasks.length ? [{ ...p, itemIds: remaining, taskIds: remainingTasks }] : []
            })
            const summary = this.config.experience_extraction_enabled ? clip(cleanModelText(parsed.summary), this.config.max_rollout_chars) : ''
            if (summary && !unsupported) addRollout(st, this.config, { scope, summary, cites: st.items.filter(i => processedIds.has(i.id) && i.valid && !i.needsVerification).map(i => i.id), at: this.now(), sessionId: pending.find(p => p.sessionId)?.sessionId ?? null })
            const at = new Date(this.now()).toISOString(); st.stats.consolidations++; st.stats.lastConsolidateAt = at; st.stats.lastSuccessAt = at; (st.stats.lastConsolidateByScope ??= {})[scope] = at
            st.stats.consolidationBatches = st.stats.consolidationBatches ?? {}; st.stats.consolidationBatches[scope] = (st.stats.consolidationBatches[scope] ?? 0) + 1
            refreshKnowledge(st, this.config, this.now())
            const finalManifest = taskManifest(st, scope)
            ;(st.consolidation ??= {})[scope] = { manifestHash: finalManifest.hash, itemVersions: Object.fromEntries(finalManifest.items.map(i => [i.id, i.version])), taskVersions: Object.fromEntries(finalManifest.tasks.map(t => [t.id, t.version])), at }
            this.lastPhase2.applied = { unsupported, superseded: superseded.size, created: ops.filter(o => o.kind === 'create').length, updated: ops.filter(o => o.kind === 'update').length, deleted: ops.filter(o => o.kind === 'reject').length, tasks: processedTaskIds.size }
          })
        } catch (err) {
          if (!this.stopped) { this.fail('phase2 commit', err); await this.recordFailure('phase2', err) }
          attempted.add(scope); continue
        }
        this.scheduleConsolidate(0); break
      }
      if (!ran) return
    }
  }
  async maintain() {
    if (this.stopped) return
    try {
      await this.ledger.transact(state => {
        maintainState(state, this.config, this.now(), { inspectProjectVersion: true })
        refreshKnowledge(state, this.config, this.now())
      })
    } catch (err) { this.fail('maintenance', err) }
  }
  async ingestHistorical(session, events, { schedule = false } = {}) {
    if (!Array.isArray(events) || !this.eligible(session?.header)) return
    const known = this.ledger.snapshotSync()?.sessions?.[session.header.id]?.watermark ?? -1
    const inherited = session.inheritedEventCount ?? 0
    for (const ev of events) {
      if (!Number.isInteger(ev?.seq) || ev.seq <= known || ev.seq < inherited) continue
      this.ingest(session, ev, { schedule: false })
    }
    if (schedule) { const w = this.attach(session); if (w?.events.size) this.scheduleSession(w) }
  }
  async recoverSession(session) {
    if (!this.config.generate_memories || !this.config.backfill_history || !this.eligible(session?.header) || typeof session.readEvents !== 'function') return
    const known = this.ledger.snapshotSync()?.sessions?.[session.header.id]?.watermark ?? -1
    const events = await session.readEvents(Math.max(known + 1, session.inheritedEventCount ?? 0), 2048)
    await this.ingestHistorical(session, events)
    this.attach(session)
  }
  async start({ waitForIdle = false } = {}) {
    if (this.started || this.stopped) return
    this.started = true
    const snapshot = this.ledger.snapshotSync()
    if (!snapshot) return
    const recover = this.config.generate_memories && snapshot.pending.some(p => p.scope)
    // During Cordis startup the provider may not yet be available. Resume
    // after the first completed root turn, independently of extraction.
    this.resumeOnIdle = recover && waitForIdle && !this.agents().some(a => a.status === 'idle' && this.eligible(a.session?.header))
    if (this.config.archive_unused_memories || this.config.max_rollout_age_days > 0) await this.maintain()
    if (recover && !this.resumeOnIdle) this.scheduleConsolidate(0)
    if (!this.config.backfill_history || !snapshot.sessions) return
    let backend
    try { backend = typeof this.persistence === 'function' ? this.persistence() : this.persistence } catch {}
    if (!backend?.open || !snapshot) return
    try {
      const stored = await backend.list()
      for (const meta of stored) {
        const id = meta?.header?.id
        if (!id || !snapshot.sessions[id]?.header || !this.eligible(meta.header)) continue
        const handle = await backend.open(id, 'read'); let events
        try { events = (await handle.read(0, 2048)).events } finally { await handle.close() }
        await this.ingestHistorical({ id, header: meta.header, inheritedEventCount: meta.header.isSeeded ? handle.inheritedEventCount ?? 0 : 0 }, events)
      }
      for (const w of this.live.values()) if (w.events.size) this.scheduleSession(w)
    } catch (err) { this.fail('recovery', err) }
  }
}
