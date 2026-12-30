import crypto from 'node:crypto'
import { clip, codePoints } from './config.js'
import { referenceText, redact, safeName } from './sanitize.js'
import { sha } from './pathing.js'
import { newStats, initialUsage, migrateState, timestampMs, STATE_VERSION, ITEM_STATUSES } from './lifecycle.js'
import {
  buildTopics, buildSkills, buildInjectionSelection, legacyInjectionText, buildMemorySummary, buildManual,
  taskMarkdown, skillMarkdown, tokens as lexicalTokens, relevanceScore, normalized,
} from './knowledge.js'

export const VERSION = STATE_VERSION
export const TYPES = new Set(['preference', 'user_fact', 'fact', 'project_convention', 'project_fact', 'procedure', 'pitfall', 'verification', 'decision'])
export const SUMMARY_HEADER = '<!-- memory_summary v1 -->'
export const USER_SCOPE = 'user'
export class MemoryError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status }
}
export function isSafeScope(scope) { return scope === USER_SCOPE || /^project:(?:[a-f0-9]{24}|global)$/.test(scope ?? '') }
export function projectScope(projectId, config, requested = 'project') {
  if (requested !== 'project' && requested !== 'user') throw new MemoryError('invalid_scope')
  if (requested === 'user') return USER_SCOPE
  if (!config.scoped_project_memory) return 'project:global'
  if (typeof projectId !== 'string' || !/^[a-f0-9]{24}$/.test(projectId)) throw new MemoryError('project_identity_required')
  return 'project:' + projectId
}
export function newState(prev) {
  return { version: VERSION, revision: 0, epoch: prev?.epoch ?? crypto.randomUUID(), secret: prev?.secret ?? crypto.randomBytes(16).toString('hex'),
    items: [], tombstones: [], pending: [], rollouts: [], tasks: [], topics: [], skills: [],
    usage: { topics: {}, skills: {}, rollouts: {} }, consolidation: {}, projectVersions: {},
    projectionHash: '', sessions: {}, stats: newStats() }
}
export function checkState(s, config) {
  if (!s || s.version !== VERSION || !Number.isInteger(s.revision) || s.revision < 0 || typeof s.epoch !== 'string' || typeof s.secret !== 'string'
    || typeof s.projectionHash !== 'string' || !Array.isArray(s.items) || !Array.isArray(s.tombstones) || !Array.isArray(s.pending) || !Array.isArray(s.rollouts)
    || !Array.isArray(s.tasks) || !Array.isArray(s.topics) || !Array.isArray(s.skills)
    || !s.sessions || typeof s.sessions !== 'object' || Array.isArray(s.sessions) || typeof s.stats !== 'object' || !s.stats
    || !s.usage || typeof s.usage !== 'object' || Array.isArray(s.usage)) throw new Error('invalid_state')
  if (s.items.some(i => !i || typeof i.id !== 'string' || !isSafeScope(i.scope) || typeof i.content !== 'string' || typeof i.version !== 'number' || typeof i.valid !== 'boolean'
    || (i.status !== undefined && !ITEM_STATUSES.has(i.status))
    || (i.evidenceIds !== undefined && (!Array.isArray(i.evidenceIds) || i.evidenceIds.some(id => typeof id !== 'string')))
    || (i.evidence !== undefined && (!Array.isArray(i.evidence) || i.evidence.some(e => !e || typeof e !== 'object' || !Number.isInteger(e.seq) || e.seq < 0))))) throw new Error('invalid_state')
  if (codePoints(JSON.stringify(s)) > config.max_state_chars) throw new MemoryError('capacity_state', 413)
  return s
}
export function normalizeContent(content, config, field = 'content', strict = false) {
  if (typeof content !== 'string') throw new MemoryError('invalid_' + field)
  const s = redact(content).replace(/\r\n?/g, '\n').normalize('NFC').trim()
  if (!s) throw new MemoryError('invalid_' + field)
  if (codePoints(s) > config.max_item_chars) {
    if (strict) throw new MemoryError('content_too_long', 413)
    return clip(s, config.max_item_chars)
  }
  return s
}
export function normalizeTags(tags) {
  if (tags === undefined) return []
  if (!Array.isArray(tags) || tags.length > 16) throw new MemoryError('invalid_tags')
  for (const t of tags) if (typeof t !== 'string' || codePoints(t) > 48 || !/^[\p{L}\p{N}_ .:/+-]+$/u.test(t) || t.includes('..')) throw new MemoryError('invalid_tags')
  return [...new Set(tags.map(t => redact(t).trim()).filter(Boolean))].slice(0, 12)
}
export function normalizeKey(key) {
  if (key === undefined || key === null || key === '') return undefined
  if (typeof key !== 'string' || codePoints(key) > 96 || !/^[\p{L}\p{N}_ .:/+-]+$/u.test(key) || key.includes('..') || /(?:password|passwd|secret|token|api[_-]?key|密码|口令)\s*[:=：]/i.test(key)) throw new MemoryError('invalid_key')
  return redact(key.trim())
}
export function normalizeEvidence(events, limit = 8) {
  const merged = new Map()
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || !Number.isInteger(event.seq) || event.seq < 0) continue
    merged.set(event.seq, { seq: event.seq, redacted: clip(redact(String(event.redacted ?? '')), 160) })
  }
  return [...merged.values()].sort((a, b) => a.seq - b.seq).slice(-limit)
}
export function normalizeEvidenceRefs(refs, limit = 8) {
  const merged = new Map()
  for (const ref of Array.isArray(refs) ? refs : []) {
    if (!ref || !Number.isInteger(ref.seq) || ref.seq < 0) continue
    merged.set(JSON.stringify([ref.sessionId ?? null, ref.seq]), {
      kind: typeof ref.kind === 'string' && /^[a-z][a-z0-9_]{1,40}$/.test(ref.kind) ? ref.kind : 'event',
      seq: ref.seq,
      ...(typeof ref.sessionId === 'string' && ref.sessionId ? { sessionId: ref.sessionId } : {}),
      ...(typeof ref.summary === 'string' && ref.summary ? { summary: clip(redact(ref.summary), 240) } : {}),
    })
  }
  return [...merged.values()].sort((a, b) => a.seq - b.seq).slice(-limit)
}
function exactKeys(obj, required, optional = [], code = 'invalid_fields') {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new MemoryError(code)
  const allowed = new Set([...required, ...optional])
  if (Object.keys(obj).some(k => !allowed.has(k)) || required.some(k => !Object.hasOwn(obj, k))) throw new MemoryError(code)
}
export function visibleItems(state, scope) {
  return state.items.filter(i => i.valid && (scope === undefined || scope === 'all' || i.scope === scope))
}
export function usableItems(state, scope) {
  return visibleItems(state, scope).filter(i => !i.needsVerification && !['provisional', 'archived', 'stale', 'deleted'].includes(i.status ?? 'active'))
}
export function listItems(state, actualScope, requested = 'project') {
  if (!isSafeScope(actualScope) || !['user', 'project'].includes(requested)) throw new MemoryError('invalid_scope')
  return visibleItems(state, 'all').filter(i => requested === 'user' ? i.scope === USER_SCOPE : i.scope === USER_SCOPE || (actualScope !== USER_SCOPE && i.scope === actualScope)).sort(comparePriority)
}
export function getItem(state, id, actualScope) {
  if (!/^[a-f0-9]{12}$/.test(id ?? '') || !isSafeScope(actualScope)) return undefined
  return visibleItems(state, 'all').find(i => i.id === id && (i.scope === USER_SCOPE || (actualScope !== USER_SCOPE && i.scope === actualScope)))
}
export function contentTag(state, scope, type, content) {
  return crypto.createHmac('sha256', state.secret).update(JSON.stringify([scope, type, redact(content).normalize('NFC').trim()])).digest('hex').slice(0, 24)
}
export function isDeletedContent(state, scope, type, content) { return state.tombstones.some(t => t.tag === contentTag(state, scope, type, content)) }
function keyConflict(state, scope, type, key, exceptId) {
  return state.items.find(i => i.valid && i.id !== exceptId && i.scope === scope && i.type === type && key && i.key === key)
}
export function fingerprint(state) { return sha(JSON.stringify({ revision: state.revision, epoch: state.epoch, items: state.items, tombstones: state.tombstones, rollouts: state.rollouts, tasks: state.tasks, stats: state.stats }), 24) }
function freshId(state, scope, type, key, content, salt = '') {
  let n = 0
  for (;;) { const id = sha(JSON.stringify([state.epoch, state.revision, scope, type, key ?? '', content, salt, n++]), 12); if (!state.items.some(i => i.id === id) && !state.tombstones.some(t => t.id === id)) return id }
}
export function addItem(state, input, config, now, { strict = true, scope } = {}) {
  exactKeys(input, ['content', 'type'], ['scope', 'key', 'tags', 'sourceKind', 'via', 'confidence', 'createdAt', 'originSession', 'originSessionId', 'events', 'evidence', 'evidenceIds', 'sourceTaskIds', 'pinned', 'status', 'lastVerifiedAt', 'needsVerification'], 'invalid_add_fields')
  const targetScope = scope ?? input.scope
  if (!isSafeScope(targetScope) || (input.scope !== undefined && input.scope !== targetScope)) throw new MemoryError('invalid_scope')
  if (!TYPES.has(input.type)) throw new MemoryError('invalid_type')
  const content = normalizeContent(input.content, config, 'content', strict)
  const key = normalizeKey(input.key); const tags = normalizeTags(input.tags)
  const existing = keyConflict(state, targetScope, input.type, key)
  if (existing) {
    if (existing.content === content && !existing.needsVerification) return existing
    throw new MemoryError('key_exists_use_update', 409)
  }
  const sourceKind = input.sourceKind ?? 'explicit'
  if (!['explicit', 'transcript'].includes(sourceKind)) throw new MemoryError('invalid_source_kind')
  if (sourceKind === 'transcript' && isDeletedContent(state, targetScope, input.type, content)) throw new MemoryError('tombstoned_content', 409)
  if (state.items.filter(i => i.valid && i.scope === targetScope).length >= config.max_entries) throw new MemoryError('capacity_entries', 409)
  if (input.confidence !== undefined && (typeof input.confidence !== 'number' || !Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1)) throw new MemoryError('invalid_confidence')
  if (sourceKind === 'transcript' && (input.confidence === undefined || input.confidence < 0.6)) throw new MemoryError('invalid_confidence')
  if (input.via !== undefined && !['user', 'extraction', 'consolidation', 'explicit'].includes(input.via)) throw new MemoryError('invalid_via')
  if (input.evidenceIds !== undefined && (!Array.isArray(input.evidenceIds) || input.evidenceIds.length > 8 || input.evidenceIds.some(id => typeof id !== 'string' || !/^(?:[a-f0-9]{12}|task-[a-f0-9]{12})$/.test(id)))) throw new MemoryError('invalid_evidence')
  const createdAt = input.createdAt ?? now
  const needsVerification = input.needsVerification === true || input.status === 'provisional'
  const usage = initialUsage(createdAt, { sourceKind, needsVerification })
  const item = { id: freshId(state, targetScope, input.type, key, content), scope: targetScope, type: input.type, ...(key ? { key } : {}), content, tags,
    sourceKind, via: input.via ?? (sourceKind === 'explicit' ? 'explicit' : 'extraction'), originSession: input.originSession ?? null,
    ...(input.originSessionId ? { originSessionId: input.originSessionId } : {}),
    events: normalizeEvidence(input.events), evidence: normalizeEvidenceRefs(input.evidence ?? (input.events ?? []).map(e => ({ kind: 'user_request', seq: e.seq, summary: e.redacted }))),
    ...(input.evidenceIds?.length ? { evidenceIds: [...new Set(input.evidenceIds)] } : {}),
    ...(input.sourceTaskIds?.length ? { sourceTaskIds: [...new Set(input.sourceTaskIds)].slice(0, 8) } : {}),
    ...(input.pinned === true ? { pinned: true } : {}),
    createdAt, updatedAt: createdAt, version: 1, valid: true,
    ...usage,
    ...(input.lastVerifiedAt !== undefined ? { lastVerifiedAt: input.lastVerifiedAt } : {}),
    ...(input.confidence !== undefined ? { confidence: input.confidence } : {}) }
  if (needsVerification) { item.needsVerification = true; item.status = 'provisional' }
  state.items.push(item)
  return item
}
export function updateItem(state, id, changes, config, now, { automatic = false, scope, via, events, originSession } = {}) {
  const item = state.items.find(i => i.id === id && i.valid)
  if (!item) throw new MemoryError('not_found_or_not_visible', 404)
  if (!automatic && scope !== undefined && item.scope !== 'user' && item.scope !== scope) throw new MemoryError('not_found_or_not_visible', 404)
  if (automatic && (scope !== item.scope || (item.needsVerification && via !== 'consolidation'))) throw new MemoryError('not_found_or_not_visible', 404)
  exactKeys(changes, [], ['content', 'key', 'tags', 'type', 'confidence', 'needsVerification', 'status', 'pinned', 'staleReason'], 'invalid_update_fields')
  if (Object.keys(changes).length === 0) throw new MemoryError('no_changes')
  if (automatic && (item.sourceKind === 'explicit' || item.via === 'user' || item.via === 'corrected')) throw new MemoryError('explicit_priority', 409)
  if (changes.confidence !== undefined && (typeof changes.confidence !== 'number' || !Number.isFinite(changes.confidence) || changes.confidence < 0 || changes.confidence > 1)) throw new MemoryError('invalid_confidence')
  if (changes.needsVerification !== undefined && typeof changes.needsVerification !== 'boolean') throw new MemoryError('invalid_verification_flag')
  if (changes.status !== undefined && !['active', 'archived', 'stale'].includes(changes.status)) throw new MemoryError('invalid_status')
  if (automatic && (changes.status !== undefined || changes.pinned !== undefined || changes.staleReason !== undefined)) throw new MemoryError('invalid_update_fields')
  const content = changes.content === undefined ? item.content : normalizeContent(changes.content, config, 'content', !automatic)
  const key = Object.hasOwn(changes, 'key') ? normalizeKey(changes.key) : item.key
  const tags = changes.tags === undefined ? item.tags : normalizeTags(changes.tags)
  const type = changes.type ?? item.type
  if (!TYPES.has(type)) throw new MemoryError('invalid_type')
  if (keyConflict(state, item.scope, type, key, id)) throw new MemoryError('key_exists_use_update', 409)
  if (automatic && content !== item.content && isDeletedContent(state, item.scope, type, content)) throw new MemoryError('tombstoned_content', 409)
  const updated = { ...item, content, tags, type, updatedAt: now, version: item.version + 1 }
  if (key !== undefined) updated.key = key; else delete updated.key
  if (automatic) {
    if (via !== undefined) { if (!['extraction', 'consolidation'].includes(via)) throw new MemoryError('invalid_via'); updated.via = via }
    if (changes.confidence !== undefined) updated.confidence = changes.confidence
    if (changes.needsVerification !== undefined) {
      if (changes.needsVerification) { updated.needsVerification = true; updated.status = 'provisional'; updated.lastVerifiedAt = null }
      else { delete updated.needsVerification; updated.status = 'active'; updated.lastVerifiedAt = now }
    }
    if (events !== undefined) updated.events = normalizeEvidence(events)
    if (originSession !== undefined) updated.originSession = originSession
    if (via === 'extraction') delete updated.evidenceIds
  } else {
    updated.via = 'user'; delete updated.needsVerification; updated.lastVerifiedAt = now
    if (changes.status !== undefined) updated.status = changes.status
    else updated.status = 'active'
    if (changes.pinned === true) updated.pinned = true; else if (changes.pinned === false) delete updated.pinned
    if (changes.status === 'active') { delete updated.archivedAt; delete updated.archiveReason; delete updated.staleReason }
  }
  if (!updated.needsVerification) delete updated.previous
  if (content !== item.content || type !== item.type || key !== item.key || JSON.stringify(tags) !== JSON.stringify(item.tags)) state.rollouts = state.rollouts.filter(r => r.scope !== item.scope)
  if (!automatic && (content !== item.content || type !== item.type)) {
    updated.events = (item.events ?? []).map(e => ({ seq: e.seq, redacted: '' }))
    updated.evidence = (item.evidence ?? []).map(e => ({ kind: e.kind, seq: e.seq, ...(e.sessionId ? { sessionId: e.sessionId } : {}) }))
  }
  state.items[state.items.indexOf(item)] = updated
  return updated
}
export function replacePendingCandidate(state, id, input, config, now, { scope } = {}) {
  const item = state.items.find(i => i.id === id && i.valid)
  if (!item || (scope !== undefined && item.scope !== scope)) throw new MemoryError('not_found_or_not_visible', 404)
  if (!item.needsVerification) throw new MemoryError('not_pending_verification', 409)
  if (item.sourceKind === 'explicit' || item.via === 'user' || item.via === 'corrected') throw new MemoryError('explicit_priority', 409)
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new MemoryError('invalid_update_fields')
  const type = input.type ?? item.type
  if (!TYPES.has(type)) throw new MemoryError('invalid_type')
  const content = normalizeContent(input.content, config, 'content', false)
  const key = Object.hasOwn(input, 'key') ? normalizeKey(input.key) : item.key
  const tags = input.tags === undefined ? item.tags : normalizeTags(input.tags)
  if (keyConflict(state, item.scope, type, key, id)) throw new MemoryError('key_exists_use_update', 409)
  if (isDeletedContent(state, item.scope, type, content)) throw new MemoryError('tombstoned_content', 409)
  if (input.confidence !== undefined && (typeof input.confidence !== 'number' || !Number.isFinite(input.confidence) || input.confidence < 0.6 || input.confidence > 1)) throw new MemoryError('invalid_confidence')
  const updated = { ...item, content, tags, type, events: normalizeEvidence(input.events), evidence: normalizeEvidenceRefs(input.evidence ?? (input.events ?? []).map(e => ({ kind: 'user_request', seq: e.seq, summary: e.redacted }))), updatedAt: now, version: item.version + 1, via: 'extraction', status: 'provisional' }
  if (key !== undefined) updated.key = key; else delete updated.key
  if (input.confidence !== undefined) updated.confidence = input.confidence
  if (input.originSession !== undefined) updated.originSession = input.originSession
  if (input.originSessionId !== undefined) updated.originSessionId = input.originSessionId
  delete updated.evidenceIds
  if (content !== item.content || type !== item.type || key !== item.key || JSON.stringify(tags) !== JSON.stringify(item.tags)) state.rollouts = state.rollouts.filter(r => r.scope !== item.scope)
  state.items[state.items.indexOf(item)] = updated
  return updated
}
export function deleteItem(state, id, config, now, { automatic = false, scope } = {}) {
  const item = state.items.find(i => i.id === id && i.valid)
  if (!item) throw new MemoryError('not_found_or_not_visible', 404)
  if (automatic && (item.scope !== scope || item.sourceKind === 'explicit' || item.via === 'user' || item.via === 'corrected')) throw new MemoryError('explicit_priority', 409)
  if (!automatic && scope !== undefined && item.scope !== 'user' && item.scope !== scope) throw new MemoryError('not_found_or_not_visible', 404)
  if (state.tombstones.length >= 4096 && !state.tombstones.some(t => t.id === id)) throw new MemoryError('capacity_tombstones', 409)
  state.pending = state.pending.map(p => ({ ...p, itemIds: (p.itemIds ?? []).filter(x => x !== id) })).filter(p => p.force === true || (p.itemIds ?? []).length > 0 || (p.taskIds ?? []).length > 0)
  state.tombstones = state.tombstones.filter(t => t.id !== id)
  state.tombstones.push({ id, scope: item.scope, type: item.type, version: item.version + 1, updatedAt: now, watermark: sha(JSON.stringify([state.epoch, state.revision + 1, id, item.version + 1]), 24), tag: contentTag(state, item.scope, item.type, item.content) })
  state.items = state.items.filter(i => i.id !== id)
  state.rollouts = state.rollouts.filter(r => r.scope !== item.scope)
  state.tasks = state.tasks.filter(t => t.scope !== item.scope)
  state.topics = state.topics.filter(t => t.scope !== item.scope)
  state.skills = state.skills.filter(t => t.scope !== item.scope)
  return { id, scope: item.scope, deleted: true }
}
function mdEscape(s) { return referenceText(s).replace(/\n/g, '  \n') }
const TYPE_RANK = { preference: 0, user_fact: 1, project_convention: 2, decision: 3, verification: 4, fact: 5, project_fact: 6, procedure: 7, pitfall: 8 }
export function comparePriority(a, b) {
  const rank = i => (i.pinned ? -2 : 0) + (i.via === 'user' ? 0 : i.via === 'corrected' ? 1 : i.via === 'explicit' ? 2 : 3)
  const project = i => i.scope.startsWith('project:') ? 0 : 1
  return (rank(a) - rank(b)) || ((i => i.sourceKind === 'explicit' ? 0 : 1)(a) - (i => i.sourceKind === 'explicit' ? 0 : 1)(b))
    || (project(a) - project(b)) || ((i => TYPE_RANK[i.type] ?? 9)(a) - (i => TYPE_RANK[i.type] ?? 9)(b))
    || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || a.id.localeCompare(b.id)
}
function rawRows(all, config) {
  const rows = []; let budget = config.max_raw_chars - 100
  for (const i of all.slice().sort((a, b) => comparePriority(a, b) || a.id.localeCompare(b.id))) {
    const text = '<memory-entry scope="' + i.scope + '" id="' + i.id + '" type="' + i.type + '" version="' + i.version + '">\n' + referenceText(clip(i.content, config.max_item_chars)) + '\n</memory-entry>'
    if (codePoints(text) > budget) continue
    budget -= codePoints(text) + 2; rows.push({ item: i, text })
  }
  return rows
}
function validRollouts(state) {
  return (state.rollouts ?? []).filter(r => r.valid !== false && r.status !== 'archived' && isSafeScope(r.scope) && Array.isArray(r.cites) && r.cites.length > 0
    && r.cites.every(id => state.items.some(i => i.id === id && i.valid && !i.needsVerification && i.scope === r.scope)))
}
export function render(state, config, { viewScope = 'all', now = Date.now() } = {}) {
  if (viewScope !== 'all' && !isSafeScope(viewScope)) throw new MemoryError('invalid_scope')
  const all = usableItems(state, viewScope)
  const rollouts = validRollouts(state).filter(r => r.scope === viewScope)
  const fullSummary = buildMemorySummary(state, config, viewScope, { budget: config.max_summary_chars, now }) || ''
  const summary = fullSummary ? fullSummary : ''
  const rowSet = rawRows(all, config)
  const raw = '<!-- raw_memories v1 -->\n' + rowSet.map(r => r.text).join('\n\n') + (rowSet.length ? '\n' : '')
  const manual = buildManual(state, config, viewScope, { now })
  const files = { 'MEMORY.md': manual, 'raw_memories.md': raw }
  if (summary) files['memory_summary.md'] = summary + (summary.endsWith('\n') ? '' : '\n')
  for (const r of rollouts.slice(0, config.max_rollout_summaries)) {
    const cited = (r.cites ?? []).map(id => all.find(i => i.id === id)).filter(Boolean)
    const text = clip(r.summary, config.max_rollout_chars) + cited.map(i => '\n- ' + i.id + ': ' + clip(referenceText(i.content), config.max_item_chars)).join('')
    files['rollout_summaries/' + safeName('session', r.id) + '.md'] = '<!-- rollout_summary v1 -->\n<memory-entry scope="' + r.scope + '" id="' + r.id + '" session="' + r.id + '">\n' + referenceText(text) + '\n</memory-entry>\n'
  }
  const tasks = (state.tasks ?? []).filter(t => t.scope === viewScope && t.status === 'active').sort((a, b) => timestampMs(b.updatedAt) - timestampMs(a.updatedAt)).slice(0, config.max_rollout_summaries)
  for (const task of tasks) files['rollout_summaries/' + safeName('task', task.id) + '.md'] = taskMarkdown(task)
  const skills = buildSkills(state, viewScope, config, now).filter(s => s.status !== 'archived').slice(0, 40)
  for (const skill of skills) files['skills/' + skill.slug + '/SKILL.md'] = skillMarkdown(skill)
  const summaryEntries = summary.split('\n').filter(l => l.startsWith('- ')).length
  const capacities = {
    entries: { used: all.length, max: config.max_entries },
    raw: { used: rowSet.length, maxChars: config.max_raw_chars, chars: codePoints(raw), omitted: all.length - rowSet.length },
    rollouts: { used: rollouts.length + tasks.length, max: config.max_rollout_summaries, chars: rollouts.reduce((n, r) => n + codePoints(r.summary), 0), maxChars: config.max_rollout_summaries * config.max_rollout_chars },
    summary: { used: codePoints(summary), maxChars: config.max_summary_chars, entries: Math.max(0, summaryEntries) },
    manual: { chars: codePoints(manual) },
    tasks: tasks.length, skills: skills.length,
  }
  return { summary, manual, raw, rollouts, files, capacities, rawOmitted: all.length - rowSet.length, summaryOmitted: Math.max(0, all.length - summaryEntries), hidden: state.items.filter(i => i.valid && i.needsVerification && (viewScope === 'all' || i.scope === viewScope)).length }
}
function derivedName(scope) { return scope === USER_SCOPE ? 'user' : 'projects/' + scope.slice(8) }
export function renderViews(state, config) {
  // The persisted view is verified byte for byte. Use the same time on
  // every reload of a revision, including revisions written before this
  // field was introduced. Live retrieval still uses the request clock.
  const now = state.projectionAt ?? state.items.reduce((latest, item) =>
    Math.max(latest, timestampMs(item.updatedAt), timestampMs(item.createdAt)), 0)
  const all = usableItems(state, 'all')
  const scopes = [...new Set(['user', ...state.items.filter(i => i.valid && isSafeScope(i.scope)).map(i => i.scope), ...validRollouts(state).map(r => r.scope), ...(state.tasks ?? []).map(t => t.scope).filter(isSafeScope), ...(state.skills ?? []).map(t => t.scope).filter(isSafeScope), ...state.tombstones.map(t => t.scope).filter(isSafeScope), ...state.pending.map(p => p.scope).filter(isSafeScope)])]
  const files = {}; const views = {}
  for (const scope of scopes) {
    const view = render(state, config, { viewScope: scope, now })
    views[scope] = view
    for (const [rel, text] of Object.entries(view.files)) files[derivedName(scope) + '/' + rel] = text
  }
  return { files, views, capacities: { entries: { used: all.length, max: config.max_entries } } }
}
export function injectSelection(state, config, scope, { budget = config.max_inject_chars, context = null } = {}) {
  if (!config.use_memories || !state || budget < 128) return { text: '', coreIds: [], indexIds: [], chars: 0 }
  if (!isSafeScope(scope)) return { text: '', coreIds: [], indexIds: [], chars: 0 }
  if (!config.progressive_memory_enabled) {
    const text = legacyInjectionText(state, config, scope, budget)
    return { text, coreIds: [], indexIds: [], chars: codePoints(text), legacy: true }
  }
  return buildInjectionSelection(state, config, scope, { budget, context: context ?? {} })
}
export function injectText(state, config, scope, budget = config.max_inject_chars, context = null) {
  return injectSelection(state, config, scope, { budget, context }).text
}
export function bumpError(state, code) {
  state.stats.failed[code] = (state.stats.failed[code] ?? 0) + 1
  const keys = Object.keys(state.stats.failed)
  if (keys.length > 16) state.stats.failed = Object.fromEntries(keys.slice(-16).map(k => [k, state.stats.failed[k]]))
  state.stats.lastError = code
  state.stats.lastErrorAt = new Date().toISOString()
}
export function addRollout(state, config, { scope, summary, cites, at, sessionId }) {
  if (!summary || !cites?.length || config.max_rollout_summaries < 1) return undefined
  const valid = cites.filter((id, n) => cites.indexOf(id) === n && state.items.some(i => i.id === id && i.valid && !i.needsVerification && i.scope === scope))
  if (!valid.length) return undefined
  const clean = clip(redact(summary), config.max_rollout_chars)
  const id = sha(JSON.stringify([state.epoch, sessionId ?? '', at, clean, valid]), 12)
  const prior = state.rollouts.find(r => r.valid && r.scope === scope && r.status === 'active' && r.summary === clean
    && JSON.stringify(r.cites) === JSON.stringify(valid.slice(0, 24)))
  if (prior) return prior
  state.rollouts = state.rollouts.filter(r => r.id !== id)
  const r = { id, scope, summary: clean, cites: valid.slice(0, 24), createdAt: at, updatedAt: at, sessionId: sessionId ?? null, valid: true, status: 'active', lastUsedAt: null, usageCount: 0, retrievalCount: 0, injectionCount: 0 }
  state.rollouts.push(r)
  while (state.rollouts.length > config.max_rollout_summaries) state.rollouts.shift()
  return r
}
function cleanList(values, max = 12, length = 240) {
  const out = []
  for (const v of Array.isArray(values) ? values : []) {
    if (typeof v !== 'string') continue
    const s = clip(redact(v).replace(/\s+/g, ' ').trim(), length)
    if (s && !out.includes(s)) out.push(s)
    if (out.length >= max) break
  }
  return out
}
function cleanFailures(values) {
  const out = []
  for (const v of Array.isArray(values) ? values : []) {
    if (!v || typeof v !== 'object') continue
    const entry = { symptom: clip(redact(String(v.symptom ?? '')).trim(), 240), cause: clip(redact(String(v.cause ?? '')).trim(), 240), solution: clip(redact(String(v.solution ?? '')).trim(), 300) }
    if (!entry.symptom && !entry.solution) continue
    out.push(entry)
    if (out.length >= 8) break
  }
  return out
}
function cleanVerification(values) {
  const out = []
  for (const v of Array.isArray(values) ? values : []) {
    if (!v || typeof v !== 'object') continue
    const entry = { command: clip(redact(String(v.command ?? '')).trim(), 240), result: clip(redact(String(v.result ?? '')).trim(), 240) }
    if (!entry.command && !entry.result) continue
    out.push(entry)
    if (out.length >= 8) break
  }
  return out
}
export function addTaskSummary(state, input, config, now) {
  const scope = input.scope
  if (!isSafeScope(scope)) throw new MemoryError('invalid_scope')
  const task = clip(redact(String(input.task ?? '')).replace(/\s+/g, ' ').trim(), 240)
  if (!task) throw new MemoryError('invalid_task')
  const outcome = ['success', 'partial', 'failed', 'uncertain'].includes(input.outcome) ? input.outcome : 'uncertain'
  const summary = clip(redact(String(input.summary ?? '')).trim(), config.max_rollout_chars)
  const summaryData = {
    scope, sessionId: input.sessionId ?? null, task, outcome, summary,
    taskGateId: typeof input.taskGateId === 'string' ? clip(redact(input.taskGateId), 120) : null,
    taskGateVersion: Number.isInteger(input.taskGateVersion) ? input.taskGateVersion : null,
    keywords: cleanList(input.keywords, 12, 64), importantFiles: cleanList(input.importantFiles, 16, 300),
    successfulApproaches: cleanList(input.successfulApproaches, 12, 360), failuresAndFixes: cleanFailures(input.failuresAndFixes),
    verification: cleanVerification(input.verification), reusableKnowledge: cleanList(input.reusableKnowledge, 12, 360),
    userPreferences: cleanList(input.userPreferences, 12, 360), evidenceRefs: normalizeEvidenceRefs(input.evidenceRefs, 12),
  }
  const sourceHash = sha(JSON.stringify([scope, input.sessionId ?? '', task, outcome, summary, summaryData.keywords, input.taskGateId ?? '', input.taskGateVersion ?? '']), 24)
  const prior = (state.tasks ?? []).find(t => t.dedupeKey === sourceHash || (summaryData.taskGateId && t.taskGateId === summaryData.taskGateId && t.scope === scope))
  if (prior) {
    const merged = { ...prior, ...summaryData, updatedAt: now, version: prior.version + 1, status: input.status ?? prior.status, dedupeKey: prior.dedupeKey ?? sourceHash }
    if (JSON.stringify({ ...merged, status: prior.status, updatedAt: 0, version: 0 }) === JSON.stringify({ ...prior, updatedAt: 0, version: 0 })) return prior
    if (merged.status === 'provisional') merged.lastVerifiedAt = null
    state.tasks[state.tasks.indexOf(prior)] = merged
    return merged
  }
  let id = sha(JSON.stringify([state.epoch, scope, 'task', sourceHash]), 12)
  while ((state.tasks ?? []).some(t => t.id === id)) id = sha(crypto.randomUUID(), 12)
  const createdAt = input.createdAt ?? now
  const taskSummary = { id, dedupeKey: sourceHash, ...summaryData, status: input.status ?? 'provisional', createdAt, updatedAt: now, version: 1, lastVerifiedAt: input.lastVerifiedAt ?? null, lastUsedAt: null, usageCount: 0, retrievalCount: 0, injectionCount: 0 }
  ;(state.tasks ??= []).push(taskSummary)
  return taskSummary
}
export function activateTask(state, id, now) {
  const task = (state.tasks ?? []).find(t => t.id === id)
  if (!task) return undefined
  task.status = 'active'; task.lastVerifiedAt = now; task.updatedAt = now
  return task
}
export function refreshKnowledge(state, config, now) {
  const scopes = [...new Set(['user', ...state.items.filter(i => i.valid).map(i => i.scope), ...(state.tasks ?? []).map(t => t.scope), ...(state.tombstones ?? []).map(t => t.scope)])].filter(isSafeScope)
  const topics = [], skills = []
  for (const scope of scopes) {
    topics.push(...buildTopics(state, scope, config, now))
    skills.push(...buildSkills(state, scope, config, now))
  }
  state.topics = topics
  state.skills = skills
  return { topics, skills }
}
export function searchMatches(state, scope, query, config, context = null) {
  if (typeof query !== 'string' || !query.trim() || codePoints(query) > 256) throw new MemoryError('invalid_query')
  if (!isSafeScope(scope)) throw new MemoryError('invalid_scope')
  const q = lexicalTokens(query); if (!q.length) throw new MemoryError('invalid_query')
  return usableItems(state, 'all').filter(i => i.scope === USER_SCOPE || (scope !== USER_SCOPE && i.scope === scope)).map(i => {
    const scored = relevanceScore({ text: i.content + '\n' + (i.key ?? '') + '\n' + i.tags.join(' ') + '\n' + i.type, tags: i.tags, type: i.type, status: i.status, scope: i.scope, verified: i.lastVerifiedAt || (i.confidence ?? 0) >= 0.85, explicit: i.sourceKind === 'explicit', corrected: i.via === 'corrected', pinned: i.pinned, lastUsedAt: i.lastUsedAt, usageCount: i.usageCount, retrievalCount: i.retrievalCount, updatedAt: i.updatedAt, now: Date.now(), query, context: context ?? {} })
    return { i, score: scored.score, scoreParts: scored.parts }
  }).filter(r => r.scoreParts.text > 0).sort((a, b) => b.score - a.score || comparePriority(a.i, b.i) || a.i.id.localeCompare(b.i.id))
}
export function searchState(state, scope, query, limit, config, context = null) {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new MemoryError('invalid_limit')
  const max = Math.min(Math.max(1, limit ?? 5), 20)
  const rows = searchMatches(state, scope, query, config, context).slice(0, max)
  return rows.map(({ i, score, scoreParts }) => ({ id: i.id, scope: i.scope, type: i.type, key: i.key ?? null, content: clip(referenceText(i.content), 360), tags: i.tags, sourceKind: i.sourceKind, via: i.via, originSession: i.originSession, version: i.version, updatedAt: new Date(i.updatedAt).toISOString(), score, scoreParts }))
}
export function searchResult(state, scope, query, limit, config, context = null) {
  const rows = searchMatches(state, scope, query, config, context)
  const max = Math.min(Math.max(1, limit ?? 5), 20)
  return { rows: rows.slice(0, max), total: rows.length }
}
export function compactError(code) { const s = String(code ?? 'internal_error'); return /^[a-z][a-z0-9_]{1,63}$/.test(s) ? s : 'internal_error' }
export function tokens(query) { return lexicalTokens(query) }
export { clip, codePoints, migrateState, timestampMs }
