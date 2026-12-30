import fs from 'node:fs'
import path from 'node:path'
import { projectId } from './pathing.js'
import { codePoints } from './config.js'

export const STATE_VERSION = 2
export const ITEM_STATUSES = new Set(['active', 'provisional', 'stale', 'archived', 'deleted'])

export function newStats() {
  return {
    extractions: 0, consolidations: 0, failed: {}, lastExtractAt: null, lastConsolidateAt: null,
    phase1Calls: 0, phase2Calls: 0, modelInputChars: 0, modelOutputChars: 0,
    estimatedInputTokens: 0, estimatedOutputTokens: 0, skippedConsolidations: 0,
    injections: 0, retrievals: 0, reads: 0, lastInjectionChars: 0, lastRetrievalAt: null,
    lastSuccessAt: null, lastError: null, lastErrorAt: null, phase1NoOutput: 0, phase2NoChanges: 0,
  }
}

export function initialUsage(now = 0, { sourceKind = 'explicit', needsVerification = false } = {}) {
  const active = !needsVerification
  return {
    createdAt: now, updatedAt: now, lastUsedAt: null, usageCount: 0, retrievalCount: 0, injectionCount: 0,
    lastVerifiedAt: active ? now : null,
    status: needsVerification ? 'provisional' : 'active',
  }
}

export function timestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') { const n = Date.parse(value); return Number.isFinite(n) ? n : 0 }
  return 0
}

function normalizeEvidenceList(evidence, events) {
  if (Array.isArray(evidence) && evidence.length) {
    const out = []
    for (const e of evidence) {
      if (!e || typeof e !== 'object' || !Number.isInteger(e.seq) || e.seq < 0) continue
      out.push({ kind: typeof e.kind === 'string' ? e.kind : 'event', seq: e.seq, ...(e.sessionId ? { sessionId: String(e.sessionId) } : {}), ...(e.summary ? { summary: String(e.summary).slice(0, 240) } : {}) })
    }
    if (out.length) return out.slice(-8)
  }
  return (Array.isArray(events) ? events : []).filter(e => Number.isInteger(e?.seq) && e.seq >= 0).slice(-8)
    .map(e => ({ kind: 'user_request', seq: e.seq, ...(e.redacted ? { summary: String(e.redacted).slice(0, 240) } : {}) }))
}

function normalizeItem(item, now) {
  const createdAt = timestampMs(item.createdAt) || now
  const updatedAt = timestampMs(item.updatedAt) || createdAt
  const status = item.status ?? (item.needsVerification ? 'provisional' : 'active')
  const out = {
    ...item,
    tags: Array.isArray(item.tags) ? item.tags : [],
    events: Array.isArray(item.events) ? item.events : [],
    evidence: normalizeEvidenceList(item.evidence, item.events),
    createdAt, updatedAt,
    lastUsedAt: item.lastUsedAt ?? null,
    usageCount: item.usageCount ?? 0,
    retrievalCount: item.retrievalCount ?? 0,
    injectionCount: item.injectionCount ?? 0,
    lastVerifiedAt: item.lastVerifiedAt ?? (item.needsVerification ? null : updatedAt),
    status,
  }
  if (item.needsVerification) out.needsVerification = true
  return out
}

function normalizeRollout(r, now) {
  const createdAt = timestampMs(r.createdAt) || now
  return {
    ...r,
    status: r.status ?? 'active',
    createdAt, updatedAt: timestampMs(r.updatedAt) || createdAt,
    lastUsedAt: r.lastUsedAt ?? null, usageCount: r.usageCount ?? 0,
    retrievalCount: r.retrievalCount ?? 0, injectionCount: r.injectionCount ?? 0,
  }
}

function normalizeTask(t, now) {
  const createdAt = timestampMs(t.createdAt) || now
  return {
    ...t,
    version: Number.isInteger(t.version) ? t.version : 1,
    status: t.status ?? 'provisional',
    createdAt, updatedAt: timestampMs(t.updatedAt) || createdAt,
    lastUsedAt: t.lastUsedAt ?? null, usageCount: t.usageCount ?? 0,
    retrievalCount: t.retrievalCount ?? 0, injectionCount: t.injectionCount ?? 0,
    lastVerifiedAt: t.lastVerifiedAt ?? null,
  }
}

export function migrateState(input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const s = structuredClone(input)
  s.version = STATE_VERSION
  s.items = Array.isArray(s.items) ? s.items.map(item => normalizeItem(item, now)) : []
  s.tombstones = Array.isArray(s.tombstones) ? s.tombstones : []
  s.pending = Array.isArray(s.pending) ? s.pending : []
  s.rollouts = Array.isArray(s.rollouts) ? s.rollouts.map(r => normalizeRollout(r, now)) : []
  s.tasks = Array.isArray(s.tasks) ? s.tasks.map(t => normalizeTask(t, now)) : []
  s.topics = Array.isArray(s.topics) ? s.topics : []
  s.skills = Array.isArray(s.skills) ? s.skills : []
  s.usage = s.usage && typeof s.usage === 'object' && !Array.isArray(s.usage) ? s.usage : {}
  s.usage.topics ??= {}
  s.usage.skills ??= {}
  s.usage.rollouts ??= {}
  s.consolidation = s.consolidation && typeof s.consolidation === 'object' && !Array.isArray(s.consolidation) ? s.consolidation : {}
  s.projectVersions = s.projectVersions && typeof s.projectVersions === 'object' && !Array.isArray(s.projectVersions) ? s.projectVersions : {}
  s.sessions = s.sessions && typeof s.sessions === 'object' && !Array.isArray(s.sessions) ? s.sessions : {}
  s.stats = { ...newStats(), ...(s.stats && typeof s.stats === 'object' ? s.stats : {}) }
  if (!s.stats.failed || typeof s.stats.failed !== 'object') s.stats.failed = {}
  return s
}

function protectedItem(item) {
  return item.sourceKind === 'explicit' || item.via === 'user' || item.via === 'corrected' || item.pinned === true
}

function projectRoots(state) {
  const roots = new Map()
  for (const session of Object.values(state.sessions ?? {})) {
    const header = session?.header
    if (!header || typeof header.cwd !== 'string') continue
    try {
      const pid = projectId(header)?.id
      if (pid) roots.set('project:' + pid, header.cwd)
    } catch {}
  }
  return roots
}

function readPackageVersion(root) {
  try {
    const file = path.join(root, 'package.json')
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > 256 * 1024) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return typeof parsed?.version === 'string' && parsed.version.length <= 64 ? parsed.version : null
  } catch { return null }
}

/**
 * Deterministic lifecycle maintenance. Explicit, user-corrected and pinned memories
 * never auto-expire. Old automatic material is archived first so it can be restored.
 */
export function maintainState(state, config, now = Date.now(), { inspectProjectVersion = true } = {}) {
  const counts = { archived: 0, stale: 0, archivedRollouts: 0, archivedTasks: 0 }
  if (inspectProjectVersion) {
    for (const [scope, root] of projectRoots(state)) {
      const version = readPackageVersion(root)
      if (!version) continue
      const prior = state.projectVersions?.[scope]?.version
      if (prior && prior !== version) {
        for (const item of state.items) {
          if (!item.valid || item.scope !== scope || protectedItem(item)) continue
          if (!['project_fact', 'project_convention', 'procedure', 'verification', 'decision', 'fact'].includes(item.type)) continue
          item.status = 'stale'
          item.needsVerification = true
          item.staleReason = 'project_version_changed'
          item.updatedAt = now
          counts.stale++
        }
      }
      (state.projectVersions ??= {})[scope] = { version, checkedAt: now, root }
    }
  }
  const pendingNotes = new Set((state.pending ?? []).flatMap(p => p.itemIds ?? []))
  const pendingTasks = new Set((state.pending ?? []).flatMap(p => p.taskIds ?? []))
  if (config.archive_unused_memories && config.max_unused_days > 0) {
    const cutoff = config.max_unused_days * 86400000
    for (const item of state.items) {
      if (!item.valid || protectedItem(item) || item.status !== 'active' || pendingNotes.has(item.id)) continue
      if (item.sourceKind !== 'transcript') continue
      const last = Math.max(timestampMs(item.lastUsedAt), timestampMs(item.lastVerifiedAt), timestampMs(item.updatedAt), timestampMs(item.createdAt))
      if (!last || now - last <= cutoff) continue
      if ((item.usageCount ?? 0) > 0 || (item.retrievalCount ?? 0) > 0) continue
      item.status = 'archived'
      item.archivedAt = now
      item.archiveReason = 'unused'
      item.updatedAt = now
      counts.archived++
    }
  }
  if (config.max_rollout_age_days > 0) {
    const cutoff = config.max_rollout_age_days * 86400000
    for (const task of state.tasks ?? []) {
      if (pendingTasks.has(task.id) || (task.status !== 'active' && task.status !== 'provisional')) continue
      const last = Math.max(timestampMs(task.lastUsedAt), timestampMs(task.updatedAt), timestampMs(task.createdAt))
      if (!last || now - last <= cutoff) continue
      if ((task.usageCount ?? 0) > 0 || (task.retrievalCount ?? 0) > 0) continue
      task.status = 'archived'
      task.archivedAt = now
      counts.archivedTasks++
    }
    for (const rollout of state.rollouts ?? []) {
      if (rollout.status === 'archived') continue
      const last = Math.max(timestampMs(rollout.lastUsedAt), timestampMs(rollout.updatedAt), timestampMs(rollout.createdAt))
      if (!last || now - last <= cutoff) continue
      if ((rollout.usageCount ?? 0) > 0 || (rollout.retrievalCount ?? 0) > 0) continue
      rollout.status = 'archived'
      rollout.archivedAt = now
      counts.archivedRollouts++
    }
  }
  return counts
}

export function restoreItem(item, now = Date.now()) {
  if (!item || !item.valid) return false
  item.status = 'active'
  delete item.archivedAt
  delete item.archiveReason
  delete item.staleReason
  delete item.needsVerification
  item.lastVerifiedAt = now
  item.updatedAt = now
  return true
}

export function textChars(s) { return codePoints(String(s ?? '')) }
