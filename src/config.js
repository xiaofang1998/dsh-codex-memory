// Runtime validation is authoritative. A bounded, serializable schema is also exported for inspection.
export const DEFAULTS = Object.freeze({
  enabled: true, use_memories: true, generate_memories: true, scoped_project_memory: true,
  experience_extraction_enabled: false, tool_evidence_enabled: true, task_gate_integration_enabled: true,
  execution_grounding_integration_enabled: true,
  progressive_memory_enabled: true, relevance_ranking_enabled: false,
  backfill_history: false, min_idle_minutes: 30, min_session_messages: 4,
  consolidate_every: 3, consolidate_cooldown_hours: 6, max_summary_chars: 8000,
  max_inject_chars: 3000, core_memory_max_chars: 1200, memory_index_max_chars: 800,
  max_item_chars: 1200, max_entries: 200,
  max_raw_chars: 24000, max_rollout_summaries: 40, max_rollout_chars: 4000,
  max_evidence_chars: 6000, max_evidence_chars_by_event: 600,
  max_pending_batches: 24, max_session_chars: 120000, max_model_input_chars: 8000,
  max_model_output_chars: 12000, max_snapshot_entries: 120, max_state_chars: 2000000,
  max_retries: 1, model_timeout_ms: 45000, max_concurrent_jobs: 1,
  usage_tracking_enabled: true, max_unused_days: 90, max_rollout_age_days: 60,
  archive_unused_memories: true, skill_distillation_enabled: false,
  skill_min_successful_tasks: 3, skill_auto_publish: false, log_stats: true,
  phase1_model: '', phase2_model: '', memories_root: '', profile: '',
})
export const BOUNDS = Object.freeze({
  min_idle_minutes: [0, 10080], min_session_messages: [2, 10000], consolidate_every: [1, 1000],
  consolidate_cooldown_hours: [0, 720], max_summary_chars: [128, 100000], max_inject_chars: [256, 100000],
  max_item_chars: [16, 20000], max_entries: [1, 5000], max_raw_chars: [256, 1000000],
  core_memory_max_chars: [128, 40000], memory_index_max_chars: [128, 60000],
  max_evidence_chars: [256, 100000], max_evidence_chars_by_event: [64, 4000],
  max_rollout_summaries: [0, 1000], max_rollout_chars: [32, 20000], max_pending_batches: [1, 1000],
  max_session_chars: [256, 2000000], max_model_input_chars: [128, 100000], max_model_output_chars: [128, 100000],
  max_snapshot_entries: [1, 500], max_state_chars: [1024, 50000000], max_retries: [0, 1],
  model_timeout_ms: [100, 300000], max_concurrent_jobs: [1, 4],
  max_unused_days: [0, 3650], max_rollout_age_days: [0, 3650], skill_min_successful_tasks: [2, 20],
})
export const CONFIG_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false,
  properties: Object.fromEntries(Object.entries(DEFAULTS).map(([k, v]) => [k, typeof v === 'boolean'
    ? { type: 'boolean', default: v } : typeof v === 'number'
      ? { type: 'integer', default: v, minimum: BOUNDS[k][0], maximum: BOUNDS[k][1] }
      : { type: 'string', default: v, minLength: 0, maxLength: k === 'memories_root' ? 4096 : 256 }])),
})
export function validModelRoute(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\/[A-Za-z0-9][A-Za-z0-9_.:/-]{0,440}$/.test(value) && !value.includes('..')
}
export function normalizeConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('invalid_config')
  const out = { ...DEFAULTS }
  for (const [k, v] of Object.entries(input)) {
    if (!Object.hasOwn(DEFAULTS, k)) throw new TypeError('unknown_config_field')
    if (typeof DEFAULTS[k] === 'boolean') {
      if (typeof v !== 'boolean') throw new TypeError('invalid_config_' + k)
    } else if (typeof DEFAULTS[k] === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError('invalid_config_' + k)
    } else {
      if (typeof v !== 'string') throw new TypeError('invalid_config_' + k)
    }
    out[k] = v
  }
  for (const [k, [lo, hi]] of Object.entries(BOUNDS)) {
    if (!Number.isInteger(out[k]) || out[k] < lo || out[k] > hi) throw new TypeError('out_of_range_' + k)
  }
  for (const k of ['phase1_model', 'phase2_model']) {
    if (out[k] && !validModelRoute(out[k])) throw new TypeError('invalid_model_route_' + k)
  }
  // The route is a single path segment, not a path or a traversal expression.
  if (out.profile && !/^[a-z0-9_-]{1,64}$/.test(out.profile)) throw new TypeError('invalid_profile')
  if (out.memories_root && (out.memories_root.length > 4096 || /[\u0000-\u001f]/.test(out.memories_root))) throw new TypeError('invalid_memories_root')
  // Raw and manual note files have their own bounds independent from injected summaries.
  return out
}
export function codePoints(s) { return [...s].length }
export function estimateTokens(s) { return Math.max(0, Math.ceil(codePoints(String(s ?? '')) / 4)) }
export function clip(s, n, ellipsis = '…') {
  if (n <= 0) return ''
  const c = [...s]; return c.length <= n ? s : c.slice(0, Math.max(0, n - codePoints(ellipsis))).join('') + (n >= codePoints(ellipsis) ? ellipsis : '')
}
export function configView() { return { defaults: DEFAULTS, bounds: BOUNDS, schema: CONFIG_SCHEMA } }
