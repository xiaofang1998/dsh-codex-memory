import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
export function sha(value, n = 64) { return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, n) }
export function homeRoot(env = process.env) { return env.DSH_HOME ? path.resolve(env.DSH_HOME) : path.join(os.homedir(), '.dsh') }
export function memoryRoot(config, env = process.env) {
  return config.memories_root ? path.resolve(config.memories_root.replace(/^~(?=$|[\\/])/, os.homedir())) : path.join(homeRoot(env), 'memories')
}
export function normPath(p) {
  let s = path.resolve(p).replace(/[\\/]+$/, '') || path.parse(path.resolve(p)).root
  if (process.platform === 'win32') {
    try { s = fs.realpathSync.native(s) } catch { s = s.normalize('NFC').toLowerCase() }
    s = s.replace(/\//g, '\\').replace(/^[a-z]:/, m => m.toUpperCase())
  } else {
    try { s = fs.realpathSync(s) } catch {}
  }
  return s
}
export function workspaceDirs(header) {
  // SessionHeader is trusted creation metadata, never a tool argument or a process-wide cwd.
  return [header?.cwd].filter(v => typeof v === 'string' && v.length > 0 && v.length <= 4096 && !v.includes('\0'))
}
export function projectId(header) {
  const dirs = workspaceDirs(header)
  if (dirs.length === 0) return undefined
  // Normalizing the working directory is stable across file and process identity.
  // A configured workspace may move; git discovery is intentionally not executed.
  const norm = normPath(dirs[0])
  return { id: sha(norm, 24), root: norm }
}
export function stableId(scope, key, content) { return sha(JSON.stringify([scope, key ?? '', content]), 12) }
export function route(config, profile, env = process.env) {
  const p = config.profile || profile || env.DSH_PROFILE || 'default'
  if (!/^[a-z0-9_-]{1,64}$/.test(p)) throw new Error('invalid_profile')
  return path.join(memoryRoot(config, env), 'profiles', p)
}
export function safeProfile(p) { return typeof p === 'string' && /^[a-z0-9_-]{1,64}$/.test(p) ? p : 'default' }
