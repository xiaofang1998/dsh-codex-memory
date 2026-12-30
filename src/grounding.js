// Optional, dependency-free integration with dsh-task-gate's execution-grounding service.
// Everything here is pure so memory extraction can be tested without a host.

const CONCRETE_FAULT = /(?:工具|tool|环境|environment|通道|channel|权限|permission|分发|dispatch|超时|timeout).{0,24}(?:失败|failed|报错|error|不可用|unavailable|不存在|not\s+found|拒绝|denied|超时|timeout)|(?:失败|failed|报错|error|不可用|unavailable).{0,24}(?:工具|tool|环境|environment|通道|channel)/i

function clip(value, max) {
  const text = String(value ?? '')
  if (max <= 0) return ''
  const chars = [...text]
  return chars.length <= max ? text : chars.slice(0, Math.max(0, max - 1)).join('') + '…'
}

/**
 * Build a bounded Phase-1 input block from runtime-confirmed facts whose source
 * event is part of the current extraction batch. No command text, output body,
 * tool arguments, or model reasoning is included.
 */
export function executionFactsInput(facts, allowedSeqs, maxChars = 1200) {
  if (!Array.isArray(facts) || !(allowedSeqs instanceof Set) || maxChars <= 0) return ''
  const lines = []
  for (const fact of facts) {
    if (!fact || !Number.isInteger(fact.seq) || !allowedSeqs.has(fact.seq)) continue
    const tool = typeof fact.tool === 'string' && fact.tool ? fact.tool : 'runtime'
    const env = typeof fact.env === 'string' && fact.env && fact.env !== tool ? ` env=${fact.env}` : ''
    const status = typeof fact.status === 'string' ? ` status=${fact.status}` : ''
    const exit = Number.isInteger(fact.exitCode) ? ` exit=${fact.exitCode}` : ''
    const error = typeof fact.errorCode === 'string' && fact.errorCode ? ` error=${fact.errorCode}` : ''
    if (fact.invalidatedByWrite) continue
    const resolved = Number.isInteger(fact.resolvedAt) ? ' resolved=true' : ''
    const line = `RUNTIME_CONFIRMED [seq ${fact.seq}] kind=${fact.kind} tool=${tool}${env}${status}${exit}${error}${resolved}`
    const next = [...lines, line].join('\n')
    if ([...next].length > maxChars) break
    lines.push(line)
  }
  if (lines.length === 0) return ''
  return 'RUNTIME_CONFIRMED_FACTS (runtime-confirmed; prefer these over assistant claims):\n' + lines.join('\n')
}

// Join by serialized result seq, including PTC child results. Keep the original
// evidence intact and never copy child arguments or output into the prompt.
export function mergeExecutionFacts(events, facts) {
  const merged = new Map(events)
  const latestTest = facts.findLast(f => f?.kind === 'verification' && events.has(f.seq))
  for (const fact of facts) {
    const event = merged.get(fact?.seq)
    if (!event || event.role !== 'tool' || event.tool !== fact.tool) continue
    const verification = fact.kind === 'verification'
    const status = fact.status === 'success' ? 'success' : fact.status === 'unknown' ? 'unknown' : 'failed'
    const superseded = fact.invalidatedByWrite || (verification && latestTest?.seq !== fact.seq && latestTest?.status !== 'success')
    const summary = superseded ? 'verification superseded'
      : verification || event.ptc ? fact.kind + ' ' + status : event.summary
    merged.set(fact.seq, {
      ...event, status, summary, text: summary, errorCode: fact.errorCode ?? event.errorCode,
      exitCode: verification ? fact.exitCode ?? undefined : event.exitCode,
      ...(verification ? { kind: 'verification', verificationPassed: status === 'success' && !superseded } : {}),
    })
  }
  return merged
}

// A successful result does not substantiate a concurrent failure narrative.
// A user's own report can support a fault, but a question or a quoted log cannot.
const GLOBAL_OUTAGE = /(?:所有|全部|任何).{0,8}工具|(?:工具|动作)(?:调用|执行)?通道|all tools|tool channel/i
const CHANNEL_FAILURE = /channel|dispatch|registry.unavailable|通道|分发器/i
const FAULT = /失败|不可用|未注册|不存在|报错|拒绝|超时|failed|denied|unavailable|not found|timeout/i
const TOOL = /\b(?:read|edit|write|apply_patch|pwsh|bash|run_code|cua_run_code|tool_budget|[a-z]+_[a-z_]+)\b/gi

function supported(text, refs, evidence, userSeqs, confirmedToolSeqs) {
  const outage = GLOBAL_OUTAGE.test(text)
  const names = new Set(text.toLowerCase().match(TOOL) ?? [])
  return refs.some(seq => {
    const event = evidence?.get(seq)
    if (!event) return false
    if (event.role === 'user' && userSeqs?.has(seq)) {
      const source = String(event.text ?? '')
      if (!FAULT.test(source) || /[?？]|如果|假设|是否|引用|原文|助手声称|日志(?:中|里|显示)|并非|没有失败|并未|并不|\bif\b/i.test(source)) return false
      if (outage && !GLOBAL_OUTAGE.test(source)) return false
      return names.size ? [...names].some(n => (source.toLowerCase().match(TOOL) ?? []).includes(n)) : CONCRETE_FAULT.test(source)
    }
    if (event.role !== 'tool' || !confirmedToolSeqs?.has(seq) || event.status !== 'failed') return false
    if (names.size && !names.has(String(event.tool ?? '').toLowerCase())) return false
    if (outage) return CHANNEL_FAILURE.test(event.errorCode ?? '') && !/ABORT|CANCEL|DENIED|TIMEOUT/i.test(event.errorCode)
    return true
  })
}

export function isUnverifiedFaultClaim(content, seqs, evidence, userSeqs, confirmedToolSeqs) {
  const text = String(content ?? '')
  if (!CONCRETE_FAULT.test(text) && !(FAULT.test(text) && (GLOBAL_OUTAGE.test(text) || text.match(TOOL)))) return false
  return !supported(text, Array.isArray(seqs) ? seqs : [], evidence, userSeqs, confirmedToolSeqs)
}

export function sanitizeRolloutFailures(failures, evidenceRefs, evidence, confirmedToolSeqs, userSeqs) {
  if (!Array.isArray(failures)) return failures
  return failures.filter(entry => !isUnverifiedFaultClaim(
    [entry?.symptom, entry?.cause].join(' '), evidenceRefs, evidence, userSeqs, confirmedToolSeqs))
}
