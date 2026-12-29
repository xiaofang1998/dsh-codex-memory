import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
export const tempRoot = prefix => fs.mkdtempSync(path.join(os.tmpdir(), `codex-memory-${prefix}-`))
export function cleanup(root) { if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true }) }
export const user = (seq, text, source = 'user') => ({ seq, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }], source: { kind: source } } })
export const assistant = (seq, text, { turn = 1, step = 1, interrupted = false } = {}) => ({ seq, type: 'assistant/message', data: { turn, step, ...(interrupted ? { interrupted: true } : {}), message: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' }, provider: 'mock', model: 'fake' } } })
export const session = (cwd, id = 'session-root', extra = {}) => ({ id, header: { version: 4, id, createdAt: 1, cwd, ...extra }, inheritedEventCount: 0, events: [] })
export const project = id => 'project:' + id
export const shaId = i => 'a'.repeat(12)
