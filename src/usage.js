import { redact } from './sanitize.js'
import { estimateTokens } from './config.js'

const EMPTY = () => ({ injectionCount: 0, retrievalCount: 0, usageCount: 0, lastUsedAt: null, lastRetrievedAt: null })

export class UsageTracker {
  constructor({ ledger, config, now = () => Date.now(), logger = null }) {
    this.ledger = ledger; this.config = config; this.now = now; this.logger = logger
    this.pending = new Map()
    this.injectionSeen = new Map()
    this.retrievalSeen = new Map()
    this.stats = { injections: 0, retrievals: 0, reads: 0, lastInjectionChars: 0, lastRetrievalAt: null }
    this.timer = null; this.stopped = false; this.flushing = null
  }
  enabled() { return this.config.usage_tracking_enabled !== false }
  _delta(key) { let d = this.pending.get(key); if (!d) { d = EMPTY(); this.pending.set(key, d) } return d }
  _seen(map, key, id) {
    let set = map.get(key); if (!set) { set = new Set(); map.set(key, set) }
    if (set.has(id)) return false
    set.add(id); return true
  }
  recordInjection(sessionId, ids, chars, turnKey = '0') {
    this.recordInjectionKind('item', sessionId, ids, turnKey, chars)
  }
  recordInjectionKind(kind, sessionId, ids, turnKey = '0', chars = 0) {
    if (!this.enabled() || !sessionId || !Array.isArray(ids) || !ids.length) return
    const turn = String(turnKey ?? '0')
    let added = 0
    for (const id of ids) {
      if (typeof id !== 'string') continue
      if (!this._seen(this.injectionSeen, sessionId + ':' + turn + ':' + kind, id)) continue
      this._delta(kind + ':' + id).injectionCount++
      added++
    }
    if (added) { this.stats.injections += added; this.stats.lastInjectionChars = chars ?? 0; this.schedule() }
  }
  recordSearch(sessionId, ids, turnKey = '0') {
    if (!this.enabled() || !sessionId || !Array.isArray(ids) || !ids.length) return
    const key = sessionId + ':' + String(turnKey ?? '0') + ':search'
    let added = 0
    for (const id of ids) {
      if (typeof id !== 'string' || !this._seen(this.retrievalSeen, key, id)) continue
      this._delta('item:' + id).retrievalCount++
      added++
    }
    if (added) { this.stats.retrievals += added; this.stats.lastRetrievalAt = this.now(); this.schedule() }
  }
  recordSearchResults(kind, sessionId, ids, turnKey = '0') {
    if (!this.enabled() || !sessionId || !Array.isArray(ids) || !ids.length) return
    const key = sessionId + ':' + String(turnKey ?? '0') + ':search:' + kind
    let added = 0
    for (const id of ids) {
      if (typeof id !== 'string' || !this._seen(this.retrievalSeen, key, id)) continue
      this._delta(kind + ':' + id).retrievalCount++
      added++
    }
    if (added) { this.stats.retrievals += added; this.stats.lastRetrievalAt = this.now(); this.schedule() }
  }
  clearSession(sessionId) {
    for (const key of [...this.injectionSeen.keys()]) if (key.startsWith(sessionId + ':')) this.injectionSeen.delete(key)
    for (const key of [...this.retrievalSeen.keys()]) if (key.startsWith(sessionId + ':')) this.retrievalSeen.delete(key)
  }
  recordRead(sessionId, id, turnKey = '0') {
    if (!this.enabled() || !sessionId || typeof id !== 'string') return
    const key = sessionId + ':' + String(turnKey ?? '0') + ':get'
    if (!this._seen(this.retrievalSeen, key, id)) return
    const d = this._delta('item:' + id)
    d.retrievalCount++; d.usageCount++; d.lastUsedAt = this.now()
    this.stats.retrievals++; this.stats.reads++; this.stats.lastRetrievalAt = this.now()
    this.schedule()
  }
  recordKnowledge(kind, id, sessionId, turnKey = '0') {
    if (!this.enabled() || !sessionId || typeof id !== 'string') return
    const key = sessionId + ':' + String(turnKey ?? '0') + ':get:' + kind
    if (!this._seen(this.retrievalSeen, key, id)) return
    const d = this._delta(kind + ':' + id)
    d.retrievalCount++; d.usageCount++; d.lastUsedAt = this.now()
    this.stats.retrievals++; this.stats.reads++; this.stats.lastRetrievalAt = this.now()
    this.schedule()
  }
  snapshot() {
    const items = {}, topics = {}, skills = {}, rollouts = {}
    for (const [key, d] of this.pending) {
      const at = key.indexOf(':'), kind = key.slice(0, at), id = key.slice(at + 1)
      const target = kind === 'item' ? items : kind === 'topic' ? topics : kind === 'skill' ? skills : rollouts
      target[id] = { ...(target[id] ?? EMPTY()) }
      target[id].injectionCount += d.injectionCount
      target[id].retrievalCount += d.retrievalCount
      target[id].usageCount += d.usageCount
      target[id].lastUsedAt = Math.max(Number(target[id].lastUsedAt) || 0, Number(d.lastUsedAt) || 0) || null
      target[id].lastRetrievedAt = Math.max(Number(target[id].lastRetrievedAt) || 0, Number(d.lastRetrievedAt) || 0) || null
    }
    return { items, topics, skills, rollouts, stats: { ...this.stats } }
  }
  async flush() {
    if (this.stopped || !this.pending.size) return
    if (this.flushing) { await this.flushing; if (!this.pending.size) return }
    const pending = new Map(this.pending); this.pending.clear()
    const stats = { ...this.stats }
    const work = this.ledger.transact(state => {
      for (const [key, d] of pending) {
        const at = key.indexOf(':'), kind = key.slice(0, at), id = key.slice(at + 1)
        const apply = obj => {
          if (!obj) return
          obj.injectionCount = (obj.injectionCount ?? 0) + d.injectionCount
          obj.retrievalCount = (obj.retrievalCount ?? 0) + d.retrievalCount
          obj.usageCount = (obj.usageCount ?? 0) + d.usageCount
          if (d.lastUsedAt) obj.lastUsedAt = Math.max(Number(obj.lastUsedAt) || 0, Number(d.lastUsedAt) || 0)
          if (d.lastRetrievedAt) obj.lastRetrievedAt = Math.max(Number(obj.lastRetrievedAt) || 0, Number(d.lastRetrievedAt) || 0)
        }
        if (kind === 'item') apply(state.items.find(i => i.id === id && i.valid))
        else if (kind === 'topic') {
          const u = state.usage.topics[id] ??= EMPTY(); apply(u)
          const t = state.topics.find(x => x.id === id); if (t) apply(t)
        } else if (kind === 'skill') {
          const u = state.usage.skills[id] ??= EMPTY(); apply(u)
          const t = state.skills.find(x => x.id === id); if (t) apply(t)
        } else if (kind === 'rollout') {
          const u = state.usage.rollouts[id] ??= EMPTY(); apply(u)
          const t = state.rollouts.find(x => x.id === id); if (t) apply(t)
          const task = state.tasks.find(x => x.id === id); if (task) apply(task)
        }
      }
      state.stats.injections = (state.stats.injections ?? 0) + stats.injections
      state.stats.retrievals = (state.stats.retrievals ?? 0) + stats.retrievals
      state.stats.reads = (state.stats.reads ?? 0) + stats.reads
      state.stats.lastInjectionChars = stats.lastInjectionChars || state.stats.lastInjectionChars || 0
      if (stats.lastRetrievalAt) state.stats.lastRetrievalAt = new Date(stats.lastRetrievalAt).toISOString()
    }).catch(err => {
      for (const [key, d] of pending) {
        const cur = this.pending.get(key) ?? EMPTY()
        cur.injectionCount += d.injectionCount; cur.retrievalCount += d.retrievalCount; cur.usageCount += d.usageCount
        cur.lastUsedAt = Math.max(Number(cur.lastUsedAt) || 0, Number(d.lastUsedAt) || 0) || null
        cur.lastRetrievedAt = Math.max(Number(cur.lastRetrievedAt) || 0, Number(d.lastRetrievedAt) || 0) || null
        this.pending.set(key, cur)
      }
      this.logger?.warn?.('codex-memory usage flush: ' + (err?.code ?? 'io'))
    })
    this.flushing = work
    try { await work } finally { if (this.flushing === work) this.flushing = null }
  }
  schedule(ms = 800) {
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => { this.timer = null; void this.flush() }, Math.min(Math.max(0, ms), 2147483647))
    this.timer.unref?.()
  }
  async stop() {
    this.stopped = true
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    await this.flush().catch(() => {})
  }
}

export function estimatedCost(input, output) {
  return { estimated: true, inputChars: String(input ?? '').length, outputChars: String(output ?? '').length, inputTokens: estimateTokens(input), outputTokens: estimateTokens(output) }
}
