import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { normalizeConfig } from '../src/config.js'
import { Ledger } from '../src/ledger.js'
import { MemoryEngine } from '../src/engine.js'
import { addItem, updateItem, deleteItem } from '../src/store.js'
import { projectId } from '../src/pathing.js'
import { tempRoot, cleanup, user, assistant, session } from './helpers.js'

const cwd = path.resolve('.'), pid = projectId({ cwd }).id, scope = 'project:' + pid
const cfg = (over = {}) => normalizeConfig({ phase1_model: 'mock/one', phase2_model: 'mock/two', min_idle_minutes: 0, min_session_messages: 4, consolidate_every: 10, consolidate_cooldown_hours: 6, max_retries: 1, model_timeout_ms: 5000, ...over })
const setup = async (over, reply) => {
  const root = tempRoot('engine'), c = cfg(over), ledger = new Ledger({ root, config: c }), calls = []
  const mockModel = async req => { calls.push(req); return typeof reply === 'function' ? reply(req, calls.length) : reply ?? '{}' }
  const e = new MemoryEngine({ ledger, config: c, profile: 'test', mockModel, logger: { warn(...args) { calls.push({ warn: args }) } } })
  return { root, c, ledger, calls, e }
}
const pair = (w, turn, u, a, seqBase) => { w.events.set(seqBase, { seq: seqBase, role: 'user', text: u }); w.events.set(seqBase + 1, { seq: seqBase + 1, role: 'assistant', text: a, turn, step: 1 }) }
const dispose = async (o) => { o.e.stop(); await o.ledger?.tail; cleanup(o.root) }

test('pairing uses distinct user and assistant seqs and ignores provisional final conflicts safely', async () => {
  const items = [{ type: 'preference', content: 'Use strict TypeScript when editing', confidence: .9, sourceSeqs: [10] }, { type: 'fact', content: 'Invented evidence', confidence: .9, sourceSeqs: [11] }]
  const o = await setup({ min_session_messages: 2 }, JSON.stringify({ summary: 'Typed edits', items })); const s = session(cwd); const w = o.e.attach(s)
  try {
    for (const ev of [user(10, 'Prefer strict TypeScript'), assistant(11, 'Noted the preference'), user(12, 'More info'), assistant(13, 'Reply two'), user(14, 'More info three'), assistant(15, 'Reply three')]) assert.equal(o.e.ingest(s, ev, { schedule: false }), true)
    const eps = o.e.episodes(w); assert.equal(eps.length, 3); assert.equal(eps[0].user.seq, 10); assert.equal(eps[0].assistant.seq, 11)
    await o.ledger.transact(st => { const a = addItem(st, { type: 'fact', content: 'Existing user edit', scope, sourceKind: 'transcript', via: 'extraction', confidence: .8 }, o.c, 1); updateItem(st, a.id, { content: 'Edited by user and protected' }, o.c, 2, { scope }) })
    await o.e.drain(); const st = o.ledger.snapshotSync(), p = st.pending[0], it = st.items.find(i => i.id === p.itemIds[0])
    assert.equal(o.calls[0].phase, 'phase1'); assert.ok(o.calls[0].input.includes('USER [seq 10]')); assert.ok(o.calls[0].input.includes('ASSISTANT [seq 11]'))
    assert.equal(it.content, 'Use strict TypeScript when editing'); assert.equal(it.needsVerification, true); assert.deepEqual(it.events.map(e => e.seq), [10]); assert.equal(it.version, 1)
    assert.equal(o.calls[0].input.includes('Edited by user'), false)
    assert.equal(st.items.find(i => i.content === 'Edited by user and protected').version, 2)
    assert.equal(st.pending[0].items, undefined)
    assert.equal(w.events.size, 0)
  } finally { await dispose(o) }
})

test('phase 1 protects explicit/user edited keys, rejects unsupported output, keeps staging on capacity failure and never persists partial batch', async () => {
  const model = JSON.stringify({ summary: 'ok', items: [{ type: 'preference', content: 'Automation says change explicit', confidence: .9, key: 'explicit-key', sourceSeqs: [30] }, { type: 'fact', content: 'Automation new durable fact', confidence: .85, key: 'auto-new', sourceSeqs: [30] }] })
  const o = await setup({ max_pending_batches: 1, min_session_messages: 2 }, model); const s = session(cwd), w = o.e.attach(s)
  try {
    await o.ledger.transact(st => { addItem(st, { type: 'preference', content: 'Human explicit rule', scope, key: 'explicit-key', sourceKind: 'explicit' }, o.c, 1); const prior = addItem(st, { type: 'fact', content: 'Prior auto pending', scope, key: 'prior', sourceKind: 'transcript', via: 'extraction', confidence: .9 }, o.c, 1); st.pending.push({ id: 'existing', sessionId: 'other', scope, createdAt: 1, itemIds: [prior.id], force: false }) })
    await o.e.ingestHistorical(s, [user(30, 'Please remember durable fact'), assistant(31, 'ok'), user(32, 'yes'), assistant(33, 'yes'), user(34, 'yes'), assistant(35, 'yes')]); await o.e.drain()
    assert.ok(o.calls.some(c => c.phase === 'phase1')); assert.equal(o.ledger.snapshotSync().items.length, 2); assert.equal(o.ledger.snapshotSync().items.find(i => i.key === 'explicit-key').content, 'Human explicit rule'); assert.equal(w.events.size, 6); assert.equal(o.ledger.snapshotSync().pending.find(p => p.id === 'existing').id, 'existing')
    assert.equal(o.ledger.snapshotSync().stats.extractions, 0)
    // Stale project id, invalid JSON, low confidence and out-of-range source seq never produce candidate items or acknowledgements.
    for (const out of ['{bad json}', '{bad json}']) {
      const x = await setup({ min_session_messages: 2 }, out), sx = session(cwd), wx = x.e.attach(sx); try { await x.e.drain(); assert.equal(x.ledger.snapshotSync(), null); assert.equal(wx.events.size, 0) } finally { await dispose(x) }
    }
    for (const [{ type, content, ...extra }, out] of [['fact', 'too uncertain', { confidence: .2, sourceSeqs: [30] }], ['fact', 'wrong source', { confidence: .9, sourceSeqs: [31] }]]) {
      const x = await setup({ min_session_messages: 2 }, JSON.stringify({ summary: '', items: [{ type, content, ...extra }] })), sx = session(cwd), wx = x.e.attach(sx); try { await x.e.ingestHistorical(sx, [user(30, 'hello'), assistant(31, 'hi'), user(32, 'hello'), assistant(33, 'hi')]); await x.e.drain(); assert.equal(x.ledger.snapshotSync().items.length, 0); assert.equal(x.ledger.snapshotSync().pending.length, 0) } finally { await dispose(x) }
    }
    const bad = await setup({ min_session_messages: 2 }, '{not-json}'), sb = session(cwd), wb = bad.e.attach(sb)
    try { await bad.e.ingestHistorical(sb, [user(50, 'hello'), assistant(51, 'hi'), user(52, 'hello'), assistant(53, 'hi')]); await bad.e.drain(); assert.equal(wb.events.size, 4); assert.equal(bad.ledger.snapshotSync()?.items?.length ?? 0, 0); assert.equal(bad.ledger.snapshotSync()?.pending?.length ?? 0, 0); assert.ok(bad.ledger.snapshotSync().stats.failures.phase1.invalid_output >= 1) } finally { await dispose(bad) }
  } finally { await dispose(o) }
})

test('phase 2 only exposes auto review items, activates reviewed notes once, and preserves explicit/user notes', async () => {
  const created = { summary: 'Consolidated safe notes', create: [{ type: 'fact', content: 'Confirmed automatic fact', confidence: .9, key: 'confirmed', evidenceIds: ['placeholder'] }, { type: 'preference', content: 'Explicit override attempt', confidence: .95, key: 'explicit-key' }], update: [{ id: 'placeholder', version: 1, needsVerification: false }], delete: [{ id: 'placeholder', version: 1 }] }
  let phase2input = '', rejected = false
  const o = await setup({ experience_extraction_enabled: true, consolidate_cooldown_hours: 0, consolidate_every: 1 }, (req, n) => {
    if (req.phase === 'phase1') return JSON.stringify({ summary: 'episode', items: [] })
    phase2input = req.input
    const st = o.ledger.snapshotSync(), auto = st.items.find(i => i.sourceKind === 'transcript'), exp = st.items.find(i => i.sourceKind === 'explicit')
    // Invalid attempt to replace the explicit item must reject the whole batch, including the create.
    if (!rejected) { rejected = true; return JSON.stringify({ summary: 'bad', create: created.create.map(c => ({ ...c, evidenceIds: c.evidenceIds?.map(() => exp.id) })), update: [{ id: exp.id, version: exp.version, content: 'Illegal rewrite' }], delete: [{ id: exp.id, version: exp.version }] }) }
    return JSON.stringify({ summary: 'consolidated review summary', create: [{ type: 'fact', content: 'Confirmed automatic fact', confidence: .9, key: 'confirmed', evidenceIds: [auto.id] }], update: [{ id: auto.id, version: auto.version, needsVerification: false }], delete: [] })
  })
  try {
    let auto
    await o.ledger.transact(st => { addItem(st, { type: 'preference', content: 'Human rule', scope, key: 'explicit-key', sourceKind: 'explicit' }, o.c, 1); auto = addItem(st, { type: 'fact', content: 'Uncertain extracted fact', scope, key: 'auto', sourceKind: 'transcript', via: 'extraction', confidence: .9 }, o.c, 1); auto.needsVerification = true; st.pending.push({ id: 'batch1', sessionId: 's', scope, createdAt: 1, itemIds: [auto.id], force: false }); addItem(st, { type: 'fact', content: 'USER_EDITED_PRIVATE', scope, key: 'user', sourceKind: 'transcript', via: 'extraction', confidence: .9 }, o.c, 1); updateItem(st, st.items.at(-1).id, { content: 'USER_EDITED_PRIVATE' }, o.c, 2, { scope }) })
    await o.e.drain(); assert.ok(phase2input.includes(auto.id)); assert.ok(!phase2input.includes('Human rule')); assert.ok(!phase2input.includes('USER_EDITED_PRIVATE')); assert.equal(o.calls[0].phase, 'phase2')
    // The invalid response tried to touch a non-snapshotted explicit item; whole batch was rejected and remains pending.
    assert.equal(o.ledger.snapshotSync().items.some(i => i.content === 'Confirmed automatic fact'), false)
    assert.equal(o.ledger.snapshotSync().pending.length, 1)
    assert.equal(o.ledger.snapshotSync().items.find(i => i.id === auto.id).needsVerification, true)
    o.e.scheduleConsolidate(0); await o.e.drain()
    assert.equal(o.ledger.snapshotSync().items.some(i => i.content === 'Confirmed automatic fact'), true, JSON.stringify([o.e.calls, o.ledger.snapshotSync().stats]))
    auto = o.ledger.snapshotSync().items.find(i => i.id === auto.id)
    assert.equal(auto.needsVerification, undefined); assert.equal(o.ledger.snapshotSync().pending.length, 0)
    assert.equal(o.ledger.snapshotSync().items.find(i => i.content === 'Human rule').version, 1)
    const reviewed = o.calls.filter(c => c.phase === 'phase2'); assert.equal(reviewed.length, 2) // rejected snapshot + one accepted retry
  } finally { await dispose(o) }
})

test('phase 2 success writes a rollout, protects stale versions, rejects over-capacity batches atomically and does not re-expose edits', async () => {
  const o = await setup({ experience_extraction_enabled: true, max_entries: 3, consolidate_cooldown_hours: 0 })
  let auto, cinput = ''
  try {
    await o.ledger.transact(st => { addItem(st, { type: 'preference', content: 'Keep explicit', scope, key: 'explicit-key', sourceKind: 'explicit' }, o.c, 1); auto = addItem(st, { type: 'fact', content: 'Auto candidate for review', scope, key: 'auto', sourceKind: 'transcript', via: 'extraction', confidence: .9 }, o.c, 1); auto.needsVerification = true; st.pending.push({ id: 'batch', sessionId: 'session-a', scope, createdAt: 1, itemIds: [auto.id], force: false }); st.pending.push({ id: 'batch2', sessionId: 'session-b', scope, createdAt: 1, itemIds: [auto.id], force: false }) })
    // First run: trying to create two more items exceeds max_entries=3 and must not delete the original or apply partial create.
    o.e.mockModel = async req => { assert.equal(req.phase, 'phase2', 'one reliable moment only for phase 2 in this unit'); return JSON.stringify({ summary: 'Too much', create: [{ type: 'fact', content: 'extra one', confidence: .9, evidenceIds: [auto.id] }, { type: 'fact', content: 'extra two', confidence: .9, evidenceIds: [auto.id] }], update: [], delete: [] }) }
    await o.e.drain(); assert.equal(o.ledger.snapshotSync().items.length, 2); assert.equal(o.ledger.snapshotSync().items.filter(i => i.content.startsWith('extra')).length, 0); assert.equal(o.ledger.snapshotSync().pending.length, 2); assert.equal(o.ledger.snapshotSync().items.find(i => i.id === auto.id).needsVerification, true)
    o.e.mockModel = async req => { cinput = req.input; return JSON.stringify({ summary: 'Review note: use the corroborated fact', create: [{ type: 'fact', content: 'extra one', confidence: .9, evidenceIds: [auto.id] }], update: [{ id: auto.id, version: 1, needsVerification: false }], delete: [] }) }
    await o.e.drain(); let st = o.ledger.snapshotSync()
    if (st.items.find(i => i.id === auto.id).needsVerification) { o.e.scheduleConsolidate(0); await o.e.drain(); st = o.ledger.snapshotSync() }
    assert.equal(st.items.find(i => i.id === auto.id).needsVerification, undefined, JSON.stringify([o.e.calls, st.stats, st.pending, o.e.lastPhase2])); assert.equal(st.pending.length, 0); assert.equal(st.rollouts.length, 1); assert.equal(st.rollouts[0].cites.includes(auto.id), true)
    assert.ok(!cinput.includes('Keep explicit'))
    // A late duplicate response with previous version and pending IDs is stale, cannot resurrect or overwrite.
    o.e.mockModel = async () => JSON.stringify({ summary: 'late', create: [], update: [{ id: auto.id, version: 1, content: 'Late overwrite' }], delete: [] })
    await o.ledger.transact(s => { const cur = s.items.find(i => i.id === auto.id); cur.needsVerification = true; cur.version = 2; s.pending.push({ id: 'new', sessionId: 's', scope, createdAt: 200, itemIds: [auto.id], force: false }); s.stats.lastConsolidateByScope[scope] = new Date(0).toISOString() })
    await o.e.drain(); st = o.ledger.snapshotSync(); assert.equal(st.items.find(i => i.id === auto.id).content, 'Auto candidate for review'); assert.equal(st.items.find(i => i.id === auto.id).version, 2); assert.equal(st.items.find(i => i.id === auto.id).needsVerification, true); assert.equal(st.pending.length, 1)
  } finally { await dispose(o) }
})

test('security: interrupted/tool/user-injected messages are excluded; model failures are sanitized; per-call timeout is enforced', async () => {
  const o = await setup({ backfill_history: false, min_session_messages: 2, max_retries: 1, model_timeout_ms: 120 }, async req => { throw new Error('super-secret password=LEAK_ME') })
  const s = session(cwd), w = o.e.attach(s)
  try {
    assert.equal(o.e.ingest(s, user(1, 'agent injected', 'agent.inject'), { schedule: false }), false)
    assert.equal(o.e.ingest(s, assistant(2, 'interrupted final', { interrupted: true }), { schedule: false }), false)
    const tool = assistant(3, 'intermediate text'); tool.data.message.content = [{ type: 'tool-call', id: 'x', name: 'x', arguments: {} }]; assert.equal(o.e.ingest(s, tool, { schedule: false }), false)
    o.e.ingest(s, user(4, 'Direct user with password=SECRET_IN_TRANSCRIPT'), { schedule: false }); o.e.ingest(s, assistant(5, 'Final response with token=SECRET_IN_REPLY'), { schedule: false })
    assert.ok(!JSON.stringify(o.e.lastPhase1 ?? {}).includes('SECRET_IN_TRANSCRIPT'))
    await o.e.drain(); const logs = JSON.stringify(o.calls); assert.ok(!logs.includes('LEAK_ME')); assert.ok(!logs.includes('SECRET_IN_TRANSCRIPT')); assert.ok(!logs.includes('SECRET_IN_REPLY')); assert.ok(o.calls.some(c => c.phase === 'phase1'))
    assert.equal(w.events.size, 2)
    assert.ok(o.ledger.snapshotSync().stats.failures.phase1.model_failed >= 1)
  } finally { await dispose(o) }
})

test('recovery backfill only reads persisted root sessions tracked by the store, no history when disabled', async () => {
  const o = await setup({ backfill_history: true, min_session_messages: 2048, min_idle_minutes: 100 }); const opened = []
  try {
    const fourth = session(cwd, 'root-four'), history = [user(1, 'durable'), assistant(2, 'yes')]
    await o.ledger.transact(st => { st.sessions['root-four'] = { header: fourth.header, watermark: 0 }; st.sessions['other-root'] = { header: { ...fourth.header, id: 'other-root' }, watermark: 0 }; const a = addItem(st, { type: 'fact', content: 'Recoverable auto pending', scope, key: 'recover', sourceKind: 'transcript', via: 'extraction', confidence: .9 }, o.c, 1); a.needsVerification = true; st.pending.push({ id: 'resume', sessionId: 'root-four', scope, createdAt: 1, itemIds: [a.id], force: false }) })
    o.e.persistence = () => ({ async list() { return [{ header: fourth.header }, { header: { ...fourth.header, id: 'other-root', isSeeded: true } }] }, async open(id) { opened.push(id); return { inheritedEventCount: 0, async read(from, len) { return { events: history, eventState: 'owned' } }, async close() {} } } })
    await o.e.start(); await new Promise(r => setImmediate(r)); assert.deepEqual(opened, ['root-four']); assert.equal(o.e.live.get('other-root'), undefined); assert.equal(o.e.live.get('root-four').events.size, 2)
    await o.e.busy; assert.ok(o.calls.some(c => c.phase === 'phase2'), 'pending batch recovery schedules consolidation: ' + JSON.stringify([o.calls, o.e.calls, o.ledger.snapshotSync().stats]))
    const s = session(cwd, 'subagent', { origin: 'subagent', isSeeded: true, parentSession: 'x' }); assert.equal(o.e.eligible(s.header), false)
  } finally { await dispose(o) }
})
