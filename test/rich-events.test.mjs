import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { BridgeSessions, FALLBACK_STUDIO_CONTEXT } from '../lib/bridge-sessions.mjs'
import { createHandlers, TURN_TIMEOUT_CANCEL } from '../lib/handlers.mjs'
import { getBridgeBus, getSessionTurnEpochs } from '../lib/shared.mjs'

function makeRichCtx(home) {
  const listeners = new Map()
  const agents = new Map()
  const parallelCalls = []
  let selected = { provider: 'deepseek', model: 'deepseek-reasoner' }

  const emit = async (name, ...args) => {
    for (const fn of listeners.get(name) || []) await fn(...args)
  }

  function newAgent(id, preset = 'standard', createdAt = Date.now()) {
    const tools = new Map()
    const contexts = new Map()
    const skills = new Map()
    let scopeDisposed = 0
    const scopeApi = {
      tools: { register(tool) { tools.set(tool.name, tool) } },
      systemPrompt: {
        section(entry) { contexts.set(entry.name, { ...entry, channel: 'section' }) },
        context(entry) { contexts.set(entry.name, { ...entry, channel: 'context' }) },
      },
      skills: { register(skill) { skills.set(skill.name, skill) } },
    }
    const agent = {
      id,
      preset,
      tools,
      contexts,
      skills,
      status: 'idle',
      session: { header: { id, createdAt, agentPreset: preset } },
      scope: {
        dispose: async () => { scopeDisposed += 1 },
        get disposedCount() { return scopeDisposed },
      },
      ctx: {
        get: () => undefined,
        plugin(plugin, config) {
          plugin.apply(scopeApi, config)
          return {
            async dispose() {
              tools.clear()
              contexts.clear()
              skills.clear()
            },
          }
        },
      },
      model: { current: () => selected, select: (next) => { selected = { ...next } } },
      whenIdle: () => Promise.resolve(),
      cancel() {},
    }
    agents.set(id, agent)
    return agent
  }

  const services = new Map([
    ['profileContext', { name: 'desktop', home }],
    ['agentPresets', {
      defaultId: 'standard',
      list: async () => [{ id: 'standard' }],
      presetForSession: (s) => s.header.agentPreset,
    }],
    ['sessionController', {
      resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
      create: async ({ sessionId, agentPreset }) => {
        const agent = newAgent(sessionId, agentPreset ?? 'standard')
        await emit('agent/created', { agent, source: 'startup' })
        return { sessionId, agentPreset: agent.preset }
      },
      prompt: async () => ({ accepted: true }),
    }],
    ['agentDefaultModel', {
      currentSelection: () => selected,
      saveSelection: async (next) => { selected = { ...next } },
    }],
    ['llm', { resolveCallConfig: async () => {} }],
    ['commands', {
      list: () => [{ name: 'compact', description: 'Compact', input: null, source: 'host' }],
      find: (_agent, name) => (name === 'compact' ? { name: 'compact' } : null),
      execute: async () => ({ commandId: 'c1', result: { kind: 'success', text: 'ok' } }),
    }],
    ['agents', {
      list: () => [...agents.values()],
      get: (id) => agents.get(id),
    }],
  ])

  const ctx = {
    get: (k) => services.get(k),
    services,
    agents,
    parallelCalls,
    emit,
    newAgent,
    async parallel(name, ...args) {
      parallelCalls.push({ name, args })
    },
    ask(request) {
      const handlers = [...(listeners.get('user-questions/request') || [])]
      const next = () => (handlers.length ? handlers.shift()(request, next) : Promise.resolve('native'))
      return next()
    },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set())
      listeners.get(ev).add(fn)
      return () => listeners.get(ev).delete(fn)
    },
  }
  return ctx
}

test('rich DSH 0.3.0-rc.3 events: text_delta, thinking_delta/thinking, assistant_segment, tool_result summary/error, todo/write plan, approval/asked host_approval, and turn/end error.message', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-rich-events-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeRichCtx(home)
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => handlers.dispose())

  const sid = 'cr_' + 'a'.repeat(32)
  const sc = ctx.services.get('sessionController')
  sc.prompt = async ({ sessionId, requestId }) => {
    await ctx.emit('agent/inbox/claimed', { agent: ctx.agents.get(sessionId), message: { source: { kind: 'user', rpcId: requestId } } })
    const agent = ctx.agents.get(sessionId)
    // Step 1: streamed reasoning-delta + text-delta + tool-call -> committed assistant/message
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'att-1', revision: 1, turn: 1, step: 1 } })
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'att-1', revision: 1, index: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'Let me inspect ' } } })
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'att-1', revision: 1, index: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'the workflow.' } } })
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'att-1', revision: 1, index: 2, chunk: { type: 'text-delta', index: 1, text: 'Checking workflow...' } } })
    await ctx.emit('session/event', { id: sessionId }, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'reasoning', text: 'Let me inspect the workflow.' },
            { type: 'text', text: 'Checking workflow...' },
            { type: 'tool-call', id: 'call-1', name: 'studio_read_context', arguments: '{}' },
          ],
          usage: { cacheReadTokens: 100, inputTokens: 20 },
        },
      },
    })
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'end', attemptId: 'att-1', revision: 1, index: 3, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } } })

    // Native todo/write plan event
    await ctx.emit('session/event', { id: sessionId }, {
      type: 'todo/write',
      data: { todos: [{ content: 'Read context', status: 'completed' }, { content: 'Edit shot 2', status: 'in_progress' }] },
    })

    // Tool call + native dsh-user-approval approval/asked & approval/decided + tool result with summary
    await ctx.emit('session/event', { id: sessionId }, {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'call-1', name: 'studio_read_context', arguments: '{}' },
    })
    await ctx.emit('session/event', { id: sessionId }, {
      type: 'approval/asked',
      data: { id: 'appr-1', toolName: 'bash', reason: 'Run ffmpeg probe' },
    })
    await ctx.emit('session/event', { id: sessionId }, {
      type: 'approval/decided',
      data: { id: 'appr-1', outcome: 'allowed-once' },
    })
    await ctx.emit('session/event', { id: sessionId }, {
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: { toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: JSON.stringify({ summary: 'Loaded 3 steps' }) }] },
      },
    })

    // Second tool call failing with structured error
    await ctx.emit('session/event', { id: sessionId }, {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'call-2', name: 'bash', arguments: '{"cmd":"ls"}' },
    })
    await ctx.emit('session/event', { id: sessionId }, {
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: { toolCallId: 'call-2', isError: true, content: [{ type: 'text', text: 'permission denied' }] },
        error: { name: 'ToolError', code: 'EACCES', reason: 'Sandbox blocked' },
      },
    })

    // Step 2: non-streamed reasoning block + final assistant text (must emit `thinking` fallback and `done`, NOT lose step 1 segment!)
    await ctx.emit('session/event', { id: sessionId }, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: {
          content: [
            { type: 'reasoning', text: 'Final verification complete.' },
            { type: 'text', text: 'All edits finished.' },
          ],
        },
      },
    })
    await ctx.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    return { accepted: true }
  }

  const events = []
  await handlers.runTurn({ session_id: sid, turn_id: 'rich-1', message: 'check and edit' }, (ev) => events.push(ev))

  assert.deepEqual(events.filter((e) => e.type === 'thinking_delta'), [
    { type: 'thinking_delta', text: 'Let me inspect ', block_id: 'att-1:0' },
    { type: 'thinking_delta', text: 'the workflow.', block_id: 'att-1:0' },
  ])
  assert.deepEqual(events.filter((e) => e.type === 'text_delta'), [
    { type: 'text_delta', text: 'Checking workflow...', block_id: 'att-1:1' },
  ])
  // Step 1 reasoning was already streamed as thinking_delta, so ONLY step 2 emits full `thinking`.
  assert.deepEqual(events.filter((e) => e.type === 'thinking'), [
    { type: 'thinking', text: 'Final verification complete.', block_id: 'msg:1:2:0' },
  ])
  // Step 1 text was preserved as assistant_segment with matching block_id.
  assert.deepEqual(events.filter((e) => e.type === 'assistant_segment'), [
    { type: 'assistant_segment', text: 'Checking workflow...', block_id: 'att-1:1' },
  ])
  assert.deepEqual(events.filter((e) => e.type === 'plan'), [
    { type: 'plan', items: [{ content: 'Read context', status: 'completed' }, { content: 'Edit shot 2', status: 'in_progress' }] },
  ])
  assert.deepEqual(events.filter((e) => e.type === 'host_approval'), [
    { type: 'host_approval', state: 'waiting', kind: 'tool_approval', summary: 'Run ffmpeg probe' },
    { type: 'host_approval', state: 'resolved', kind: 'tool_approval', summary: 'Run ffmpeg probe' },
  ])
  const results = events.filter((e) => e.type === 'tool_result')
  assert.equal(results.length, 2)
  assert.equal(results[0].ok, true)
  assert.equal(results[0].summary, 'Loaded 3 steps')
  assert.equal(results[1].ok, false)
  assert.equal(results[1].error, 'Sandbox blocked')
  const createdAt = ctx.agents.get(sid).session.header.createdAt
  assert.deepEqual(events.at(-1), { type: 'done', message: 'All edits finished.', dsh_created_at: createdAt })

  // Verify DSH 0.3.0 TurnEndReason { kind: 'error', error: { message } } surfaces exact message.
  sc.prompt = async ({ sessionId, requestId }) => {
    await ctx.emit('agent/inbox/claimed', { agent: ctx.agents.get(sessionId), message: { source: { kind: 'user', rpcId: requestId } } })
    await ctx.emit('session/event', { id: sessionId }, {
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: 'Upstream 429 quota exceeded' } } },
    })
    return { accepted: true }
  }
  const errEvents = []
  await handlers.runTurn({ session_id: sid, turn_id: 'rich-err', message: 'retry' }, (ev) => errEvents.push(ev))
  assert.deepEqual(errEvents.at(-1), { type: 'error', code: 'model_error', message: 'Upstream 429 quota exceeded', dsh_created_at: createdAt })

  // Verify multiple reasoning blocks in one attempt deduplicate by block index, AND flushing pendingAnswer on hasToolCalls clears answer.
  sc.prompt = async ({ sessionId, requestId }) => {
    await ctx.emit('agent/inbox/claimed', { agent: ctx.agents.get(sessionId), message: { source: { kind: 'user', rpcId: requestId } } })
    const agent = ctx.agents.get(sessionId)
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'att-multi', revision: 1, turn: 2, step: 1 } })
    // Index 0 streams via reasoning-delta; index 2 is NOT streamed and arrives in assistant/message.
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'att-multi', revision: 1, index: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'first thought' } } })
    await ctx.emit('session/event', { id: sessionId }, {
      type: 'assistant/message',
      data: {
        turn: 2,
        step: 1,
        message: {
          content: [
            { type: 'reasoning', text: 'first thought' },
            { type: 'text', text: 'First non-tool message' },
            { type: 'reasoning', text: 'second thought' },
          ],
        },
      },
    })
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'end', attemptId: 'att-multi', revision: 1, index: 1, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } } })
    // Next message has tool-call (flushes pendingAnswer and clears answer) and ends without a follow-up assistant/message.
    await ctx.emit('session/event', { id: sessionId }, {
      type: 'assistant/message',
      data: {
        turn: 2,
        step: 2,
        message: {
          content: [
            { type: 'text', text: 'Running concluding tool' },
            { type: 'tool-call', id: 'c-end', name: 'conclude', arguments: '{}' },
          ],
        },
      },
    })
    await ctx.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    return { accepted: true }
  }
  const multiEvents = []
  await handlers.runTurn({ session_id: sid, turn_id: 'rich-multi', message: 'multi reasoning' }, (ev) => multiEvents.push(ev))
  assert.deepEqual(multiEvents.filter((e) => e.type === 'thinking_delta'), [
    { type: 'thinking_delta', text: 'first thought', block_id: 'att-multi:0' },
  ])
  assert.deepEqual(multiEvents.filter((e) => e.type === 'thinking'), [
    { type: 'thinking', text: 'second thought', block_id: 'att-multi:2' },
  ])
  assert.deepEqual(multiEvents.filter((e) => e.type === 'assistant_segment').map((e) => e.text), [
    'First non-tool message',
    'Running concluding tool',
  ])
  assert.deepEqual(multiEvents.at(-1), { type: 'done', message: '', dsh_created_at: createdAt })
})

test('only the host hard cap applies; obsolete idle windows cannot cancel a turn', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-idle-hb-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeRichCtx(home)
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 35 })
  t.after(() => handlers.dispose())

  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))

  const sid = 'cr_' + 'b'.repeat(32)
  const sc = ctx.services.get('sessionController')

  // 1. Active streaming turn exceeds idle_timeout_seconds (0.09s) without a second host idle clock, and emits heartbeats.
  sc.prompt = async ({ sessionId, requestId }) => {
    await ctx.emit('agent/inbox/claimed', { agent: ctx.agents.get(sessionId), message: { source: { kind: 'user', rpcId: requestId } } })
    const agent = ctx.agents.get(sessionId)
    agent.status = 'running'
    agent.whenIdle = async () => {
      for (let i = 0; i < 4; i += 1) {
        await delay(40)
        await ctx.emit('agent/assistant-stream', {
          agent,
          frame: { type: 'chunk', attemptId: 'hb-1', index: i, chunk: { type: 'text-delta', index: 0, text: `p${i}` } },
        })
      }
      await ctx.emit('session/event', { id: sessionId }, {
        type: 'assistant/message',
        data: { message: { content: 'alive!' } },
      })
      agent.status = 'idle'
    }
    return { accepted: true }
  }
  const activeEvents = []
  await handlers.runTurn(
    { session_id: sid, turn_id: 'idle-ok', message: 'stream slowly', idle_timeout_seconds: 0.09, timeout_seconds: 5 },
    (ev) => activeEvents.push(ev),
  )
  assert.ok(activeEvents.filter((e) => e.type === 'heartbeat').length >= 2, 'must emit periodic heartbeats while turn runs')
  assert.deepEqual(activeEvents.at(-1), {
    type: 'done',
    message: 'alive!',
    dsh_created_at: ctx.agents.get(sid).session.header.createdAt,
  })

  // 2. Host approval pauses idle timer beyond idle_timeout_seconds.
  sc.prompt = async ({ sessionId, requestId }) => {
    await ctx.emit('agent/inbox/claimed', { agent: ctx.agents.get(sessionId), message: { source: { kind: 'user', rpcId: requestId } } })
    const agent = ctx.agents.get(sessionId)
    agent.status = 'running'
    agent.whenIdle = async () => {
      await ctx.emit('session/event', { id: sessionId }, { type: 'approval/asked', data: { id: 'a-pause', toolName: 'bash' } })
      await delay(140)
      await ctx.emit('session/event', { id: sessionId }, { type: 'approval/decided', data: { id: 'a-pause', outcome: 'allowed-once' } })
      await ctx.emit('session/event', { id: sessionId }, { type: 'assistant/message', data: { message: { content: 'approved!' } } })
      agent.status = 'idle'
    }
    return { accepted: true }
  }
  const approvalEvents = []
  await handlers.runTurn(
    { session_id: sid, turn_id: 'idle-appr', message: 'approve me', idle_timeout_seconds: 0.07, timeout_seconds: 5 },
    (ev) => approvalEvents.push(ev),
  )
  assert.deepEqual(approvalEvents.at(-1), {
    type: 'done',
    message: 'approved!',
    dsh_created_at: ctx.agents.get(sid).session.header.createdAt,
  })

  // 3. Pure silence exceeds timeout_seconds -> cancels with TURN_TIMEOUT_CANCEL and emits turn_timeout.
  const causes = []
  sc.prompt = async ({ sessionId, requestId }) => {
    await ctx.emit('agent/inbox/claimed', { agent: ctx.agents.get(sessionId), message: { source: { kind: 'user', rpcId: requestId } } })
    const agent = ctx.agents.get(sessionId)
    agent.status = 'running'
    const idle = Promise.withResolvers()
    agent.whenIdle = () => idle.promise
    agent.cancel = (cause) => { causes.push(cause); agent.status = 'idle'; idle.resolve() }
    return { accepted: true }
  }
  const timeoutEvents = []
  await handlers.runTurn(
    { session_id: sid, turn_id: 'idle-expire', message: 'silent', idle_timeout_seconds: 0.06, timeout_seconds: 0.15 },
    (ev) => timeoutEvents.push(ev),
  )
  assert.deepEqual(causes, [TURN_TIMEOUT_CANCEL])
  assert.equal(timeoutEvents.at(-1).code, 'turn_timeout')
})

test('graceTimer exit emits question_resolved before terminal error; /compact cancel emits turn_stopped; invalid_argument returns 400', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-edge-fixes-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const ctx = makeRichCtx(home)
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0, abortGraceMs: 40 })
  t.after(() => handlers.dispose())

  // 1. Native non-bridge session returns status 400 (not 409) for invalid_argument.
  ctx.newAgent('native-outside', 'standard')
  const denied = await handlers.runTurn({ session_id: 'native-outside', message: 'hi' }, () => {})
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'invalid_argument')
  assert.equal(denied.status, 400)

  // 2. /compact direct command cancelled mid-flight emits turn_stopped (not model_error).
  const sid = 'cr_' + 'd'.repeat(32)
  await handlers.runTurn({ session_id: sid, turn_id: 'seed', message: 'seed' }, () => {})
  const cmdStarted = Promise.withResolvers()
  ctx.services.get('commands').execute = (_agent, _line, _args, signal) => new Promise((_resolve, reject) => {
    cmdStarted.resolve()
    signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true })
  })
  const compactEvents = []
  const compactP = handlers.runTurn(
    { session_id: sid, turn_id: 'cmd-cancel', message: '/compact', command: { name: 'compact', args: '', source: 'host' } },
    (ev) => compactEvents.push(ev),
  )
  await cmdStarted.promise
  await handlers.stopTurn({ session_id: sid })
  await compactP
  assert.equal(compactEvents.at(-1).type, 'error')
  assert.equal(compactEvents.at(-1).code, 'turn_stopped')

  // 3. Hung agent.whenIdle() with open question hits graceTimer -> question_resolved ALWAYS precedes terminal error.
  const sc = ctx.services.get('sessionController')
  const neverIdle = Promise.withResolvers()
  t.after(() => neverIdle.resolve())
  let pendingAskPromise
  sc.prompt = async ({ sessionId, requestId }) => {
    await ctx.emit('agent/inbox/claimed', { agent: ctx.agents.get(sessionId), message: { source: { kind: 'user', rpcId: requestId } } })
    const agent = ctx.agents.get(sessionId)
    agent.status = 'running'
    // Keep whenIdle hung even after cancel so graceTimer fires.
    agent.whenIdle = () => neverIdle.promise
    agent.cancel = () => {}
    pendingAskPromise = ctx.ask({ agent, questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }] }] })
      .catch(() => {})
    return { accepted: true }
  }
  const raceEvents = []
  const opened = Promise.withResolvers()
  const turnP = handlers.runTurn(
    { session_id: sid, turn_id: 'grace-race', message: 'ask and hang', interactive_questions: true },
    (ev) => {
      raceEvents.push(ev)
      if (ev.type === 'question') opened.resolve()
    },
  )
  await opened.promise
  await handlers.stopTurn({ session_id: sid })
  await turnP
  await pendingAskPromise

  const resolvedIdx = raceEvents.findIndex((e) => e.type === 'question_resolved')
  const errorIdx = raceEvents.findIndex((e) => e.type === 'error')
  assert.ok(resolvedIdx >= 0, 'question_resolved must be emitted on graceTimer exit')
  assert.ok(errorIdx > resolvedIdx, 'question_resolved must precede terminal error')
  assert.equal(raceEvents[resolvedIdx].outcome, 'cancelled')
  assert.equal(raceEvents[errorIdx].code, 'turn_stopped')
  assert.equal(raceEvents.filter((e) => e.type === 'question_resolved').length, 1)
})

test('forgetSession survives .DS_Store without ENOTDIR, preserves .segments, uses public workspace/session-stop & agent.scope.dispose, and agent/disposed clears turn epochs', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-forget-ds-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeRichCtx(home)
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => handlers.dispose())

  const sid = 'cr_' + 'e'.repeat(32)
  await handlers.runTurn({ session_id: sid, turn_id: 'init', message: 'hello' }, () => {})

  // Plant .DS_Store file (the ENOTDIR crash trigger), .segments SQLite dir (must NOT be touched), and project session dir.
  const sessionsRoot = join(home, 'sessions')
  const projSessionDir = join(sessionsRoot, 'proj-1', sid)
  const segmentsFile = join(sessionsRoot, '.segments', sid)
  mkdirSync(projSessionDir, { recursive: true })
  mkdirSync(join(sessionsRoot, '.segments'), { recursive: true })
  writeFileSync(join(sessionsRoot, '.DS_Store'), 'mac-finder-junk', 'utf8')
  writeFileSync(join(projSessionDir, 'events.jsonl'), '{}\n', 'utf8')
  writeFileSync(segmentsFile, 'sqlite-data', 'utf8')

  const epochs = getSessionTurnEpochs()
  epochs.set(sid, 7)

  const agent = ctx.agents.get(sid)
  const res = await handlers.forgetSession({ session_id: sid })
  assert.equal(res.ok, true)
  assert.equal(existsSync(projSessionDir), false, 'project session dir must be removed')
  assert.equal(existsSync(segmentsFile), true, '.segments SQLite store must remain intact')
  assert.equal(existsSync(join(sessionsRoot, '.DS_Store')), true)
  assert.equal(epochs.has(sid), false, 'forgetSession must clear turn epoch')
  assert.equal(agent.scope.disposedCount, 1, 'forgetSession must call public agent.scope.dispose()')
  assert.ok(ctx.parallelCalls.some((c) => c.name === 'workspace/session-stop' && c.args[0]?.sessionId === sid))

  // Verify agent/disposed also clears globalThis sessionTurnEpochs.
  const sid2 = 'cr_' + 'f'.repeat(32)
  const agent2 = ctx.newAgent(sid2)
  epochs.set(sid2, 4)
  await ctx.emit('agent/disposed', { agent: agent2 })
  assert.equal(epochs.has(sid2), false, 'agent/disposed must clean globalThis sessionTurnEpochs')
})

test('BridgeSessions dynamically injects hello_ack system_prompt and skills with interpolate:false and clean offline fallback', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-dyn-prompt-'))
  const bus = getBridgeBus()
  const prevTools = bus.remoteTools
  const prevPrompt = bus.remoteSystemPrompt
  const prevSkills = bus.remoteSkills
  t.after(() => {
    bus.remoteTools = prevTools
    bus.remoteSystemPrompt = prevPrompt
    bus.remoteSkills = prevSkills
    rmSync(home, { recursive: true, force: true })
  })

  bus.setRemoteBundle({ tools: null, systemPrompt: null, skills: null })
  const ctx = makeRichCtx(home)
  const skillsDir = join(new URL('../skills', import.meta.url).pathname)
  const sessions = new BridgeSessions(ctx, skillsDir)
  t.after(() => sessions.dispose())

  const agent = ctx.newAgent('cr_' + '9'.repeat(32))
  sessions.remember(agent)
  await sessions.restore(agent)

  // Offline fallback: non-conflicting minimal context (does NOT forbid ask_user_question) with no offline skill copies.
  const fallbackEntry = agent.contexts.get('colabreel:studio')
  assert.equal(fallbackEntry.text, FALLBACK_STUDIO_CONTEXT)
  assert.equal(fallbackEntry.interpolate, false)
  assert.doesNotMatch(fallbackEntry.text, /在聊天回复中直接提问/)
  assert.equal(agent.skills.size, 0)

  // Server pushes authoritative system_prompt (containing {{vars.x}}) + skills via hello_ack.
  const remotePrompt = '权威静态系统提示词，支持 {{vars.style}} 占位符与 ask_user_question。'
  const remoteSkills = [
    { name: 'colabreel-workbench', description: 'Workbench guide', content: 'Use studio_read_context first.' },
    { name: 'h3-prompt-writing', description: 'Authoritative H3', content: 'Remote H3 rules.' },
    { name: 'Invalid_Skill_Name', description: 'bad', content: 'must be filtered out' },
  ]
  assert.equal(bus.setRemoteBundle({ tools: null, systemPrompt: remotePrompt, skills: remoteSkills }), true)
  await sessions.refreshTools()

  const updatedEntry = agent.contexts.get('colabreel:studio')
  assert.equal(updatedEntry.text, remotePrompt)
  assert.equal(updatedEntry.interpolate, false)
  assert.equal(agent.skills.has('colabreel-workbench'), false)
  assert.equal(agent.skills.get('h3-prompt-writing').content, 'Remote H3 rules.')
  assert.equal(agent.skills.has('image-prompt-writing'), false, 'only advertised skills are registered')
  assert.equal(agent.skills.has('Invalid_Skill_Name'), false, 'non-kebab-case skill names must be rejected per DSH contract')

  // Reconnecting to an older server without system_prompt/skills cleanly restores fallback.
  assert.equal(bus.setRemoteBundle({ tools: null, systemPrompt: null, skills: null }), true)
  await sessions.refreshTools()
  assert.equal(agent.contexts.get('colabreel:studio').text, FALLBACK_STUDIO_CONTEXT)
  assert.equal(agent.skills.size, 0)
})
