import os from 'node:os'
import {pathToFileURL} from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { apply, TOOL_NAMES } from '../index.js'
import { tempRoot, cleanup, session } from './helpers.js'

// Dependency-free contract harness. The separate host suite checks these contracts against actual DSH packages.
function harness() {
  const tools = new Map(), sections = new Map(), listeners = new Map(), effects = []
  const ctx = {
    logger: { warnings: [], warn(s) { this.warnings.push(s) } },
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name) },
    },
    systemPrompt: {
      section(s) {
        sections.set(s.name, s)
        // Cordis owns this registration through the calling fiber even when the plugin does not keep its disposer.
        const off = () => sections.delete(s.name); effects.push(off); return off
      },
    },
    on(event, fn) {
      const a = listeners.get(event) ?? []; a.push(fn); listeners.set(event, a)
      // Cordis registers listeners as fiber effects; mirror that ownership so disposal removes them.
      const off = () => { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1) }; effects.push(off); return off
    },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
    get() { return undefined },
  }
  const dispose = () => { for (const d of effects.splice(0).reverse()) { try { d?.() } catch {} } }
  return { ctx, tools, sections, listeners, dispose }
}
const config = (root, over = {}) => ({ memories_root: root, profile: 'contract-test', generate_memories: false, ...over })
const exec = (name, id, args = {}) => ({ name, callId: id, arguments: args, agent: { session: session('C:/synthetic/contract-path', 'contract-session') } })
test('tool flags, synchronous prompt injection and unload cleanup use the public plugin contract', async () => {
  const root = tempRoot('contract')
  try {
    const h = harness()
    apply(h.ctx, config(root))
    assert.deepEqual([...h.tools.keys()].sort(), [...TOOL_NAMES].filter(n => n !== 'memory_consolidate').sort())
    assert.ok(h.sections.has('codex-memory:reference'))
    const add = h.tools.get('memory_add')
    const added = await add.execute({ type: 'fact', content: 'Use literal project conventions', key: 'conventions' }, exec('memory_add', 'call-1'))
    const item = added.item
    assert.equal(item.updatedAt, new Date(item.updatedAt).toISOString())
    await add.execute({ type: 'fact', content: 'fresh requested state', key: 'fresh' }, exec('memory_add', 'call-fresh'))
    // Assembly reads the latest committed state synchronously; it registers no request and no model is mounted.
    const prompt = h.sections.get('codex-memory:reference')
    assert.equal(prompt.interpolate, false)
    const injected = prompt.text({ session: session('C:/synthetic/contract-path', 'contract-session') })
    assert.ok(injected.includes('Use literal project conventions'))
    assert.ok(injected.includes('fresh requested state')) // same synchronous assembly sees the latest committed append
    assert.equal(prompt.text({}), '')
    assert.equal((await h.listeners.get('tools/pre-execute')[0](exec('memory_search', 'read-1'), () => ({ kind: 'allow' }))).kind, 'allow')
    h.dispose()
    assert.equal(h.tools.size, 0); assert.equal(h.sections.size, 0)
    assert.equal(h.listeners.get('tools/pre-execute').length, 0)
    const h2 = harness(); apply(h2.ctx, config(root))
    const list = h2.tools.get('memory_list')
    const read = await list.execute({}, exec('memory_list', 'call-2'))
    assert.ok(read.items.some(i => i.id === item.id)); h2.dispose()
  } finally { cleanup(root) }
})

test('read, generation and enable switches expose only matching tools, with writes gated before approval', async () => {
  const root = tempRoot('flags')
  try {
    for (const [over, expected] of [
      [{ generate_memories: true, use_memories: true }, TOOL_NAMES],
      [{ generate_memories: true, use_memories: false }, ['memory_add']],
      [{ generate_memories: false, use_memories: true }, TOOL_NAMES.filter(n => n !== 'memory_consolidate')],
      [{ generate_memories: false, use_memories: false }, []],
      [{ enabled: false }, []],
    ]) {
      const h = harness(); apply(h.ctx, config(root, over))
      assert.deepEqual([...h.tools.keys()].sort(), [...expected].sort())
      assert.equal(h.sections.size, over.use_memories === false || over.enabled === false ? 0 : 1)
      if (over.enabled === false) { assert.equal(h.listeners.size, 0); h.dispose(); continue }
      const gate = h.listeners.get('tools/pre-execute')[0]
      const allow = { kind: 'allow' }
      if (!over.use_memories) {
        // Read tools are not registered without use_memories, so the gate only passes read names through.
        assert.deepEqual(await gate(exec('memory_search', 'r'), () => allow), allow)
        if (over.generate_memories) {
          // Generation-only mode exposes add (stage-one candidates) but no read tools or update/delete tools.
          const ask = await gate(exec('memory_add', 'a'), () => allow)
          assert.equal(ask.kind, 'ask'); assert.match(ask.reason, /memory_add/); assert.ok(ask.displayReason.en && ask.displayReason.zh)
          assert.deepEqual(await gate(exec('memory_update', 'u', { id: 'a'.repeat(12), version: 1 }), () => allow), { kind: 'deny', reason: 'memory_read_disabled' })
        } else assert.deepEqual(await gate(exec('memory_add', 'a'), () => allow), { kind: 'deny', reason: 'memory_read_disabled' })
      } else {
        assert.deepEqual(await gate(exec('memory_search', 'r'), () => allow), allow)
        const ask = await gate(exec('memory_add', 'a', { type: 'fact', content: 'proposed explicit note', key: 'k' }), () => allow)
        assert.equal(ask.kind, 'ask'); assert.match(ask.displayReason.en, /memory_add/); assert.match(ask.displayReason.zh, /memory_add/)
        assert.ok(!ask.reason.includes('proposed explicit note'))
        if (!over.generate_memories) assert.deepEqual(await gate(exec('memory_consolidate', 'c'), () => allow), { kind: 'deny', reason: 'memory_automatic_disabled' })
      }
      assert.deepEqual(await h.listeners.get('tools/pre-execute')[0](exec('ordinary_plugin_tool', 'x'), () => allow), allow)
      h.dispose()
    }
    const off = harness(); apply(off.ctx, config(root, { enabled: false })); assert.equal(off.tools.size, 0); assert.equal(off.listeners.size, 0); off.dispose()
    const h = harness(); apply(h.ctx, config(root, { generate_memories: true }))
    assert.equal((await h.listeners.get('tools/pre-execute')[0](exec('memory_add', 'a', {}), () => ({ kind: 'allow' }))).kind, 'ask')
    h.dispose()
  } finally { cleanup(root) }
})

test('caller identity and unreadable authority fail closed at the tool boundary', async () => {
  const root = tempRoot('closed'), h = harness(); apply(h.ctx, config(root))
  try {
    const add = h.tools.get('memory_add'), get = h.tools.get('memory_get')
    await assert.rejects(add.execute({ type: 'fact', content: 'No caller' }, { callId: 'x', arguments: {} }), e => e.code === 'project_identity_required')
    const noWorkspace = { ...exec('memory_add', 'x'), agent: { session: session(undefined, 'contract-session') } }
    await assert.rejects(add.execute({ type: 'fact', content: 'No workspace' }, noWorkspace), e => e.code === 'project_identity_required')
    const stateDir = path.join(root, 'profiles', 'contract-test'); fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(path.join(stateDir, 'state.json'), '{corrupt')
    await assert.rejects(get.execute({ id: 'a'.repeat(12) }, exec('memory_get', 'x')), e => e.code === 'state_corrupt')
    const prompt = h.sections.get('codex-memory:reference').text({ session: session('C:/synthetic/contract-path', 'contract-session') })
    assert.equal(prompt, ''); assert.ok(h.ctx.logger.warnings.some(x => x.includes('state_corrupt')))
  } finally { h.dispose(); cleanup(root) }
})

test('memory schemas render in DSH and bounds are checked before execution', async t => {
  const root = tempRoot('schema')
  const h = harness()
  t.after(()=>{ h.dispose(); cleanup(root) })
  apply(h.ctx, config(root))
  const bad = [
    ['memory_search',{query:'a',limit:21}], ['memory_get',{id:'../bad'}],
    ['memory_list',{offset:-1}], ['memory_delete',{id:'000000000000',version:0}],
    ['memory_add',{type:'fact',content:'abc',tags:['😀'.repeat(49)]}],
    ['memory_update',{id:'000000000000',version:1,tags:Array(17).fill('tag')}],
  ]
  for (const [name,args] of bad) await assert.rejects(h.tools.get(name).execute(args,exec(name,'bad')), {code:'invalid_argument'})
  const ok=await h.tools.get('memory_search').execute({query:'ok'+'😀'.repeat(254),limit:20},exec('memory_search','ok'))
  assert.equal(ok.total,0)
  const file=path.join(process.env.CODEX_MEMORY_HOST_RUNTIME || path.join(os.tmpdir(),'dsh-codex-memory-host'),'node_modules/@deepseek-ai/dsh-tool-registry-ptc/lib/index.js')
  if (fs.existsSync(file)) {
    const {jsonSchemaToTs}=await import(pathToFileURL(file).href)
    for (const tool of h.tools.values()) assert.notEqual(jsonSchemaToTs(tool.parameters),'unknown',tool.name)
  }
})
