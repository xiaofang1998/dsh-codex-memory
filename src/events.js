import { clip, codePoints } from './config.js'
import { redact } from './sanitize.js'

const TEST_COMMAND = /(?:^|[\s&|;])(?:node\s+--test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|pytest|python\s+-m\s+pytest|vitest|jest|go\s+test|cargo\s+test|dotnet\s+test)\b/i
const FILE_TOOL = /(?:apply_patch|write|edit|create|replace|patch|fs[_-]?write|save)/i
const READ_TOOL = /(?:read|get|list|glob|grep|search|find|view)/i
const SHELL_TOOL = /(?:pwsh|powershell|bash|shell|exec|terminal|command)/i
const CORRECTION = /(?:actually|instead|correction|wrong|mistake|don'?t|do not|no[,，]|not\s+that|change\s+to|改为|改成|更正|纠正|不是|不对|不要|别用|应该是|应当用)/i

export function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

export function safeJson(value, max = 2000) {
  if (value === undefined) return ''
  if (typeof value === 'string') return clip(redact(value), max)
  try { return clip(redact(JSON.stringify(value)), max) } catch { return '' }
}

export function sanitizeValue(value, max = 4000) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return clip(redact(value), max)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  try {
    const text = JSON.stringify(value)
    if (codePoints(text) <= max) return JSON.parse(text)
    return { truncated: true, preview: clip(redact(text), Math.max(256, max - 64)) }
  } catch { return null }
}

export function parseArguments(value) {
  if (value && typeof value === 'object') return value
  if (typeof value !== 'string' || !value.trim()) return {}
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' ? parsed : {} } catch { return { raw: clip(redact(value), 600) } }
}

function uniquePaths(values) {
  const out = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const clean = redact(value).replace(/^["']|["']$/g, '').trim()
    if (!clean || clean.length > 512 || out.includes(clean)) continue
    out.push(clean)
    if (out.length >= 10) break
  }
  return out
}

export function extractPaths(args, text = '') {
  const found = []
  if (args && typeof args === 'object') {
    for (const key of ['path', 'file_path', 'file', 'target', 'filename', 'cwd', 'workdir']) if (typeof args[key] === 'string') found.push(args[key])
    for (const key of ['paths', 'files']) if (Array.isArray(args[key])) for (const value of args[key]) if (typeof value === 'string') found.push(value)
    if (typeof args.patch === 'string') {
      for (const m of args.patch.matchAll(/^\*\*\*\s+(?:Add|Update|Delete|Move to) File:\s*(.+)$/gm)) found.push(m[1].trim())
    }
    if (typeof args.raw === 'string') {
      for (const m of args.raw.matchAll(/^\*\*\*\s+(?:Add|Update|Delete|Move to) File:\s*(.+)$/gm)) found.push(m[1].trim())
    }
    if (typeof args.command === 'string') {
      for (const m of args.command.matchAll(/(?:[A-Za-z]:[\\/][^\s"'<>|;]+|(?:\.{0,2}[\\/])?[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,8})/g)) found.push(m[0])
    }
  }
  for (const m of String(text ?? '').matchAll(/(?:[A-Za-z]:[\\/][^\s"'<>|;]+|(?:\.{0,2}[\\/])?[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,8})/g)) found.push(m[0])
  return uniquePaths(found)
}

function parseExitCode(value, text, isError) {
  for (const candidate of [value?.exitCode, value?.exit_code, value?.code]) {
    if (Number.isInteger(candidate)) return candidate
  }
  const m = String(text ?? '').match(/(?:exit\s*code|exitCode|退出码|exited with code)\s*[:=]?\s*(-?\d+)/i)
  if (m) return Number(m[1])
  return isError ? 1 : 0
}

function testSummary(text) {
  const s = String(text ?? '')
  const pass = s.match(/(\d+)\s+(?:passed|passing|pass|通过)/i)
  const fail = s.match(/(\d+)\s+(?:failed|failing|fail|失败)/i)
  if (!pass && !fail) return ''
  return [pass ? pass[1] + ' passed' : '', fail ? fail[1] + ' failed' : ''].filter(Boolean).join(', ')
}

function importantLines(text, maxLines = 3, maxChars = 320) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map(l => l.trim()).filter(Boolean)
  if (!lines.length) return ''
  const signal = lines.filter(l => /(?:error|fail|exception|missing|not found|cannot|unable|refused|timeout|passed|通过|失败|错误|缺少|找不到)/i.test(l))
  const picked = signal.length ? signal.slice(0, maxLines) : lines.slice(0, maxLines)
  return clip(picked.join(' | '), maxChars)
}

function taskGateSummary(value, text) {
  if (value && typeof value === 'object') {
    const parts = []
    if (value.task_id) parts.push('task=' + value.task_id)
    if (value.goal) parts.push('goal=' + clip(String(value.goal), 160))
    if (value.phase) parts.push('phase=' + value.phase)
    if (value.status) parts.push('status=' + value.status)
    if (value.verification_passed !== undefined) parts.push('verified=' + value.verification_passed)
    if (value.completion?.verification) parts.push('completion=' + value.completion.verification)
    if (Array.isArray(value.blockers) && value.blockers.length) parts.push('blockers=' + value.blockers.map(b => clip(String(b.reason ?? b), 80)).join('; '))
    if (value.last_verify) {
      const checks = Array.isArray(value.last_verify.checks) ? value.last_verify.checks : []
      if (checks.length) parts.push('checks=' + checks.map(c => c.id + ':' + (c.passed ? 'pass' : 'fail')).join(','))
    }
    if (Array.isArray(value.failed) && value.failed.length) parts.push('failed=' + value.failed.map(f => f.id).join(','))
    if (parts.length) return parts.join('; ')
  }
  return importantLines(text, 3, 320)
}

function stripLargeNoise(text, limit) {
  let s = redact(String(text ?? '')).replace(/\r\n?/g, '\n')
  if (!s) return ''
  const lines = s.split('\n')
  if (lines.length > 30) {
    const head = lines.slice(0, 8).join('\n')
    const tail = lines.slice(-8).join('\n')
    s = head + '\n[... ' + (lines.length - 16) + ' lines omitted ...]\n' + tail
  }
  return clip(s, limit)
}

export function summarizeToolResult({ name = 'tool', args = {}, isError = false, error = null, content = '', value = null, taskGate = null, limit = 600 }) {
  const text = contentText(content)
  const exitCode = parseExitCode(value, text, isError)
  const paths = extractPaths(args, text)
  const command = typeof args.command === 'string' ? clip(redact(args.command), 240) : ''
  const tests = testSummary(text)
  let summary = ''
  let kind = 'tool_result'
  if (/^task_/.test(name)) {
    kind = name === 'task_complete' ? 'task_outcome' : name === 'task_verify' ? 'verification' : 'tool_result'
    const gate = taskGate?.task_id || taskGate?.goal ? taskGate : (value && typeof value === 'object' ? value : null)
    summary = taskGateSummary(gate, text)
  } else if (FILE_TOOL.test(name)) {
    kind = 'file_change'
    summary = (isError ? 'failed: ' : 'changed: ') + (paths.length ? paths.join(', ') : (importantLines(text, 2, 240) || 'files updated'))
  } else if (READ_TOOL.test(name) && !SHELL_TOOL.test(name)) {
    const target = paths[0] ?? 'resource'
    summary = (isError ? 'failed: ' : 'ok: ') + target + (text ? '; ' + importantLines(text, 1, 220) : '')
  } else if (SHELL_TOOL.test(name) || command) {
    if (TEST_COMMAND.test(command) || tests) kind = 'verification'
    summary = 'command=' + (command || 'unknown') + '; exit=' + exitCode + '; ' + (isError ? 'failed' : 'ok') + (tests ? '; tests: ' + tests : '') + (text ? '; ' + importantLines(text, 3, 360) : '')
  } else {
    const err = error?.code || error?.message ? '; ' + clip(redact(String(error.code ?? error.message ?? error)), 120) : ''
    summary = (isError ? 'failed' : 'ok') + err + (text ? '; ' + importantLines(text, 2, 360) : '')
  }
  if (!summary) summary = (isError ? 'failed' : 'ok') + ': ' + name
  summary = clip(redact(summary).replace(/\s+/g, ' ').trim(), limit)
  return { kind, tool: name, status: isError ? 'failed' : 'success', exitCode, summary, paths, command, files: paths, tests: tests || undefined, taskGateId: value?.task_id ?? taskGate?.task_id ?? undefined, verificationPassed: kind === 'verification' ? (!isError && exitCode === 0) : undefined }
}

export function userEvent(event) {
  if (!event || event.type !== 'user/message') return null
  const d = event.data
  if (d?.role !== 'user' || d?.source?.kind !== 'user' || !Array.isArray(d.content) || !d.content.length) return null
  if (d.content.some(b => !b || b.type !== 'text' || typeof b.text !== 'string')) return null
  const text = redact(d.content.map(b => b.text).join('\n')).trim()
  if (!text) return null
  return { role: 'user', kind: CORRECTION.test(text) ? 'user_correction' : 'user_request', text }
}

export function assistantEvent(event) {
  if (!event || event.type !== 'assistant/message') return null
  const d = event.data, msg = d?.message
  if (d?.interrupted === true || msg?.role !== 'assistant' || msg?.source?.kind !== 'model' || !Array.isArray(msg.content) || !msg.content.length) return null
  if (msg.content.some(b => !b || !['text', 'reasoning'].includes(b.type) || (b.type === 'text' && typeof b.text !== 'string'))) return null
  const text = redact(msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n')).trim()
  if (!text) return null
  return { role: 'assistant', kind: 'assistant_final', text, turn: d.turn, step: d.step }
}

export function toolCallInfo(event) {
  if (!event || event.type !== 'tool/call') return null
  const d = event.data
  if (!d || typeof d.name !== 'string' || !d.name) return null
  const args = parseArguments(d.arguments)
  return { callId: d.callId ?? d.message?.toolCallId ?? null, tool: d.name, args, command: typeof args.command === 'string' ? clip(redact(args.command), 300) : '', paths: extractPaths(args), turn: d.turn, step: d.step, seq: event.seq }
}

export function toolResultEvent(event, { cache = null, call = null, taskGate = null, limit = 600 } = {}) {
  if (!event || event.type !== 'tool/result') return null
  const d = event.data, msg = d?.message
  const callId = msg?.toolCallId ?? msg?.source?.callId ?? d?.callId ?? cache?.callId ?? call?.callId ?? null
  const tool = cache?.name ?? call?.tool ?? d?.name ?? 'tool'
  const args = cache?.args ?? call?.args ?? {}
  const isError = msg?.isError === true || d?.isError === true || Boolean(d?.error) || cache?.isError === true
  const error = d?.error ?? cache?.error ?? null
  const value = cache?.value ?? null
  const content = msg?.content ?? cache?.content ?? ''
  const summary = summarizeToolResult({ name: tool, args, isError, error, content, value, taskGate, limit })
  return {
    role: 'tool', kind: summary.kind, tool, status: summary.status, exitCode: summary.exitCode,
    seq: event.seq,
    summary: summary.summary, text: summary.summary, paths: summary.paths, command: summary.command,
    files: summary.files, tests: summary.tests, taskGateId: summary.taskGateId,
    verificationPassed: summary.verificationPassed, callId, turn: d?.turn, step: d?.step,
    errorCode: error?.code ?? undefined,
  }
}

export function eventLine(event) {
  const label = event.kind === 'user_request' || event.kind === 'user_correction' ? 'USER'
    : event.kind === 'assistant_final' ? 'ASSISTANT'
      : event.kind === 'file_change' ? 'FILE_CHANGE'
        : event.kind === 'verification' ? 'VERIFICATION'
          : event.kind === 'task_outcome' ? 'TASK_OUTCOME'
            : 'TOOL_RESULT'
  if (label === 'USER' || label === 'ASSISTANT') return label + ' [seq ' + event.seq + ']: ' + event.text
  return label + ' [seq ' + event.seq + '] tool=' + (event.tool ?? 'unknown') + ' status=' + (event.status ?? 'unknown') + (event.exitCode !== undefined ? ' exit=' + event.exitCode : '') + ': ' + (event.summary ?? event.text ?? '')
}

export function cacheToolResult(exec, result) {
  if (!exec || typeof exec.name !== 'string' || !exec.callId) return null
  const args = parseArguments(exec.arguments)
  const isError = result?.isError === true
  const error = result?.error && typeof result.error === 'object' ? { code: result.error.code, message: clip(redact(String(result.error.message ?? result.error.reason ?? '')), 240) } : null
  return {
    callId: exec.callId, name: exec.name, args, isError, error,
    content: clip(redact(contentText(result?.content)), 2000),
    value: sanitizeValue(result?.value, 4000),
  }
}

export function isMemoryTool(name) { return typeof name === 'string' && name.startsWith('memory_') }
