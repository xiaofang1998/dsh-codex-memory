import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { clip, codePoints } from './config.js'
import { MemoryError, checkState, newState, renderViews } from './store.js'
import { sha } from './pathing.js'
import { migrateState, STATE_VERSION } from './lifecycle.js'

const STAMP = 'memory-derivation-stamp'
const LOCK_WAIT_MS = 12000
const LOCK_TTL_MS = 30000
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const PROJECTION_CONFIG_KEYS = ['max_summary_chars', 'max_raw_chars', 'max_item_chars', 'max_rollout_summaries', 'max_rollout_chars', 'max_inject_chars', 'core_memory_max_chars', 'memory_index_max_chars', 'progressive_memory_enabled', 'relevance_ranking_enabled', 'skill_distillation_enabled', 'skill_min_successful_tasks']

function projectionFilesSame(a, b) {
  const keys = Object.keys(a).sort()
  return keys.length === Object.keys(b).length && keys.every((key, n) => Object.keys(b).sort()[n] === key && a[key] === b[key])
}
export function computeAuthorityHash(state) {
  const { projections, projectionHash, authorityHash, ...authority } = state
  return sha(JSON.stringify(authority), 64)
}
export function projectionConfigHash(config) {
  // Existing views use the normal config-change rebuild after integrity checks.
  return sha(JSON.stringify({ renderer: 5, config: Object.fromEntries(PROJECTION_CONFIG_KEYS.map(key => [key, config[key]])) }), 64)
}

export function stampFor(state, files) {
  // The stamp commits to the authority revision and the owner-chosen secret, not just public projection bytes.
  // verifyProjection re-derives it from state.secret, so editing a note in state.json without the secret fails closed.
  return { epoch: state.epoch, revision: state.revision, hash: sha(JSON.stringify({ epoch: state.epoch, revision: state.revision, files, key: sha(state.secret) }), 64) }
}
export function verifyProjectionIntegrity(state) {
  if (state.revision === 0 && !state.projections) return null
  const p = state.projections
  if (!p || !p.stamp || p.stamp.epoch !== state.epoch || p.stamp.revision !== state.revision || p.stamp.hash !== state.projectionHash) throw new Error('stale_projection')
  const expected = stampFor(state, p.files)
  if (expected.hash !== p.stamp.hash || state.projectionHash !== expected.hash) throw new Error('stale_projection')
  if (p.configHash !== undefined && typeof p.configHash !== 'string') throw new Error('stale_projection')
  if (typeof p.files['user/MEMORY.md'] !== 'string') throw new Error('stale_projection')
  if (Object.entries(p.files).some(([rel, text]) => typeof text !== 'string' || !/^(?:user|projects\/(?:[a-f0-9]{24}|global))\/(?:MEMORY\.md|raw_memories\.md|memory_summary\.md|rollout_summaries\/(?:session|task)-[a-f0-9]{24}\.md|skills\/[a-z0-9][a-z0-9-]{0,63}\/SKILL\.md)$/.test(rel))) throw new Error('stale_projection')
  return p
}
function verifyAuthority(state) {
  if (state.authorityHash === undefined) return
  if (typeof state.authorityHash !== 'string' || state.authorityHash !== computeAuthorityHash(state)) throw new Error('stale_authority')
}
function rebuildProjection(state, config) {
  const files = renderViews(state, config).files
  const stamp = stampFor(state, files)
  state.projections = { stamp, files, configHash: projectionConfigHash(config) }
  state.projectionHash = stamp.hash
}
function reconcileProjection(state, config) {
  const p = verifyProjectionIntegrity(state)
  if (!p) return
  const current = projectionConfigHash(config)
  const actual = renderViews(state, config).files
  if (p.configHash === current) {
    if (!projectionFilesSame(actual, p.files)) throw new Error('stale_projection')
    return
  }
  // v0.1.0 stored no config fingerprint. If the current render still matches, adopt it; otherwise
  // treat the difference as a legitimate configuration change and repair the derived projection.
  if (p.configHash === undefined && projectionFilesSame(actual, p.files)) { p.configHash = current; return }
  rebuildProjection(state, config)
}
export function verifyProjection(state, config) {
  const p = verifyProjectionIntegrity(state)
  if (!p) return null
  if (p.configHash !== projectionConfigHash(config)) throw new Error('stale_projection')
  // Re-render from the authority and compare bytes. A changed state body with an untouched cached projection is stale.
  const actual = renderViews(state, config).files
  if (!projectionFilesSame(actual, p.files)) throw new Error('stale_projection')
  return p
}
function writeAtomic(file, content) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, content, 'utf8')
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
  try { fs.renameSync(tmp, file) } catch (err) { try { fs.unlinkSync(tmp) } catch {} throw err }
}

export class Ledger {
  constructor({ root, config, logger = null, now = () => Date.now() }) {
    this.root = root; this.config = config; this.logger = logger; this.now = now
    this.stateFile = path.join(root, 'state.json')
    this.derived = path.join(root, 'derived')
    this.lockFile = path.join(root, 'commit.lock')
    this.tail = Promise.resolve()
    this.cache = null
  }
  loadFile() {
    let raw
    try { raw = fs.readFileSync(this.stateFile, 'utf8') } catch (err) {
      if (err.code === 'ENOENT') return null
      throw new MemoryError('state_unreadable', 500)
    }
    let state
    try { state = JSON.parse(raw) } catch { throw new MemoryError('state_corrupt', 500) }
    try {
      if (!state || ![1, STATE_VERSION].includes(state.version)) throw new Error('invalid_state')
      if (state.version < STATE_VERSION) {
        // v0.1.x authority was hashed before these new derived fields existed.
        verifyAuthority(state)
        state = migrateState(state, this.now())
        state.authorityHash = computeAuthorityHash(state)
        rebuildProjection(state, this.config)
      } else {
        verifyAuthority(state)
        if (state.revision > 0 || state.projections) reconcileProjection(state, this.config)
      }
      checkState(state, this.config)
    } catch (err) {
      if (err instanceof MemoryError) throw err
      throw new MemoryError('state_corrupt', 500)
    }
    return state
  }
  emptyState() { return newState() }
  // Read the authority on every call. mtime/size are not reliable cross-process change tokens on every filesystem.
  snapshotSync() {
    const state = this.loadFile()
    if (state) this.cache = state
    return state
  }
  async snapshot() {
    try { const state = this.loadFile(); if (state) this.cache = state; return state }
    catch (err) { if (err instanceof MemoryError) throw err; throw new MemoryError('state_unreadable', 500) }
  }
  acquireSync() {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 })
    const deadline = Date.now() + LOCK_WAIT_MS
    for (let attempt = 0; ; attempt++) {
      try {
        const fd = fs.openSync(this.lockFile, 'wx', 0o600)
        const token = crypto.randomUUID()
        try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }), 'utf8'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
        return token
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
        try {
          const st = fs.statSync(this.lockFile)
          let info = null
          try { info = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')) } catch {}
          let dead = false
          if (Number.isInteger(info?.pid) && info.pid > 0) {
            try { process.kill(info.pid, 0) } catch (e) { dead = e.code === 'ESRCH' }
          }
          // Never steal a live process's lock because of clock drift or a long filesystem stall.
          // An unreadable/incomplete lock is recoverable only after the bounded critical-section TTL.
          if (dead || (!info && Date.now() - st.mtimeMs > LOCK_TTL_MS)) {
            try { fs.unlinkSync(this.lockFile) } catch (e) { if (e.code !== 'ENOENT') throw e }
            continue
          }
        } catch (e) { if (e.code === 'ENOENT') continue; throw e }
        if (Date.now() >= deadline) throw new MemoryError('lock_timeout', 503)
        sleepSync(attempt < 8 ? 8 : Math.min(50, 10 + Math.floor(Math.random() * 20)))
      }
    }
  }
  releaseSync(token) {
    if (!token) return
    try {
      const info = JSON.parse(fs.readFileSync(this.lockFile, 'utf8'))
      if (info?.token === token && info.pid === process.pid) fs.unlinkSync(this.lockFile)
    } catch {}
  }
  // Model work and approvals must never happen in |fn|: it is a short synchronous critical section.
  transact(fn) {
    if (typeof fn !== 'function') return Promise.reject(new MemoryError('invalid_transaction'))
    const run = () => {
      const token = this.acquireSync()
      try {
        const state = this.loadFile() ?? newState()
        const before = state.revision
        const result = fn(state)
        if (result && typeof result.then === 'function') throw new MemoryError('async_transaction_forbidden')
        state.revision = before + 1
        state.projectionAt = this.now()
        state.authorityHash = computeAuthorityHash(state)
        state.projections = null; state.projectionHash = ''
        checkState(state, this.config)
        const files = renderViews(state, this.config).files
        const stamp = stampFor(state, files)
        state.projections = { stamp, files, configHash: projectionConfigHash(this.config) }; state.projectionHash = stamp.hash
        checkState(state, this.config)
        // Authority and all readable projections share one atomic file. No old deleted value survives this replace.
        writeAtomic(this.stateFile, JSON.stringify(state))
        this.cache = state
        try { this.mirror(state.projections) }
        catch (err) { this.logger?.warn?.(`codex-memory: authority committed; view regeneration deferred (${err?.code ?? 'io'})`) }
        return result
      } finally { this.releaseSync(token) }
    }
    const work = this.tail.then(run, run)
    this.tail = work.catch(() => {})
    return work
  }
  // Human-readable mirrors are disposable. Only manifest.stamp == authority stamp is usable.
  mirror(p) {
    // `derived/` is the verified cache consumed by readDerivedSync. The profile
    // root also receives the documented user/ and projects/ view for people and
    // external tools; both copies are disposable and share the same authority stamp.
    for (const mirror of [
      { dir: this.derived, manifestFile: path.join(this.derived, 'manifest.json') },
      { dir: this.root, manifestFile: path.join(this.root, 'view-manifest.json') },
    ]) {
      fs.mkdirSync(mirror.dir, { recursive: true, mode: 0o700 })
      let previous = []
      try { previous = Object.keys(JSON.parse(fs.readFileSync(mirror.manifestFile, 'utf8')).files ?? {}) } catch {}
      const manifest = { stamp: p.stamp, format: 2, files: {} }
      for (const [rel, text] of Object.entries(p.files)) {
        if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,4}$/.test(rel) || rel.includes('..')) throw new Error('invalid_projection_path')
        const target = path.join(mirror.dir, rel)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        const footer = `\n<!-- ${STAMP} ${JSON.stringify(p.stamp)} -->\n`
        writeAtomic(target, text + footer)
        manifest.files[rel] = { sha: sha(text), chars: codePoints(text) }
      }
      writeAtomic(mirror.manifestFile, JSON.stringify(manifest))
      // Remove every note from the previous generation, including rollout bodies and last-item views.
      for (const rel of new Set(previous)) {
        if (Object.hasOwn(manifest.files, rel) || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,4}$/.test(rel)) continue
        const target = path.join(mirror.dir, rel)
        try { fs.unlinkSync(target); const dir = path.dirname(target); if (dir !== mirror.dir) { try { fs.rmdirSync(dir) } catch {} } } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTEMPTY') throw e }
      }
    }
  }
  readDerivedSync(rel) {
    let state
    try { state = this.snapshotSync(); if (!state || state.revision === 0) return null; verifyProjection(state, this.config) } catch { return null }
    const p = state.projections
    if (!Object.hasOwn(p.files, rel)) return null
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(this.derived, 'manifest.json'), 'utf8'))
      if (JSON.stringify(manifest.stamp) !== JSON.stringify(p.stamp)) return null
      const entry = manifest.files?.[rel]
      if (!entry || entry.sha !== sha(p.files[rel])) return null
      const text = fs.readFileSync(path.join(this.derived, rel), 'utf8')
      const marker = `\n<!-- ${STAMP} ${JSON.stringify(p.stamp)} -->\n`
      if (!text.endsWith(marker)) return null
      const body = text.slice(0, -marker.length)
      return sha(body) === entry.sha ? { text: body, stamp: p.stamp } : null
    } catch { return null }
  }
  async readDerived(rel) { return this.readDerivedSync(rel) }
}
export { clip }
