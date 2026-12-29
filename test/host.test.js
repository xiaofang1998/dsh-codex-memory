// Optional integration suite against official, separately installed DSH packages.
// Nothing here connects to a real provider, reads a real profile, or launches the Desktop GUI.
// Point CODEX_MEMORY_HOST_RUNTIME at an ISOLATED temp directory with the official packages installed
// (see README); the default is the temp runtime used for local development. No project dependencies.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as plugin from '../index.js'
import { tempRoot, cleanup } from './helpers.js'

const runtime = path.resolve(process.env.CODEX_MEMORY_HOST_RUNTIME || path.join(os.tmpdir(), 'dsh-codex-memory-host'))
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const entry = pkg => path.join(runtime, 'node_modules', '@deepseek-ai', pkg, 'lib', 'index.js')
const ready = ['cordis', 'dsh-agent-loop-testkit', 'dsh-llm', 'dsh-user-approval'].every(pkg => fs.existsSync(entry(pkg)))
let libs = null
if (ready) {
  const load = pkg => import(pathToFileURL(entry(pkg)).href)
  const [{ Context }, loop, ApprovalModule, llm] = await Promise.all([
    load('cordis'), load('dsh-agent-loop-testkit'), load('dsh-user-approval'), load('dsh-llm'),
  ])
  const versions = Object.fromEntries(['cordis', 'dsh-agent-loop-testkit', 'dsh-llm', 'dsh-user-approval'].map(pkg =>
    [pkg, readJson(path.join(runtime, 'node_modules', '@deepseek-ai', pkg, 'package.json')).version]))
  libs = {
    Context, versions, LlmAdapter: llm.LlmAdapter, createUserMessage: llm.createUserMessage, createAssistantMessage: llm.createAssistantMessage,
    mountAgentLoopTestDependencies: loop.mountAgentLoopTestDependencies, createLiveSession: loop.createLiveSession,
    registerScopedAgent: loop.registerScopedAgent, Approval: ApprovalModule.default,
  }
}
const skip = ready ? {} : { skip: `Official DSH packages not found at ${runtime}. Set CODEX_MEMORY_HOST_RUNTIME; see README.` }
const hostTest = (name, fn) => test(name, { ...skip, timeout: 45000 }, fn)
let nextCall = 0
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(check, message = 'condition', timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  for (;;) {
    try { const value = await check(); if (value) return value } catch (error) { lastError = error }
    if (Date.now() >= deadline) throw lastError ?? new Error(`Timed out waiting for ${message}`)
    await sleep(20)
  }
}

// ctx.tools.execute is the official ToolRuntime pipeline (including pre-execute policy, approval and output validation).
// Let internal batch failures surface instead of mistaking them for normal model-visible isError results.
async function call(ctx, name, args, agent) {
  const callId = `host-call-${++nextCall}`
  let batch
  try {
    batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal, ...(agent ? { agent } : {}),
    })
  } catch (error) { throw new Error(`Tool batch failed for ${name}: ${error.cause?.stack ?? error.stack}`, { cause: error }) }
  assert.equal(batch.results.length, 1)
  return batch.results[0].result
}
async function mountPlugin(ctx, root, overrides = {}) {
  const fiber = ctx.plugin(plugin, { memories_root: root, profile: 'test', generate_memories: false, ...overrides })
  await fiber
  // Wait on actual host registration (the caller's awaited load is not by itself a readiness guarantee for every service).
  await waitFor(() => plugin.TOOL_NAMES.some(name => ctx.tools.getAll().some(definition => definition.name === name)), 'official tool registration')
  return fiber
}
async function liveAgent(ctx, id, cwd) {
  const session = await libs.createLiveSession(ctx, { id, meta: { cwd } })
  const agent = await libs.registerScopedAgent(ctx, session, {})
  session.append('turn/start', { turn: 1 })
  return { session, agent }
}
async function reference(ctx, session, agent) {
  const assembled = await ctx.systemPrompt.assemble({ session, agent })
  return assembled.sections.find(section => section.name === 'codex-memory:reference')
}

for (const [name, fn] of Object.entries({
  'official runtime: CRUD output schemas, pre-write approval outcomes and stale-version safety': async () => {
    assert.equal(libs.versions.cordis, '4.3.0')
    const root = tempRoot('host-crud'), cwd = tempRoot('host-crud-ws'), ctx = new libs.Context()
    try {
      await libs.mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(libs.Approval, { policy: 'ask' })
      await mountPlugin(ctx, root)
      assert.deepEqual(ctx.tools.getAll().map(t => t.name).sort(), ['memory_add', 'memory_delete', 'memory_get', 'memory_list', 'memory_search', 'memory_update'])
      const { session, agent } = await liveAgent(ctx, 'host-crud', cwd)

      // ApprovalService is present but there is no answerer yet: fail closed without changing the store.
      const noChannel = await call(ctx, 'memory_add', { type: 'fact', content: 'Must not be saved without an answerer', key: 'no-answer' }, agent)
      assert.equal(noChannel.isError, true)
      assert.equal(noChannel.error.info.code, 'APPROVAL_UNAVAILABLE')
      assert.equal((await call(ctx, 'memory_list', {}, agent)).value.items.length, 0)

      const queue = []
      const stop = ctx.on('approval/request', request => {
        const { promise, resolve } = Promise.withResolvers()
        queue.push({ request, respond: resolve })
        return promise
      })
      try {
        await exerciseApprovals()
      } finally {
        // Never leave an intentionally pending waterfall promise behind on failure or timeout.
        for (const entry of queue) entry.respond('cancelled')
        stop?.()
      }

      async function exerciseApprovals() {
      // Start one call, wait until its approval is queued, then return the still-pending batch.
      // Awaiting the batch here would deadlock: the approval is answered by the caller.
      const begin = async (tool, args, count) => {
        const pending = call(ctx, tool, args, agent)
        // Awaiting the pending batch yields the request to the approval waterfall (no polling is needed).
        await new Promise(resolve => setImmediate(resolve))
        await waitFor(() => queue.length >= count, `approval request ${count}`)
        return { pending }
      }
      const first = await begin('memory_add', { type: 'fact', content: 'Use spaces for indentation', key: 'indent' }, 1)
      assert.equal(queue[0].request.toolName, 'memory_add')
      assert.ok(queue[0].request.displayReason?.en && queue[0].request.displayReason?.zh)
      // The approval is genuinely pending. All plugin tools are conservative exclusive calls, so a second
      // pipeline call would queue behind this one; inspect the authority file independently instead.
      const authorityPath = path.join(root, 'profiles', 'test', 'state.json')
      const pendingState = () => fs.existsSync(authorityPath) ? JSON.parse(fs.readFileSync(authorityPath, 'utf8')) : null
      assert.equal(pendingState()?.items?.length ?? 0, 0)
      queue[0].respond('allowed-once')
      const add1 = await first.pending
      assert.equal(add1.isError, false, add1.error?.message)
      assert.equal(add1.value.created, true)
      const item = add1.value.item
      assert.equal(item.content, 'Use spaces for indentation')
      assert.equal(typeof item.updatedAt, 'string')
      assert.equal(item.updatedAt, new Date(item.updatedAt).toISOString())
      assert.equal(item.version, 1)

      for (const [index, outcome, code] of [[2, 'rejected', 'APPROVAL_REJECTED'], [3, 'cancelled', 'APPROVAL_CANCELLED'], [4, 'unavailable', 'APPROVAL_UNAVAILABLE']]) {
        const { pending } = await begin('memory_add', { type: 'fact', content: `must not persist: ${outcome}`, key: outcome }, index)
        queue[index - 1].respond(outcome)
        const denied = await pending
        assert.equal(denied.isError, true)
        assert.equal(denied.error.info.code, code)
      }
      const list1 = await call(ctx, 'memory_list', {}, agent)
      assert.equal(list1.isError, false, list1.error?.message)
      assert.deepEqual(list1.value.items.map(i => i.key), ['indent'])
      assert.equal(list1.value.total, 1)
      const search = await call(ctx, 'memory_search', { query: 'indentation' }, agent)
      assert.equal(search.isError, false, search.error?.message)
      assert.ok(search.value.items[0].score > 0)
      assert.equal(typeof search.value.items[0].updatedAt, 'string')

      const pendingUpdate = await begin('memory_update', { id: item.id, version: 1, content: 'Use two spaces' }, 5)
      queue[4].respond('allowed-once')
      const updated = await pendingUpdate.pending
      assert.equal(updated.isError, false, updated.error?.message)
      assert.equal(updated.value.item.version, 2)
      assert.equal(updated.value.item.content, 'Use two spaces')
      assert.equal(updated.value.item.key, 'indent')
      assert.equal(typeof updated.value.item.updatedAt, 'string')

      const stalePending = await begin('memory_update', { id: item.id, version: 1, content: 'stale overwrite' }, 6)
      queue[5].respond('allowed-once')
      const stale = await stalePending.pending
      assert.equal(stale.isError, true)
      assert.match(stale.error.message, /version_conflict/)
      const current = await call(ctx, 'memory_get', { id: item.id }, agent)
      assert.equal(current.isError, false, current.error?.message)
      assert.equal(current.value.item.content, 'Use two spaces')
      assert.equal(current.value.item.version, 2)

      const pendingDelete = await begin('memory_delete', { id: item.id, version: 2 }, 7)
      queue[6].respond('allowed-once')
      const deleted = await pendingDelete.pending
      assert.equal(deleted.isError, false, deleted.error?.message)
      assert.deepEqual(deleted.value, { id: item.id, deleted: true })
      assert.match(deleted.content[0].text, /DSH logs are not removed/)
      assert.equal((await call(ctx, 'memory_get', { id: item.id }, agent)).isError, true)
      assert.equal((await call(ctx, 'memory_list', {}, agent)).value.items.length, 0)

      const audit = (await session.readEvents(0, 200)).filter(event => event.type.startsWith('approval/'))
      assert.equal(audit.length, 16)
      for (let i = 0; i < audit.length; i += 2) { assert.equal(audit[i].type, 'approval/asked'); assert.equal(audit[i + 1].type, 'approval/decided') }
      assert.deepEqual(audit.filter(event => event.type === 'approval/decided').map(event => event.data.outcome), ['unavailable', 'allowed-once', 'rejected', 'cancelled', 'unavailable', 'allowed-once', 'allowed-once', 'allowed-once'])
      assert.deepEqual(audit.filter(event => event.type === 'approval/asked').map(event => event.data.toolName), ['memory_add', 'memory_add', 'memory_add', 'memory_add', 'memory_add', 'memory_update', 'memory_update', 'memory_delete'])
      }
    } finally { await ctx.fiber.dispose(); cleanup(root); cleanup(cwd) }
  },

  'official runtime: unload removes registrations, and reload serves the same persisted item and prompt': async () => {
    const root = tempRoot('host-reload'), cwd = tempRoot('host-reload-ws'), ctx = new libs.Context()
    try {
      await libs.mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(libs.Approval, { policy: 'ask' })
      let fiber = await mountPlugin(ctx, root)
      const { session, agent } = await liveAgent(ctx, 'host-reload', cwd)
      const stop = ctx.on('approval/request', async () => 'allowed-once')
      const added = await call(ctx, 'memory_add', { type: 'fact', content: 'Literal project convention for reload', key: 'reload' }, agent)
      assert.equal(added.isError, false, added.error?.message)
      const id = added.value.item.id
      assert.match((await reference(ctx, session, agent)).text, /Literal project convention for reload/)

      await fiber.dispose()
      assert.deepEqual(ctx.tools.getAll().map(t => t.name), [])
      assert.equal(await reference(ctx, session, agent), undefined)
      // The official pipeline may report an unavailable tool as a settled model-visible error instead of rejecting.
      const staleToolError = async () => {
        try { return await call(ctx, 'memory_get', { id }, agent) } catch (error) { return error.cause?.partial?.results?.[0]?.result ?? error.cause }
      }
      const gone = await staleToolError()
      assert.equal(gone.isError, true)
      assert.equal(gone.error?.info?.code === 'UNKNOWN_TOOL' || /unknown tool.*memory_get/i.test(gone.message ?? ''), true, JSON.stringify(gone))

      fiber = await mountPlugin(ctx, root)
      assert.deepEqual(ctx.tools.getAll().map(t => t.name).sort(), ['memory_add', 'memory_delete', 'memory_get', 'memory_list', 'memory_search', 'memory_update'])
      const got = await call(ctx, 'memory_get', { id }, agent)
      assert.equal(got.isError, false, got.error?.message)
      assert.equal(got.value.item.content, 'Literal project convention for reload')
      assert.equal(got.value.item.version, 1)
      assert.deepEqual(got.value.item, added.value.item)
      assert.match((await reference(ctx, session, agent)).text, /Literal project convention for reload/)
      assert.equal(agent.session, session)
      stop?.()
    } finally { await ctx.fiber.dispose(); cleanup(root); cleanup(cwd) }
  },

  'official runtime: real Session messages drive both automatic phases through the registered fake LLM adapter': async () => {
    const root = tempRoot('host-auto'), cwd = tempRoot('host-auto-ws'), ctx = new libs.Context()
    try {
      await libs.mountAgentLoopTestDependencies(ctx)
      const seen = []
      let reply = 0
      class FakeAdapter extends libs.LlmAdapter {
        async *stream(options) {
          seen.push(options)
          const text = reply++ === 0
            ? JSON.stringify({ summary: 'pref', items: [{ type: 'preference', content: 'Prefer tabs', confidence: 0.9, sourceSeqs: [0] }] })
            : JSON.stringify({ summary: 'confirmed pref', create: [], update: [], delete: [] })
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.llm.registerAdapter(['fake'], new FakeAdapter())
      await mountPlugin(ctx, root, {
        generate_memories: true, use_memories: true, min_idle_minutes: 0, min_session_messages: 2, consolidate_every: 1,
        consolidate_cooldown_hours: 0, phase1_model: 'fake/one', phase2_model: 'fake/two', max_retries: 0, model_timeout_ms: 2000,
      })
      const session = await libs.createLiveSession(ctx, { id: 'host-auto', meta: { cwd } })
      const agent = await libs.registerScopedAgent(ctx, session, {})
      // These are real official Session events, not the synthetic shapes used by the engine unit tests.
      session.append('user/message', libs.createUserMessage({ content: [{ type: 'text', text: 'Please prefer tabs for this project' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      const assistant = libs.createAssistantMessage({ content: [{ type: 'text', text: 'Got it, tabs' }], source: { kind: 'model', provider: 'fake', model: 'one' } })
      session.append('assistant/message', { turn: 1, step: 1, message: assistant }, { surfaceOp: 'append' })
      assert.deepEqual((await session.readEvents(0, 100)).slice(0, 2).map(e => [e.seq, e.type]), [[0, 'user/message'], [1, 'assistant/message']])

      // No real provider or network is used. The fake adapter returns plain scripted JSON through official LlmRuntime.
      const value = await waitFor(async () => {
        const result = await call(ctx, 'memory_list', {}, agent)
        assert.equal(result.isError, false, result.error?.message)
        return result.value.items.length ? result.value : null
      }, 'both stages to confirm the automatic preference', 8000)
      assert.equal(seen.length, 2)
      assert.deepEqual(seen.map(options => [options.provider, options.model]), [['fake', 'one'], ['fake', 'two']])
      assert.equal(seen[0].temperature, 0)
      assert.equal(seen[1].temperature, undefined)
      assert.ok(seen.every(options => options.maxTokens === 24000 && options.signal instanceof AbortSignal))
      assert.deepEqual(value.items.map(({ content, type, sourceKind, via, version, confidence, needsVerification }) => ({ content, type, sourceKind, via, version, confidence, needsVerification })), [
        { content: 'Prefer tabs', type: 'preference', sourceKind: 'transcript', via: 'consolidation', version: 2, confidence: 0.9, needsVerification: undefined },
      ])
      assert.equal(typeof value.items[0].updatedAt, 'string')
      assert.equal(value.items[0].updatedAt, new Date(value.items[0].updatedAt).toISOString())
      assert.match((await reference(ctx, session, agent)).text, /Prefer tabs/)
    } finally { await ctx.fiber.dispose(); cleanup(root); cleanup(cwd) }
  },
})) {
  hostTest(name, fn)
}
