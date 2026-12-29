import crypto from 'node:crypto'
// Heuristic redaction at ingress/egress boundaries. No detector covers every secret.
const TOKEN = /(?:github_pat_[A-Za-z0-9_]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|(?<![A-Za-z0-9-])sk-[A-Za-z0-9_-]{8,}|(?<![A-Za-z0-9-])sk_(?:live|test)_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g
const PRIVATE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi
const AUTH = /\b(?:authorization\s*[:=]\s*)?(?:bearer|basic)\s+[A-Za-z0-9._~+/-]{8,}=*/gi
const ASSIGN = /(\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|refresh[_-]?token|credential|private[_-]?key)|密码|口令|令牌)\s*(?:[:=：]|是|为)\s*["']?[^\s,，;；\"'<>]{4,}["']?/gi
const URL = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi
const QUERY = /(?<=(?:[?&]|^)(?:token|api_key|apikey|key|secret|password|passwd|access_token|auth)=)[^\s&#,\"'<>]+/gim
// Also redact unmarked context-free secrets when a password-like identifier appears in plain prose.
const MARKED = /(?:密码|口令|令牌)\s*(?:[:=：]|是|为)\s*[^\s,，;；\"'<>]{4,}/g
export function redact(text) {
  let s = String(text ?? '').normalize('NFC').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
  return s.replace(PRIVATE, '[REDACTED]').replace(AUTH, '[REDACTED]').replace(ASSIGN, (_, k) => k + '=[REDACTED]')
    .replace(URL, '$1[REDACTED]@').replace(QUERY, '[REDACTED]').replace(TOKEN, '[REDACTED]').replace(MARKED, '[REDACTED]')
}
export function hasSecret(text) {
  const s = String(text ?? '')
  return [PRIVATE, AUTH, ASSIGN, URL, QUERY, TOKEN, MARKED].some(re => new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g').test(s))
}
export function referenceText(s) {
  return redact(s).replace(/<\/?memory-(?:reference|entry|boundary|summary|manual|raw)\b[^>]*>/gi, '[literal-tag]')
    .replace(/<\/?(system|developer|assistant|tool|user)\b[^>]*>/gi, '[literal-tag]').replace(/\{\{/g, '{ {').replace(/\}\}/g, '} }')
}
export function safeName(prefix, id) { return `${prefix}-${crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 24)}` }
