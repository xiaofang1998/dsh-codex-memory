import { redact } from './sanitize.js'
import { contentText, extractPaths, parseArguments, userEvent, cacheToolResult } from './events.js'
import { clip } from './config.js'

/** Bounded per-session retrieval features. No model calls and no persistence. */
export class RetrievalCache {
  constructor({ maxSessions = 200 } = {}) { this.maxSessions = maxSessions; this.sessions = new Map() }
  _get(session) {
    const id = session?.header?.id ?? session?.id
    if (!id) return null
    let row = this.sessions.get(id)
    if (!row) {
      row = { id, turn: 0, texts: [], paths: new Set(), errors: [], updatedAt: Date.now() }
      this.sessions.set(id, row)
      while (this.sessions.size > this.maxSessions) this.sessions.delete(this.sessions.keys().next().value)
    }
    return row
  }
  // The host claims user input before assembling the prompt, then commits it.
  // Keep the preview separate from durable turn counts and history.
  onClaim(session, message) {
    const user = userEvent({ type: 'user/message', data: message })
    if (!user) return
    const row = this._get(session)
    if (row) row.claimed = clip(user.text, 2000)
  }
  onEvent(session, event) {
    const row = this._get(session); if (!row || !event) return
    if (event.type === 'turn/end') delete row.claimed
    if (event.type === 'user/message') {
      const u = userEvent(event)
      if (u) { delete row.claimed; row.turn++; row.texts.push(clip(u.text, 2000)); if (row.texts.length > 3) row.texts.shift(); row.updatedAt = Date.now() }
    } else if (event.type === 'tool/call') {
      const args = parseArguments(event.data?.arguments)
      for (const p of extractPaths(args)) row.paths.add(p)
      if (row.paths.size > 24) row.paths = new Set([...row.paths].slice(-24))
    } else if (event.type === 'tool/result') {
      const msg = event.data?.message
      const text = contentText(msg?.content)
      if (msg?.isError || event.data?.error) row.errors.push(clip(redact(event.data?.error?.message ?? event.data?.error?.code ?? text ?? 'tool error'), 300))
      for (const p of extractPaths({}, text)) row.paths.add(p)
      if (row.errors.length > 6) row.errors.shift()
      if (row.paths.size > 24) row.paths = new Set([...row.paths].slice(-24))
      row.updatedAt = Date.now()
    }
  }
  onToolResult(exec, result) {
    const row = this._get(exec?.agent?.session); if (!row) return
    const c = cacheToolResult(exec, result)
    if (!c) return
    for (const p of extractPaths(c.args, c.content)) row.paths.add(p)
    if (c.isError) row.errors.push(clip(c.error?.message ?? c.content ?? exec.name + ' failed', 300))
    if (row.errors.length > 6) row.errors.shift()
    if (row.paths.size > 24) row.paths = new Set([...row.paths].slice(-24))
    row.updatedAt = Date.now()
  }
  turn(session) { return this._get(session)?.turn ?? 0 }
  features(session) {
    const row = this._get(session)
    if (!row) return { taskText: '', texts: [], paths: [], errors: [], cwd: session?.header?.cwd ?? '', turn: 0 }
    return { taskText: row.claimed ?? row.texts.at(-1) ?? '', texts: [...row.texts], paths: [...row.paths], errors: [...row.errors], cwd: session?.header?.cwd ?? '', turn: row.turn }
  }
}
