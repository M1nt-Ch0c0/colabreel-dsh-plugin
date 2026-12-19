import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BRIDGE_CAPABILITIES, ColabReelBridgeClient } from '../lib/bridge-client.mjs'
import { createHandlers } from '../lib/handlers.mjs'
import {
  classifyUserMessage,
  projectEventsToTurns,
  stripStudioPromptWrapper,
} from '../lib/session-observer.mjs'

function makeSyncTestCtx(home) {
  const listeners = new Map()
  const agents = new Map()
  const persistedSessions = new Map()
  const archived = new Set()
  const observeCalls = []
  const readEventsCalls = []
  const disposedObservations = []
  let selected = { provider: 'deepseek', model: 'deepseek-reasoner' }

  const emit = async (name, ...args) => {
    for (const fn of [...(listeners.get(name) || [])]) {
      await fn(...args)
    }
  }

  function newAgent(id, { preset = 'standard', createdAt = 1766100000000, events = [], seq = null } = {}) {
    const tools = new Map()
    const contexts = new Map()
    const skills = new Map()
    const scopeApi = {
      tools: { register(tool) { tools.set(tool.name, tool) } },
      systemPrompt: {
        section(entry) { contexts.set(entry.name, { ...entry, channel: 'section' }) },
        context(entry) { contexts.set(entry.name, { ...entry, channel: 'context' }) },
      },
      skills: { register(skill) { skills.set(skill.name, skill) } },
    }
    let idleWaiters = []
    const session = {
      id,
      header: { id, createdAt, agentPreset: preset },
      events,
      get seq() {
        return typeof seq === 'number' ? seq : this.events.length
      },
      set seq(next) {
        seq = next
      },
    }
    const agent = {
      id,
      preset,
      tools,
      contexts,
      skills,
      status: 'idle',
      cancelCauses: [],
      session,
      scope: { dispose: async () => {} },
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
      model: {
        current: () => selected,
        select: (next) => { selected = { ...next } },
      },
      setRunning() {
        this.status = 'running'
      },
      setIdle() {
        this.status = 'idle'
        const waiters = idleWaiters
        idleWaiters = []
        for (const resolve of waiters) resolve()
      },
      whenIdle() {
        if (this.status === 'idle') return Promise.resolve()
        return new Promise((resolve) => idleWaiters.push(resolve))
      },
      cancel(cause) {
        this.cancelCauses.push(cause)
      },
    }
    agents.set(id, agent)
    return agent
  }

  const sessionQuery = {
    async observeSession(sessionId, options = {}) {
      observeCalls.push({ sessionId, options })
      const liveAgent = agents.get(sessionId)
      if (liveAgent) {
        const frozenCursor = liveAgent.session.seq === 0 ? -1 : liveAgent.session.seq - 1
        const obsRecord = { sessionId, disposed: false, source: 'live' }
        disposedObservations.push(obsRecord)
        return {
          source: 'live',
          header: liveAgent.session.header,
          cursor: frozenCursor,
          ...(options?.projectionMode !== 'none'
            ? { projections: { values: { agentPreset: liveAgent.session.header.agentPreset } } }
            : {}),
          data: {
            async readEvents(fromSeq, toSeqExclusive) {
              readEventsCalls.push({ sessionId, fromSeq, toSeqExclusive })
              const end = toSeqExclusive === undefined ? liveAgent.session.events.length : toSeqExclusive
              return liveAgent.session.events.slice(fromSeq, end)
            },
          },
          [Symbol.dispose]() {
            obsRecord.disposed = true
          },
        }
      }
      const cold = persistedSessions.get(sessionId)
      if (!cold) {
        throw Object.assign(new Error(`Session not found: ${sessionId}`), {
          code: 'SESSION_QUERY_SESSION_NOT_FOUND',
        })
      }
      const frozenCursor = typeof cold.cursor === 'number' ? cold.cursor : cold.events.length - 1
      const obsRecord = { sessionId, disposed: false, source: 'prepared' }
      disposedObservations.push(obsRecord)
      return {
        source: 'prepared',
        header: cold.header,
        cursor: frozenCursor,
        ...(options?.projectionMode !== 'none'
          ? { projections: { values: { agentPreset: cold.header.agentPreset } } }
          : {}),
        data: {
          async readEvents(fromSeq, toSeqExclusive) {
            readEventsCalls.push({ sessionId, fromSeq, toSeqExclusive })
            const end = toSeqExclusive === undefined ? cold.events.length : toSeqExclusive
            return cold.events.slice(fromSeq, end)
          },
        },
        [Symbol.dispose]() {
          obsRecord.disposed = true
        },
      }
    },
  }

  const services = new Map([
    ['profileContext', { name: 'desktop', home }],
    ['agentPresets', {
      defaultId: 'standard',
      list: async () => [{ id: 'standard' }],
      presetForSession: (s) => s?.header?.agentPreset,
    }],
    ['workspaceRegistry', {
      get archivedSessionIds() { return [...archived] },
      async unarchiveSession(id) { archived.delete(id) },
    }],
    ['sessionController', {
      resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
      create: async ({ sessionId, agentPreset }) => {
        const agent = newAgent(sessionId, { preset: agentPreset ?? 'standard' })
        await emit('agent/created', { agent, source: 'startup' })
        return { sessionId, agentPreset: agent.preset }
      },
      prompt: async () => ({ accepted: true }),
      fork: async ({ sessionId }) => {
        const parent = agents.get(sessionId)
        const childId = `${sessionId}_fork`
        const child = newAgent(childId, {
          preset: parent?.preset || 'standard',
          createdAt: 1766100099999,
          seq: parent ? parent.session.seq : 0,
          events: parent ? [...parent.session.events] : [],
        })
        await emit('agent/created', { agent: child, source: 'startup' })
        return { sessionId: childId }
      },
    }],
    ['sessionQuery', sessionQuery],
    ['agentDefaultModel', {
      currentSelection: () => selected,
      saveSelection: async (next) => { selected = { ...next } },
    }],
    ['llm', { resolveCallConfig: async () => {} }],
    ['commands', {
      list: () => [
        { name: 'goal', description: 'Autonomous goal mode', input: { hint: '<objective>' }, source: 'host' },
        { name: 'compact', description: 'Compact session', input: null, source: 'host' },
      ],
      find: (_agent, name) => (name === 'goal' || name === 'compact' ? { name } : null),
      execute: async () => ({ commandId: 'cmd-1', result: { kind: 'success', text: 'ok' } }),
    }],
    ['agents', {
      list: () => [...agents.values()],
      get: (id) => agents.get(id),
    }],
  ])

  return {
    get: (k) => services.get(k),
    services,
    agents,
    persistedSessions,
    archived,
    observeCalls,
    readEventsCalls,
    disposedObservations,
    emit,
    newAgent,
    inject() {},
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set())
      listeners.get(ev).add(fn)
      return () => listeners.get(ev).delete(fn)
    },
  }
}

function makeWsFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  if (len < 126) return Buffer.concat([Buffer.from([0x81, len]), payload])
  if (len < 65536) {
    const hdr = Buffer.alloc(4)
    hdr[0] = 0x81
    hdr[1] = 126
    hdr.writeUInt16BE(len, 2)
    return Buffer.concat([hdr, payload])
  }
  const hdr = Buffer.alloc(10)
  hdr[0] = 0x81
  hdr[1] = 127
  hdr.writeBigUInt64BE(BigInt(len), 2)
  return Buffer.concat([hdr, payload])
}

function decodeWsFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset + 2 <= buffer.length) {
    const b1 = buffer[offset]
    const b2 = buffer[offset + 1]
    const opcode = b1 & 0x0f
    const masked = (b2 & 0x80) !== 0
    let len = b2 & 0x7f
    let pos = offset + 2
    if (len === 126) {
      if (pos + 2 > buffer.length) break
      len = buffer.readUInt16BE(pos)
      pos += 2
    } else if (len === 127) {
      if (pos + 8 > buffer.length) break
      len = Number(buffer.readBigUInt64BE(pos))
      pos += 8
    }
    const maskLen = masked ? 4 : 0
    if (pos + maskLen + len > buffer.length) break
    const mask = masked ? buffer.subarray(pos, pos + 4) : null
    const data = Buffer.from(buffer.subarray(pos + maskLen, pos + maskLen + len))
    if (mask) {
      for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i % 4]
    }
    frames.push({ opcode, data })
    offset = pos + maskLen + len
  }
  return { frames, rest: buffer.subarray(offset) }
}

function startMiniWsServer() {
  const sockets = new Set()
  const server = createServer()
  const helloQueue = []
  const helloWaiters = []
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    sockets.add(socket)
    let buf = Buffer.alloc(0)
    const conn = {
      send: (obj) => socket.write(makeWsFrame(JSON.stringify(obj))),
      messages: [],
      waiters: [],
      nextMessage() {
        if (this.messages.length > 0) return Promise.resolve(this.messages.shift())
        return new Promise((r) => this.waiters.push(r))
      },
    }
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const parsed = decodeWsFrames(buf)
      buf = parsed.rest
      for (const f of parsed.frames) {
        if (f.opcode === 0x8) { socket.end(); continue }
        if (f.opcode !== 0x1) continue
        const msg = JSON.parse(f.data.toString('utf8'))
        if (msg.type === 'hello') {
          const item = { hello: msg, conn }
          if (helloWaiters.length > 0) helloWaiters.shift()(item)
          else helloQueue.push(item)
          continue
        }
        if (conn.waiters.length > 0) conn.waiters.shift()(msg)
        else conn.messages.push(msg)
      }
    })
    socket.on('close', () => sockets.delete(socket))
  })
  return {
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      return `http://127.0.0.1:${server.address().port}`
    },
    nextHello() {
      if (helloQueue.length > 0) return Promise.resolve(helloQueue.shift())
      return new Promise((r) => helloWaiters.push(r))
    },
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise((r) => server.close(r))
    },
  }
}

test('1. Live seq provenance stamping across prompt, handoff race, unended abort, direct /goal command, host_turn, and forkSession', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-sync-live-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const ctx = makeSyncTestCtx(home)
  const hostFrames = []
  const handlers = createHandlers(ctx, {
    heartbeatIntervalMs: 0,
    abortGraceMs: 25,
    onHostTurn: (sessionId, turnId, seq, event) => {
      hostFrames.push({ sessionId, turnId, seq, event })
    },
  })
  t.after(() => handlers.dispose())

  const sid = 'as_' + 'a'.repeat(32)
  const sc = ctx.services.get('sessionController')

  // A. Normal Studio prompt turn stamps dsh_created_at, dsh_start_seq, dsh_end_seq, dsh_turn on done & response.data.
  sc.prompt = async ({ sessionId, requestId }) => {
    const agent = ctx.agents.get(sessionId)
    agent.setRunning()
    await ctx.emit('session/event', agent.session, { type: 'turn/start', seq: 4, data: { turn: 1 } })
    await ctx.emit('session/event', agent.session, {
      type: 'user/message',
      seq: 5,
      surfaceOp: 'append',
      data: { role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user', rpcId: requestId } },
    })
    await ctx.emit('session/event', agent.session, {
      type: 'assistant/message',
      seq: 6,
      surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { content: 'world', source: { kind: 'model', model: 'deepseek-reasoner' } } },
    })
    await ctx.emit('session/event', agent.session, {
      type: 'turn/end',
      seq: 7,
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    agent.setIdle()
    return { accepted: true }
  }
  const evs1 = []
  const res1 = await handlers.runTurn({ session_id: sid, turn_id: '1'.repeat(32), message: 'hello' }, (e) => evs1.push(e))
  const createdAt = ctx.agents.get(sid).session.header.createdAt
  assert.equal(evs1[0].type, 'session')
  assert.equal(evs1[0].dsh_created_at, createdAt)
  assert.deepEqual(evs1.at(-1), {
    type: 'done',
    message: 'world',
    dsh_created_at: createdAt,
    dsh_start_seq: 4,
    dsh_end_seq: 7,
    dsh_turn: 1,
  })
  assert.deepEqual(res1.data, {
    settled: true,
    dsh_created_at: createdAt,
    dsh_start_seq: 4,
    dsh_end_seq: 7,
    dsh_turn: 1,
  })

  // B. Foreign preQueue handoff race preserves dsh_start_seq via bridgeClaim.claimedStartSeq!
  sc.prompt = async ({ sessionId, requestId }) => {
    const agent = ctx.agents.get(sessionId)
    agent.setRunning()
    // Pre-seed a foreign item in preQueue so turn/start initially goes to SessionObserver, then user/message hands off!
    await ctx.emit('session/event', agent.session, {
      type: 'agent/inbox/spliced',
      seq: 8,
      data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { kind: 'user', rpcId: 'other-rpc' } }] },
    })
    await ctx.emit('session/event', agent.session, { type: 'turn/start', seq: 9, data: { turn: 2 } })
    await ctx.emit('session/event', agent.session, {
      type: 'user/message',
      seq: 10,
      surfaceOp: 'append',
      data: { role: 'user', content: [{ type: 'text', text: 'handoff' }], source: { kind: 'user', rpcId: requestId } },
    })
    await ctx.emit('session/event', agent.session, {
      type: 'assistant/message',
      seq: 11,
      surfaceOp: 'append',
      data: { turn: 2, step: 1, message: { content: 'claimed-ok' } },
    })
    await ctx.emit('session/event', agent.session, {
      type: 'turn/end',
      seq: 12,
      data: { turn: 2, reason: { kind: 'completed' } },
    })
    agent.setIdle()
    return { accepted: true }
  }
  const evsHandoff = []
  const resHandoff = await handlers.runTurn({ session_id: sid, turn_id: '2'.repeat(32), message: 'handoff' }, (e) => evsHandoff.push(e))
  assert.equal(evsHandoff.at(-1).message, 'claimed-ok')
  assert.equal(evsHandoff.at(-1).dsh_start_seq, 9, 'handoff must mirror claimedStartSeq so dsh_start_seq is never lost')
  assert.equal(evsHandoff.at(-1).dsh_end_seq, 12)
  assert.equal(evsHandoff.at(-1).dsh_turn, 2)
  assert.equal(resHandoff.data.dsh_start_seq, 9)
  assert.equal(resHandoff.data.dsh_end_seq, 12)

  // C. Abort past abortGraceMs before turn/end MUST omit dsh_end_seq so cursor never skips an unended turn!
  const abortAc = new AbortController()
  sc.prompt = async ({ sessionId, requestId }) => {
    const agent = ctx.agents.get(sessionId)
    agent.setRunning()
    await ctx.emit('session/event', agent.session, { type: 'turn/start', seq: 13, data: { turn: 3 } })
    await ctx.emit('agent/inbox/claimed', { agent, message: { source: { kind: 'user', rpcId: requestId } }, turn: 3 })
    setTimeout(() => abortAc.abort(), 10)
    return { accepted: true }
  }
  const evsAbort = []
  const resAbort = await handlers.runTurn(
    { session_id: sid, turn_id: '3'.repeat(32), message: 'hang' },
    (e) => evsAbort.push(e),
    abortAc.signal,
  )
  ctx.agents.get(sid).setIdle()
  assert.equal(evsAbort.at(-1).type, 'error')
  assert.equal(evsAbort.at(-1).code, 'turn_stopped')
  assert.equal(evsAbort.at(-1).dsh_start_seq, 13)
  assert.equal('dsh_end_seq' in evsAbort.at(-1), false, 'unended abort must NOT stamp dsh_end_seq')
  assert.equal('dsh_end_seq' in resAbort.data, false)

  // D. Direct /goal command stamps (dsh_created_at, dsh_start_seq, dsh_end_seq) without dsh_turn;
  //    and failing command before command/done omits dsh_end_seq.
  ctx.services.get('commands').execute = async (agent) => {
    await ctx.emit('session/event', agent.session, {
      type: 'command/run',
      seq: 14,
      data: { commandId: 'cmd-g1', name: 'goal', args: ' finish film' },
    })
    await ctx.emit('session/event', agent.session, {
      type: 'command/done',
      seq: 16,
      data: { commandId: 'cmd-g1', kind: 'success', text: 'Goal created' },
    })
    return { commandId: 'cmd-g1', result: { kind: 'success', text: 'Goal created' } }
  }
  const cmdEvs = []
  const cmdRes = await handlers.runTurn(
    { session_id: sid, message: '/goal finish film', command: { name: 'goal', args: 'finish film', source: 'host' } },
    (e) => cmdEvs.push(e),
  )
  assert.deepEqual(cmdEvs.at(-1), {
    type: 'done',
    message: 'Goal created',
    dsh_created_at: createdAt,
    dsh_start_seq: 14,
    dsh_end_seq: 16,
  })
  assert.deepEqual(cmdRes.data, {
    settled: true,
    dsh_created_at: createdAt,
    dsh_start_seq: 14,
    dsh_end_seq: 16,
  })

  ctx.services.get('commands').execute = async (agent) => {
    await ctx.emit('session/event', agent.session, {
      type: 'command/run',
      seq: 17,
      data: { commandId: 'cmd-crash', name: 'compact', args: '' },
    })
    throw new Error('command crashed mid-flight')
  }
  const cmdCrashEvs = []
  const cmdCrashRes = await handlers.runTurn(
    { session_id: sid, message: '/compact', command: { name: 'compact', args: '', source: 'host' } },
    (e) => cmdCrashEvs.push(e),
  )
  assert.equal(cmdCrashEvs.at(-1).dsh_start_seq, 17)
  assert.equal('dsh_end_seq' in cmdCrashEvs.at(-1), false)
  assert.equal('dsh_end_seq' in cmdCrashRes.data, false)

  // E. Observed host_turn standalone command & prompt keep wire frame seq (0, 1) untouched while stamping dsh_* seqs.
  const agent = ctx.agents.get(sid)
  hostFrames.length = 0
  await ctx.emit('session/event', agent.session, {
    type: 'command/run',
    seq: 20,
    data: { commandId: 'host-cmd-1', name: 'compact', args: '' },
  })
  await ctx.emit('session/event', agent.session, {
    type: 'command/done',
    seq: 22,
    data: { commandId: 'host-cmd-1', kind: 'success', text: 'Compacted' },
  })
  assert.equal(hostFrames.length, 2)
  assert.equal(hostFrames[0].seq, 0, 'top-level host_turn frame seq must remain 0-based stream seq')
  assert.equal(hostFrames[0].event.dsh_start_seq, 20)
  assert.equal(hostFrames[0].event.dsh_created_at, createdAt)
  assert.equal(hostFrames[1].seq, 1)
  assert.equal(hostFrames[1].event.dsh_start_seq, 20)
  assert.equal(hostFrames[1].event.dsh_end_seq, 22)

  // F. forkSession returns dsh_created_at and last_dsh_seq = childAgent.session.seq - 1.
  agent.session.seq = 23
  const forked = await handlers.forkSession({ session_id: sid })
  assert.equal(forked.ok, true)
  assert.equal(forked.data.dsh_created_at, 1766100099999)
  assert.equal(forked.data.last_dsh_seq, 22)

  // Empty forked session (seq === 0) reports last_dsh_seq === -1.
  agent.session.seq = 0
  const forkedEmpty = await handlers.forkSession({ session_id: sid })
  assert.equal(forkedEmpty.ok, true)
  assert.equal(forkedEmpty.data.last_dsh_seq, -1)
})

test('2. sync_session O(1) fast path, since_seq: 0 safety, strict live cut readEvents(fromSeq, obs.cursor + 1), not_found, and validation', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-sync-cut-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeSyncTestCtx(home)
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => handlers.dispose())

  const sid = 'as_' + 'b'.repeat(32)
  const createdAt = 1766100100000
  const baseEvents = [
    { type: 'command/run', seq: 0, time: 1000, data: { commandId: 'c0', name: 'goal', args: ' obj' } },
    { type: 'command/done', seq: 1, time: 1001, data: { commandId: 'c0', kind: 'success', text: 'Goal created' } },
    { type: 'turn/start', seq: 2, time: 1002, data: { turn: 1 } },
    { type: 'user/message', seq: 3, time: 1003, surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'goal', round: 1 } } },
    { type: 'assistant/message', seq: 4, time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: { content: 'done 1', source: { kind: 'model', model: 'deepseek-chat' } } } },
    { type: 'turn/end', seq: 5, time: 1005, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const agent = ctx.newAgent(sid, { createdAt, events: [...baseEvents], seq: baseEvents.length })
  handlers.sessions.remember(agent)

  // Validation checks
  assert.equal((await handlers.syncSession({ session_id: '' })).status, 400)
  assert.equal((await handlers.syncSession({ session_id: sid, since_seq: -2 })).status, 400)
  assert.equal((await handlers.syncSession({ session_id: sid, since_seq: '0' })).status, 400)
  assert.equal((await handlers.syncSession({ session_id: sid, expected_created_at: -1 })).status, 400)
  assert.equal((await handlers.syncSession({ session_id: sid, max_turns: 'ten' })).status, 400)

  // not_found returns exact schema
  const nf = await handlers.syncSession({ session_id: 'as_' + '0'.repeat(32) })
  assert.deepEqual(nf, {
    ok: true,
    status: 200,
    data: {
      status: 'not_found',
      session_id: 'as_' + '0'.repeat(32),
      dsh_created_at: null,
      cursor: -1,
      log_cursor: -1,
      epoch_reset: false,
      in_progress: false,
      active_turn_start_seq: null,
      truncated: false,
      skipped_turns: 0,
      turns: [],
    },
  })

  // O(1) fast path when since_seq === log_cursor (5): ZERO readEvents calls!
  ctx.readEventsCalls.length = 0
  const fast = await handlers.syncSession({ session_id: sid, since_seq: 5, expected_created_at: createdAt })
  assert.equal(fast.ok, true)
  assert.equal(ctx.readEventsCalls.length, 0, 'O(1) fast path must not invoke readEvents')
  assert.equal(ctx.observeCalls.at(-1).options.projectionMode, 'none')
  assert.deepEqual(fast.data, {
    status: 'up_to_date',
    session_id: sid,
    dsh_created_at: createdAt,
    cursor: 5,
    log_cursor: 5,
    epoch_reset: false,
    in_progress: false,
    active_turn_start_seq: null,
    truncated: false,
    skipped_turns: 0,
    turns: [],
  })

  // Live agent running -> O(1) fast path reports in_progress: true (#46.5).
  agent.setRunning()
  const fastBusy = await handlers.syncSession({ session_id: sid, since_seq: 5, expected_created_at: createdAt })
  assert.equal(fastBusy.data.status, 'up_to_date')
  assert.equal(fastBusy.data.in_progress, true)
  agent.setIdle()

  // since_seq: 0 (falsy!) must pass fromSeq = 1, NOT 0!
  // Because command c0 started at seq 0 and ended at seq 1, syncSession detects needsEarlierContext on seq 1
  // and falls back once to [0, 6) with minEndSeq = 1 so c0 is recovered instead of silently dropped!
  ctx.readEventsCalls.length = 0
  const fromZeroStraddle = await handlers.syncSession({ session_id: sid, since_seq: 0, expected_created_at: createdAt })
  assert.equal(fromZeroStraddle.ok, true)
  assert.deepEqual(ctx.readEventsCalls, [
    { sessionId: sid, fromSeq: 1, toSeqExclusive: 6 },
    { sessionId: sid, fromSeq: 0, toSeqExclusive: 6 },
  ])
  assert.equal(fromZeroStraddle.data.turns.length, 2, 'straddling command c0 (0..1) and turn 1 (2..5) must both be returned')
  assert.equal(fromZeroStraddle.data.turns[0].dsh_start_seq, 0)
  assert.equal(fromZeroStraddle.data.turns[0].dsh_end_seq, 1)
  assert.equal(fromZeroStraddle.data.turns[1].dsh_start_seq, 2)
  assert.equal(fromZeroStraddle.data.cursor, 5)
  assert.equal(fromZeroStraddle.data.skipped_turns, 0)

  // Non-straddling since_seq: 0 (seq 0 is standalone housekeeping) performs ONLY 1 read starting at fromSeq = 1!
  const sidZeroClean = 'as_' + '9'.repeat(32)
  const cleanZeroAgent = ctx.newAgent(sidZeroClean, {
    createdAt,
    events: [
      { type: 'session/title', seq: 0, data: { title: 'init' } },
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, surfaceOp: 'append', data: { role: 'user', content: 'after zero', source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 3, surfaceOp: 'append', data: { turn: 1, step: 1, message: { content: 'ok' } } },
      { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  })
  handlers.sessions.remember(cleanZeroAgent)
  ctx.readEventsCalls.length = 0
  const fromZeroClean = await handlers.syncSession({ session_id: sidZeroClean, since_seq: 0, expected_created_at: createdAt })
  assert.deepEqual(ctx.readEventsCalls, [{ sessionId: sidZeroClean, fromSeq: 1, toSeqExclusive: 5 }])
  assert.equal(fromZeroClean.data.turns.length, 1)
  assert.equal(fromZeroClean.data.turns[0].dsh_start_seq, 1)
  assert.equal(fromZeroClean.data.cursor, 4)

  // Strict live cut: append new events to live session AFTER obs.cursor was frozen!
  // Simulate live readonlyView advancing past obs.cursor = 5 before readEvents runs.
  const origObserve = ctx.services.get('sessionQuery').observeSession
  ctx.services.get('sessionQuery').observeSession = async (sessionId, options) => {
    const obs = await origObserve(sessionId, options)
    // Append Turn 2 directly to live backing events AFTER obs.cursor=5 was frozen!
    agent.session.events.push(
      { type: 'turn/start', seq: 6, data: { turn: 2 } },
      { type: 'user/message', seq: 7, surfaceOp: 'append', data: { role: 'user', content: 'after-cut', source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 8, surfaceOp: 'append', data: { turn: 2, step: 1, message: { content: 'leaked-past-cut' } } },
      { type: 'turn/end', seq: 9, data: { turn: 2, reason: { kind: 'completed' } } },
    )
    return obs
  }
  ctx.readEventsCalls.length = 0
  const cutRes = await handlers.syncSession({ session_id: sid, since_seq: null, expected_created_at: createdAt })
  assert.deepEqual(ctx.readEventsCalls, [{ sessionId: sid, fromSeq: 0, toSeqExclusive: 6 }])
  assert.equal(cutRes.data.log_cursor, 5)
  assert.equal(cutRes.data.cursor, 5)
  assert.equal(cutRes.data.turns.length, 2, 'must NOT include seq 6..9 appended past obs.cursor')
  assert.equal(cutRes.data.turns.some((turn) => turn.answer === 'leaked-past-cut'), false)

  // Every single observation MUST have been disposed in finally!
  assert.ok(ctx.disposedObservations.length > 0)
  assert.ok(ctx.disposedObservations.every((item) => item.disposed === true))
})

test('3. surfaceOp: replace immunity (/compact + toolResultPruner) & expanded synthetic user filters', () => {
  const events = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', content: 'todo reminder', source: { kind: 'todo-reminder' } } },
    { type: 'user/message', seq: 2, surfaceOp: 'append', data: { role: 'user', content: 'model sel', source: { kind: 'model-selection' } } },
    { type: 'user/message', seq: 3, surfaceOp: 'append', data: { role: 'user', content: 'relay', source: { kind: 'custom', form: 'relay' } } },
    { type: 'user/message', seq: 4, surfaceOp: 'append', data: { role: 'user', content: 'recall', source: { kind: 'custom', form: 'recall' } } },
    { type: 'user/message', seq: 5, surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '调整第一个镜头' }], source: { kind: 'user', rpcId: 'desktop-1' } } },
    {
      type: 'assistant/message',
      seq: 6,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          source: { kind: 'model', model: 'deepseek-reasoner' },
          content: [
            { type: 'text', text: '先读一下上下文' },
            { type: 'tool-call', id: 'c1', name: 'studio_read_context', arguments: '{}' },
          ],
        },
      },
    },
    { type: 'tool/call', seq: 7, data: { turn: 1, step: 1, callId: 'c1', name: 'studio_read_context', arguments: '{}' } },
    {
      type: 'tool/result',
      seq: 8,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: JSON.stringify({ summary: 'Loaded 4 shots' }) }] },
      },
    },
    // toolResultPruner runs inside the open turn and appends a surfaceOp: replace tool/result!
    { type: 'compaction/prune', seq: 9, data: {} },
    {
      type: 'tool/result',
      seq: 10,
      surfaceOp: { op: 'replace', startSeq: 8, endSeq: 8 },
      data: {
        turn: 1,
        step: 1,
        message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: '[pruned output]' }] },
      },
    },
    // Replaced assistant/message must also be ignored.
    {
      type: 'assistant/message',
      seq: 11,
      surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 },
      data: { turn: 1, step: 1, message: { content: 'REPLACED MUST NOT APPEAR' } },
    },
    {
      type: 'assistant/message',
      seq: 12,
      surfaceOp: 'append',
      data: { turn: 1, step: 2, message: { content: '已完成镜头调整。' } },
    },
    { type: 'turn/end', seq: 13, data: { turn: 1, reason: { kind: 'completed' } } },
    // /compact appends compact-checkpoint with surfaceOp: replace between turns
    { type: 'compaction/start', seq: 14, data: {} },
    {
      type: 'user/message',
      seq: 15,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 13 },
      data: { role: 'user', content: 'Compacted summary...', source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' } },
    },
    { type: 'compaction/end', seq: 16, data: {} },
  ]

  const res = projectEventsToTurns(events, { header: { createdAt: 1766100000000 }, isLive: false })
  assert.equal(res.turns.length, 1)
  assert.equal(res.cursor, 16)
  const turn = res.turns[0]
  assert.equal(turn.user, '调整第一个镜头')
  assert.equal(turn.origin, 'host')
  assert.equal(turn.model, 'deepseek-reasoner')
  assert.equal(turn.answer, '已完成镜头调整。')
  assert.deepEqual(turn.tools, [{ call_id: 'c1', name: 'studio_read_context', ok: true }])
  const toolBlocks = turn.blocks.filter((b) => b.type === 'tool')
  assert.equal(toolBlocks.length, 1)
  assert.equal(toolBlocks[0].summary, 'Loaded 4 shots', 'pruned replacement must not overwrite or duplicate tool result')
  assert.equal(turn.blocks.some((b) => b.text?.includes('REPLACED MUST NOT APPEAR')), false)
})

test('4. Cold interrupted + TOOL_NOT_STARTED recovery, all 7 TurnEndReason kinds, zero-activity turn skipping, and session/end-seed cleanup', () => {
  const header = { createdAt: 1766100200000 }
  const events = [
    // Stale pre-crash command before session/end-seed must be cleared.
    { type: 'command/run', seq: 0, data: { commandId: 'stale-cmd', name: 'compact', args: '' } },
    { type: 'session/end-seed', seq: 1, data: {} },

    // Turn 1: cold crash with assistant/message tool-call + NO tool/call + synthetic TOOL_NOT_STARTED tool/result + interrupted!
    { type: 'turn/start', seq: 2, time: 2000, data: { turn: 1 } },
    { type: 'user/message', seq: 3, surfaceOp: 'append', data: { role: 'user', content: '修一下镜头', source: { kind: 'user', rpcId: 'a'.repeat(32) } } },
    {
      type: 'assistant/message',
      seq: 4,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          source: { kind: 'model', model: 'deepseek-reasoner' },
          content: [
            { type: 'text', text: '正在修改镜头参数…' },
            { type: 'tool-call', id: 'tc-not-started', name: 'studio_edit_workflow', arguments: '{"op":"patch","secret":"must-not-leak"}' },
          ],
        },
      },
    },
    { type: 'approval/asked', seq: 5, data: { id: 'appr-1', toolName: 'bash', reason: 'Run check' } },
    {
      type: 'tool/result',
      seq: 6,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: { toolCallId: 'tc-not-started', isError: true, content: [{ type: 'text', text: 'Tool did not start' }] },
        error: { code: 'TOOL_NOT_STARTED', message: 'Tool did not start before host exit' },
      },
    },
    { type: 'turn/end', seq: 7, time: 2007, data: { turn: 1, reason: { kind: 'interrupted' } } },

    // Zero-activity turn (e.g. stale goal-round-driver pre-step rejection) must be skipped cleanly!
    { type: 'turn/start', seq: 8, data: { turn: 2 } },
    { type: 'user/message', seq: 9, surfaceOp: 'append', data: { role: 'user', content: '<runtime/>', source: { kind: 'runtime-context' } } },
    { type: 'turn/end', seq: 10, data: { turn: 2, reason: { kind: 'completed' } } },

    // Remaining TurnEndReason kinds: max-tokens, aborted(timeout), aborted(user), forked, blocked, error
    { type: 'turn/start', seq: 11, data: { turn: 3 } },
    { type: 'user/message', seq: 12, surfaceOp: 'append', data: { role: 'user', content: 't3', source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 13, surfaceOp: 'append', data: { turn: 3, step: 1, message: { content: 'max tokens output' } } },
    { type: 'turn/end', seq: 14, data: { turn: 3, reason: { kind: 'max-tokens' } } },

    { type: 'turn/start', seq: 15, data: { turn: 4 } },
    { type: 'user/message', seq: 16, surfaceOp: 'append', data: { role: 'user', content: 't4', source: { kind: 'user' } } },
    { type: 'turn/end', seq: 17, data: { turn: 4, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'colabreel-turn-timeout' } } } },

    { type: 'turn/start', seq: 18, data: { turn: 5 } },
    { type: 'user/message', seq: 19, surfaceOp: 'append', data: { role: 'user', content: 't5', source: { kind: 'user' } } },
    { type: 'turn/end', seq: 20, data: { turn: 5, reason: { kind: 'aborted', reason: { kind: 'user' } } } },

    { type: 'turn/start', seq: 21, data: { turn: 6 } },
    { type: 'user/message', seq: 22, surfaceOp: 'append', data: { role: 'user', content: 't6', source: { kind: 'user' } } },
    { type: 'turn/end', seq: 23, data: { turn: 6, reason: { kind: 'forked' } } },

    { type: 'turn/start', seq: 24, data: { turn: 7 } },
    { type: 'user/message', seq: 25, surfaceOp: 'append', data: { role: 'user', content: 't7', source: { kind: 'user' } } },
    { type: 'turn/end', seq: 26, data: { turn: 7, reason: { kind: 'blocked' } } },

    { type: 'turn/start', seq: 27, data: { turn: 8 } },
    { type: 'user/message', seq: 28, surfaceOp: 'append', data: { role: 'user', content: 't8', source: { kind: 'user' } } },
    { type: 'turn/end', seq: 29, data: { turn: 8, reason: { kind: 'error', error: { message: 'Upstream 429' } } } },

    // Unmatched tail command on cold (!isLive) log must be ignored (never wedges cursor!).
    { type: 'command/run', seq: 30, data: { commandId: 'tail-orphan', name: 'goal', args: 'x' } },
  ]

  const res = projectEventsToTurns(events, { header, isLive: false, isArchived: false })
  assert.equal(res.cursor, 30, 'cold read must advance cursor past interrupted closers and orphan command')
  assert.equal(res.hasOpenLogUnit, false)
  assert.equal(res.turns.length, 7, 'zero-activity turn 2 must be skipped')

  const [t1, t3, t4, t5, t6, t7, t8] = res.turns
  // Turn 1: interrupted + recovered TOOL_NOT_STARTED + flushed approval
  assert.equal(t1.state, 'error')
  assert.equal(t1.error_code, 'host_disconnected')
  assert.equal(t1.error_reason, 'mid_turn_disconnect')
  assert.equal(t1.turn_end_reason, 'interrupted')
  assert.equal(t1.rpc_id, 'a'.repeat(32))
  assert.equal(t1.origin, 'studio')
  assert.deepEqual(t1.tools, [{ call_id: 'tc-not-started', name: 'studio_edit_workflow', op: 'patch', ok: false }])
  const crashedToolBlock = t1.blocks.find((b) => b.type === 'tool' && b.call_id === 'tc-not-started')
  assert.ok(crashedToolBlock, 'TOOL_NOT_STARTED result must be recovered from assistantToolCalls')
  assert.equal(crashedToolBlock.op, 'patch')
  assert.equal(crashedToolBlock.ok, false)
  assert.equal(crashedToolBlock.error, 'Tool did not start before host exit')
  assert.equal('args' in crashedToolBlock, false)
  assert.equal(JSON.stringify(t1).includes('must-not-leak'), false)
  assert.ok(t1.blocks.some((b) => b.type === 'text' && b.text === '正在修改镜头参数…'))
  assert.ok(t1.blocks.some((b) => b.type === 'host_approval' && b.state === 'resolved' && b.summary === 'Run check'))

  // max-tokens -> done
  assert.equal(t3.state, 'done')
  assert.equal(t3.turn_end_reason, 'max-tokens')
  assert.equal(t3.answer, 'max tokens output')

  // aborted hook timeout -> error/turn_timeout
  assert.equal(t4.state, 'error')
  assert.equal(t4.error_code, 'turn_timeout')

  // aborted user -> stopped/turn_stopped
  assert.equal(t5.state, 'stopped')
  assert.equal(t5.error_code, 'turn_stopped')

  // forked -> stopped/turn_stopped
  assert.equal(t6.state, 'stopped')
  assert.equal(t6.error_code, 'turn_stopped')

  // blocked (unarchived) -> error/model_error + session_blocked
  assert.equal(t7.state, 'error')
  assert.equal(t7.error_code, 'model_error')
  assert.equal(t7.error_reason, 'session_blocked')

  // error -> error/model_error + error message
  assert.equal(t8.state, 'error')
  assert.equal(t8.error_code, 'model_error')
  assert.equal(t8.answer, 'Upstream 429')

  // blocked (archived) -> session_archived
  const archivedRes = projectEventsToTurns(events.slice(24, 27), {
    header,
    isLive: false,
    isArchived: true,
    baselineCursor: 23,
  })
  assert.equal(archivedRes.turns[0].error_code, 'model_error')
  assert.equal(archivedRes.turns[0].error_reason, 'session_archived')
})

test('5. Legacy /goal bootstrap trace (Turn 0 + Round 1 + open Round 2) & straddling span pullback', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-sync-goal-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeSyncTestCtx(home)
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => handlers.dispose())

  const sid = 'as_' + 'c'.repeat(32)
  const createdAt = 1766100300000
  const log = [
    { type: 'command/run', seq: 0, time: 100, data: { commandId: 'cmd-g-1', name: 'goal', args: ' 赛博雨夜短片', source: { kind: 'user' } } },
    { type: 'goal/change', seq: 1, time: 101, data: { operation: 'create' } },
    { type: 'command/done', seq: 2, time: 102, data: { commandId: 'cmd-g-1', kind: 'success', text: 'Goal created\nRounds: 0/256' } },
    { type: 'agent/inbox/spliced', seq: 3, time: 103, data: {} },
    { type: 'turn/start', seq: 4, time: 104, data: { turn: 1 } },
    { type: 'user/message', seq: 5, time: 105, surfaceOp: 'append', data: { role: 'user', content: '<goal_round/>', source: { kind: 'goal', goalId: 'g1', round: 1 } } },
    { type: 'user/message', seq: 6, time: 106, surfaceOp: 'append', data: { role: 'user', content: '<rt/>', source: { kind: 'runtime-context' } } },
    { type: 'assistant/message', seq: 7, time: 107, surfaceOp: 'append', data: { turn: 1, step: 1, message: { source: { kind: 'model', model: 'deepseek-reasoner' }, content: [{ type: 'text', text: '第 1 轮完成' }] } } },
    { type: 'turn/end', seq: 8, time: 108, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 9, time: 109, data: { title: '赛博雨夜短片' } },
    // Open Round 2 (in progress!)
    { type: 'turn/start', seq: 10, time: 110, data: { turn: 2 } },
    { type: 'user/message', seq: 11, time: 111, surfaceOp: 'append', data: { role: 'user', content: '<goal_round/>', source: { kind: 'goal', goalId: 'g1', round: 2 } } },
    { type: 'assistant/message', seq: 12, time: 112, surfaceOp: 'append', data: { turn: 2, step: 1, message: { content: '第 2 轮进行中…' } } },
  ]
  const agent = ctx.newAgent(sid, { createdAt, events: log })
  handlers.sessions.remember(agent)

  // Sync #1: returns Turn 0 (command) + Round 1 (turn), excludes open Round 2, cursor strictly < active_turn_start_seq (10)!
  const s1 = await handlers.syncSession({ session_id: sid, since_seq: null, expected_created_at: null, max_turns: 60 })
  assert.equal(s1.ok, true)
  assert.equal(s1.data.status, 'synced')
  assert.equal(s1.data.cursor, 8)
  assert.equal(s1.data.log_cursor, 12)
  assert.equal(s1.data.in_progress, true)
  assert.equal(s1.data.active_turn_start_seq, 10)
  assert.ok(s1.data.cursor < s1.data.active_turn_start_seq)
  assert.equal(s1.data.turns.length, 2)
  assert.equal(s1.data.turns[0].kind, 'command')
  assert.deepEqual(s1.data.turns[0].command, { name: 'goal', args: '赛博雨夜短片', source: 'command' })
  assert.equal(s1.data.turns[0].user, '/goal 赛博雨夜短片')
  assert.equal(s1.data.turns[0].dsh_start_seq, 0)
  assert.equal(s1.data.turns[0].dsh_end_seq, 2)
  assert.equal(s1.data.turns[1].kind, 'turn')
  assert.equal(s1.data.turns[1].origin, 'goal')
  assert.equal(s1.data.turns[1].user, '继续执行目标')
  assert.equal(s1.data.turns[1].answer, '第 1 轮完成')
  assert.equal(s1.data.turns[1].dsh_start_seq, 4)
  assert.equal(s1.data.turns[1].dsh_end_seq, 8)

  // Sync #2 while Round 2 is still open: cursor stays at 8 (< 10), zero duplicate turns!
  const s2 = await handlers.syncSession({ session_id: sid, since_seq: 8, expected_created_at: createdAt })
  assert.equal(s2.data.turns.length, 0)
  assert.equal(s2.data.cursor, 8)
  assert.equal(s2.data.in_progress, true)
  assert.equal(s2.data.active_turn_start_seq, 10)

  // Round 2 finishes + trailing housekeeping event
  log.push(
    { type: 'turn/end', seq: 13, time: 113, data: { turn: 2, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 14, time: 114, data: { title: '赛博雨夜短片（完成）' } },
  )
  const s3 = await handlers.syncSession({ session_id: sid, since_seq: 8, expected_created_at: createdAt })
  assert.equal(s3.data.turns.length, 1)
  assert.equal(s3.data.turns[0].dsh_start_seq, 10)
  assert.equal(s3.data.turns[0].dsh_end_seq, 13)
  assert.equal(s3.data.turns[0].answer, '第 2 轮进行中…')
  assert.equal(s3.data.cursor, 14, 'must advance past trailing session/title so next sync is O(1) up_to_date')
  assert.equal(s3.data.in_progress, false)
  assert.equal(s3.data.active_turn_start_seq, null)

  // Straddling span pullback: completed command (3..6) straddling open turn (5..) pulls active_turn_start_seq back to 3!
  const straddleEvents = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', content: 'first', source: { kind: 'user' } } },
    { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'command/run', seq: 3, data: { commandId: 'cmd-straddle', name: 'goal', args: 'run' } },
    { type: 'goal/change', seq: 4, data: {} },
    { type: 'turn/start', seq: 5, data: { turn: 2 } },
    { type: 'command/done', seq: 6, data: { commandId: 'cmd-straddle', kind: 'success', text: 'Goal created' } },
    { type: 'user/message', seq: 7, surfaceOp: 'append', data: { role: 'user', content: 'open round', source: { kind: 'goal' } } },
  ]
  const straddle = projectEventsToTurns(straddleEvents, { header: { createdAt }, isLive: true })
  assert.equal(straddle.hasOpenLogUnit, true)
  assert.equal(straddle.active_turn_start_seq, 3, 'must pull back across straddling command 3..6')
  assert.equal(straddle.turns.length, 1)
  assert.equal(straddle.turns[0].dsh_end_seq, 2)
  assert.equal(straddle.cursor, 2)
})

test('6. epoch_reset on createdAt mismatch and since_seq > log_cursor', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-sync-epoch-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeSyncTestCtx(home)
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => handlers.dispose())

  const sid = 'as_' + 'd'.repeat(32)
  const newCreatedAt = 1766200000000
  const agent = ctx.newAgent(sid, {
    createdAt: newCreatedAt,
    events: [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', content: 'fresh epoch', source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, surfaceOp: 'append', data: { turn: 1, step: 1, message: { content: 'fresh reply' } } },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  })
  handlers.sessions.remember(agent)

  // A. expected_created_at mismatch resets fromSeq to 0
  const r1 = await handlers.syncSession({
    session_id: sid,
    since_seq: 100,
    expected_created_at: 1766100000000,
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.data.status, 'synced')
  assert.equal(r1.data.epoch_reset, true)
  assert.equal(r1.data.dsh_created_at, newCreatedAt)
  assert.equal(r1.data.cursor, 3)
  assert.equal(r1.data.turns.length, 1)
  assert.equal(r1.data.turns[0].answer, 'fresh reply')

  // B. expected_created_at null + since_seq > log_cursor triggers epoch_reset too
  const r2 = await handlers.syncSession({
    session_id: sid,
    since_seq: 50,
    expected_created_at: null,
  })
  assert.equal(r2.data.epoch_reset, true)
  assert.equal(r2.data.cursor, 3)
  assert.equal(r2.data.turns.length, 1)

  // C. Same createdAt + since_seq > log_cursor (e.g. unflushed crash / log shrinkage) MUST also trigger epoch_reset!
  const r3 = await handlers.syncSession({
    session_id: sid,
    since_seq: 50,
    expected_created_at: newCreatedAt,
  })
  assert.equal(r3.ok, true)
  assert.equal(r3.data.status, 'synced')
  assert.equal(r3.data.epoch_reset, true)
  assert.equal(r3.data.dsh_created_at, newCreatedAt)
  assert.equal(r3.data.cursor, 3)
  assert.equal(r3.data.turns.length, 1)
  assert.equal(r3.data.turns[0].answer, 'fresh reply')
})

test('7. Truncation (max_turns <= 60 + skipped_turns), 512 KiB aggregate byte cap, and per-turn field caps', () => {
  // A. 75 completed turns -> maxTurns clamped to 60, skipped_turns = 15, truncated = true
  const manyEvents = []
  let seq = 0
  for (let tIdx = 1; tIdx <= 75; tIdx += 1) {
    manyEvents.push({ type: 'turn/start', seq: seq++, data: { turn: tIdx } })
    manyEvents.push({ type: 'user/message', seq: seq++, surfaceOp: 'append', data: { role: 'user', content: `Q${tIdx}`, source: { kind: 'user' } } })
    manyEvents.push({ type: 'assistant/message', seq: seq++, surfaceOp: 'append', data: { turn: tIdx, step: 1, message: { content: `A${tIdx}` } } })
    manyEvents.push({ type: 'turn/end', seq: seq++, data: { turn: tIdx, reason: { kind: 'completed' } } })
  }
  const tail60 = projectEventsToTurns(manyEvents, { header: { createdAt: 1000 }, maxTurns: 100 })
  assert.equal(tail60.turns.length, 60)
  assert.equal(tail60.skipped_turns, 15)
  assert.equal(tail60.truncated, true)
  assert.equal(tail60.turns[0].user, 'Q16')
  assert.equal(tail60.turns.at(-1).user, 'Q75')

  // B. Aggregate 512 KiB byte cap drops from oldest end, increments skipped_turns, keeps newest >= 1 turn!
  const bigEvents = []
  seq = 0
  const bigText = 'X'.repeat(30_000) // ~30 KiB answer + ~16 KiB text block = ~46 KiB/turn -> 20 turns > 900 KiB
  for (let tIdx = 1; tIdx <= 20; tIdx += 1) {
    bigEvents.push({ type: 'turn/start', seq: seq++, data: { turn: tIdx } })
    bigEvents.push({ type: 'user/message', seq: seq++, surfaceOp: 'append', data: { role: 'user', content: `BigQ${tIdx}`, source: { kind: 'user' } } })
    bigEvents.push({ type: 'assistant/message', seq: seq++, surfaceOp: 'append', data: { turn: tIdx, step: 1, message: { content: `${tIdx}:${bigText}` } } })
    bigEvents.push({ type: 'turn/end', seq: seq++, data: { turn: tIdx, reason: { kind: 'completed' } } })
  }
  const capped = projectEventsToTurns(bigEvents, { header: { createdAt: 1000 }, maxTurns: 60 })
  assert.equal(capped.truncated, true)
  assert.ok(capped.skipped_turns > 0)
  assert.equal(capped.turns.length + capped.skipped_turns, 20)
  assert.equal(capped.turns.at(-1).user, 'BigQ20', 'newest turn must be preserved')
  assert.ok(Buffer.byteLength(JSON.stringify(capped.turns), 'utf8') <= 512 * 1024)

  // Even if 1 single turn exceeds a tiny maxBytes budget, always keep >= 1 newest turn!
  const keepOne = projectEventsToTurns(bigEvents.slice(-4), { header: { createdAt: 1000 }, maxBytes: 100 })
  assert.equal(keepOne.turns.length, 1)
  assert.equal(keepOne.turns[0].user, 'BigQ20')

  // C. Per-turn field caps (user <= 4000, answer <= 32000, blocks <= 64 tail-preserving, tools <= 64, text <= 16000, thinking <= 8000, summary/error <= 240, plan <= 64)
  const capEvents = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', content: 'U'.repeat(6000), source: { kind: 'user' } } },
    {
      type: 'todo/write',
      seq: 2,
      data: { todos: Array.from({ length: 80 }, (_, idx) => ({ id: `id-${idx}`, content: `Task ${idx}`, status: 'pending' })) },
    },
  ]
  let cSeq = 3
  for (let i = 0; i < 70; i += 1) {
    capEvents.push({ type: 'tool/call', seq: cSeq++, data: { turn: 1, step: 1, callId: `tc-${i}`, name: 'studio_read_context', arguments: { op: 'read', huge: 'Z'.repeat(5000) } } })
    capEvents.push({
      type: 'tool/result',
      seq: cSeq++,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: { toolCallId: `tc-${i}`, isError: i === 69, content: [{ type: 'text', text: 'S'.repeat(600) }] },
        ...(i === 69 ? { error: { message: 'E'.repeat(500) } } : {}),
      },
    })
  }
  capEvents.push({
    type: 'assistant/message',
    seq: cSeq++,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 2,
      message: {
        content: [
          { type: 'thinking', text: 'T'.repeat(10_000) },
          { type: 'text', text: 'F'.repeat(40_000) },
        ],
      },
    },
  })
  capEvents.push({ type: 'turn/end', seq: cSeq++, data: { turn: 1, reason: { kind: 'completed' } } })

  const capProj = projectEventsToTurns(capEvents, { header: { createdAt: 1000 } })
  const ct = capProj.turns[0]
  assert.equal(ct.user.length, 4000)
  assert.equal(ct.answer.length, 32000)
  assert.equal(ct.tools.length, 64)
  assert.equal(ct.blocks.length, 64)
  assert.equal(ct.blocks.at(-1).type, 'text', 'tail-preserving cap must preserve final text block')
  assert.equal(ct.blocks.at(-1).text.length, 16000)
  const thinkingBlock = ct.blocks.find((b) => b.type === 'thinking')
  assert.ok(thinkingBlock)
  assert.equal(thinkingBlock.text.length, 8000)
  const errToolBlock = ct.blocks.find((b) => b.type === 'tool' && b.call_id === 'tc-69')
  assert.ok(errToolBlock.error.length <= 240)
  const okToolBlock = ct.blocks.find((b) => b.type === 'tool' && b.call_id === 'tc-68')
  assert.ok(okToolBlock.summary.length <= 240)

  // Verify plan <= 64 directly on a small turn
  const planProj = projectEventsToTurns([
    capEvents[0],
    { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', content: 'plan', source: { kind: 'user' } } },
    capEvents[2],
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ], { header: { createdAt: 1000 } })
  assert.equal(planProj.turns[0].blocks[0].type, 'plan')
  assert.equal(planProj.turns[0].blocks[0].items.length, 64)
})

test('8. Studio prompt wrapper stripping (modern, legacy skill_content, prior JSON, skill command, prompt-writing) & studio_* tool privacy', () => {
  // 1. Modern context_note + prior history JSON
  const modernWrapped = '[当前界面上下文] 工作区=workflow，运行=run_123\n护栏：仅编辑当前运行\n\n本编辑器先前的对话记录：\n[{"user":"u1","answer":"a1"}]\n用户当前请求：\n把第二个镜头改成特写'
  const rModern = stripStudioPromptWrapper(modernWrapped, { kind: 'user', rpcId: 'a'.repeat(32) })
  assert.deepEqual(rModern, { text: '把第二个镜头改成特写', command: null, isStudio: true })

  // 2. Legacy <skill_content name="colabreel-workbench">...</skill_content>\n\n (both double-\n and single-\n!)
  const legacyWrapped = '[当前界面上下文] 工作区=workflow，运行=run_old\n\n<skill_content name="colabreel-workbench">\n# Skill\n\nSection with blank lines\n</skill_content>\n\n重新润色分镜 3'
  const rLegacy = stripStudioPromptWrapper(legacyWrapped, { kind: 'user' })
  assert.deepEqual(rLegacy, { text: '重新润色分镜 3', command: null, isStudio: true })

  const legacySingleNl = '[当前界面上下文] 工作区=workflow\n<skill_content name="colabreel-workbench">\n# Skill\n</skill_content>\n单换行旧格式请求'
  const rLegacySingleNl = stripStudioPromptWrapper(legacySingleNl, { kind: 'user' })
  assert.deepEqual(rLegacySingleNl, { text: '单换行旧格式请求', command: null, isStudio: true })

  // 2b. Bare prior history wrapper without context_note or Studio rpcId
  const barePrior = '本编辑器先前的对话记录：\n[{"user":"u1","answer":"a1"}]\n用户当前请求：\n继续完善第 4 镜头'
  const rBarePrior = stripStudioPromptWrapper(barePrior, { kind: 'user' })
  assert.deepEqual(rBarePrior, { text: '继续完善第 4 镜头', command: null, isStudio: true })

  // 3. Skill command with args + skill body + resourceBase path
  const skillWithArgs = '[当前界面上下文] 工作区=composer\n\n# H3 Writing\n\nRules...\n\n技能资源目录：/abs/skills/h3\n\n请使用技能 h3-prompt-writing 处理以下请求：\n赛博朋克雨夜镜头'
  const rSkillArgs = stripStudioPromptWrapper(skillWithArgs, { kind: 'user', rpcId: 'turn_123456' })
  assert.deepEqual(rSkillArgs, {
    text: '/h3-prompt-writing 赛博朋克雨夜镜头',
    command: { name: 'h3-prompt-writing', args: '赛博朋克雨夜镜头', source: 'skill' },
    isStudio: true,
  })

  // 4. Skill command without args
  const skillNoArgs = '[当前界面上下文] 工作区=composer\n\n# Image Skill\n\n请按技能 image-prompt-writing 执行。'
  const rSkillNoArgs = stripStudioPromptWrapper(skillNoArgs, { kind: 'user', rpcId: 'b'.repeat(32) })
  assert.deepEqual(rSkillNoArgs, {
    text: '/image-prompt-writing',
    command: { name: 'image-prompt-writing', args: '', source: 'skill' },
    isStudio: true,
  })

  // 5. Prompt-writing turn trims trailing \n\n写作要求\n...
  const promptWriting = '[当前界面上下文] 当前是提示词写作回合。使用随消息提供的素材和要求直接回复成稿。\n\n一段雨夜追逐戏提示词\n\n写作要求\n不要输出解释，只输出成稿。'
  const rPromptWriting = stripStudioPromptWrapper(promptWriting, { kind: 'user', rpcId: 'c'.repeat(32) })
  assert.deepEqual(rPromptWriting, { text: '一段雨夜追逐戏提示词', command: null, isStudio: true })

  // 6. Desktop non-Studio prompt is NOT stripped
  const desktopEv = {
    type: 'user/message',
    surfaceOp: 'append',
    data: {
      role: 'user',
      content: '请使用技能 h3-prompt-writing 处理以下请求：\n普通桌面用户输入',
      source: { kind: 'user', rpcId: 'desktop-rpc-99' },
    },
  }
  const cDesktop = classifyUserMessage(desktopEv, { stripStudioPrefix: true })
  assert.equal(cDesktop.origin, 'host')
  assert.equal(cDesktop.user, '请使用技能 h3-prompt-writing 处理以下请求：\n普通桌面用户输入')
  assert.equal(cDesktop.command, undefined)

  // 7. studio_* tools included in projected turn WITHOUT raw args, raw tool/result blobs, or base64 images (including embedded data URIs)!
  const fakeBase64 = 'data:image/png;base64,' + 'A'.repeat(2000)
  const toolEvents = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 1,
      surfaceOp: 'append',
      data: { role: 'user', content: modernWrapped, source: { kind: 'user', rpcId: 'd'.repeat(32) } },
    },
    {
      type: 'tool/call',
      seq: 2,
      data: {
        turn: 1,
        step: 1,
        callId: 'st-1',
        name: 'studio_edit_workflow',
        arguments: { op: 'replace_steps', secret_token: 'sk-live-secret', huge_payload: 'B'.repeat(4000) },
      },
    },
    {
      type: 'tool/result',
      seq: 3,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          toolCallId: 'st-1',
          isError: false,
          content: [
            { type: 'image', mediaType: 'image/png', data: 'RAW_BASE64_IMAGE_SHOULD_NOT_APPEAR' },
            { type: 'text', text: JSON.stringify({ summary: 'Updated 2 shots', raw_blob: 'HUGE_RAW_BLOB', preview: fakeBase64 }) },
          ],
        },
      },
    },
    {
      type: 'tool/call',
      seq: 4,
      data: {
        turn: 1,
        step: 1,
        callId: 'st-2',
        name: 'studio_rewrite_prompt',
        arguments: { instruction: 'make cinematic' },
      },
    },
    {
      type: 'tool/result',
      seq: 5,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          toolCallId: 'st-2',
          isError: false,
          content: [{ type: 'text', text: fakeBase64 }],
        },
      },
    },
    {
      type: 'tool/call',
      seq: 6,
      data: { turn: 1, step: 1, callId: 'st-3', name: 'studio_read_media', arguments: {} },
    },
    {
      type: 'tool/result',
      seq: 7,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          toolCallId: 'st-3',
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ preview: fakeBase64, ok: true }) }],
        },
      },
    },
    {
      type: 'tool/call',
      seq: 8,
      data: { turn: 1, step: 1, callId: 'st-4', name: 'studio_edit_media', arguments: {} },
    },
    {
      type: 'tool/result',
      seq: 9,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          toolCallId: 'st-4',
          isError: true,
          content: [{ type: 'text', text: `Failed frame ${fakeBase64}` }],
        },
        error: { message: `Decode failed for ${fakeBase64}` },
      },
    },
    { type: 'assistant/message', seq: 10, surfaceOp: 'append', data: { turn: 1, step: 2, message: { content: '已更新。' } } },
    { type: 'turn/end', seq: 11, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const proj = projectEventsToTurns(toolEvents, { header: { createdAt: 1000 } })
  const turn = proj.turns[0]
  assert.equal(turn.origin, 'studio')
  assert.equal(turn.user, '把第二个镜头改成特写')
  assert.deepEqual(turn.tools, [
    { call_id: 'st-1', name: 'studio_edit_workflow', op: 'replace_steps', ok: true },
    { call_id: 'st-2', name: 'studio_rewrite_prompt', ok: true },
    { call_id: 'st-3', name: 'studio_read_media', ok: true },
    { call_id: 'st-4', name: 'studio_edit_media', ok: false },
  ])
  const serialized = JSON.stringify(turn)
  assert.equal(serialized.includes('sk-live-secret'), false)
  assert.equal(serialized.includes('HUGE_RAW_BLOB'), false)
  assert.equal(serialized.includes('RAW_BASE64_IMAGE_SHOULD_NOT_APPEAR'), false)
  assert.equal(serialized.includes('data:image/png;base64'), false)
  assert.equal(serialized.includes('A'.repeat(40)), false, 'embedded base64 payload must be scrubbed from JSON summary and error')
  const st1Block = turn.blocks.find((b) => b.type === 'tool' && b.call_id === 'st-1')
  assert.equal(st1Block.op, 'replace_steps')
  assert.equal(st1Block.summary, 'Updated 2 shots')
  assert.equal('args' in st1Block, false)
  const st4Block = turn.blocks.find((b) => b.type === 'tool' && b.call_id === 'st-4')
  assert.equal(st4Block.error, 'Decode failed for [image]')
})

test('9. Ownership enforcement (403 on foreign DSH sessions, legacy colabreel preset allowed) and end-to-end WebSocket op: sync_session', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-sync-sec-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeSyncTestCtx(home)
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => handlers.dispose())

  // A. Foreign DSH session (both live and cold) MUST be rejected with 403 and leak ZERO header/cursor/events!
  ctx.newAgent('native-private-chat', {
    createdAt: 1766100999999,
    events: [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', content: 'private secret', source: { kind: 'user' } } },
      { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  })
  ctx.readEventsCalls.length = 0
  const deniedLive = await handlers.syncSession({ session_id: 'native-private-chat' })
  assert.equal(deniedLive.ok, false)
  assert.equal(deniedLive.status, 403)
  assert.equal(deniedLive.code, 'invalid_argument')
  assert.equal(deniedLive.data, undefined)
  assert.equal(ctx.readEventsCalls.length, 0, 'unauthorized sync must never call readEvents')

  // B. Deleted & recreated session reusing a legacy wr_* ID with non-legacy preset & different createdAt -> 403!
  const reusedId = 'wr_reused_01'
  const oldAgent = ctx.newAgent(reusedId, { preset: 'standard', createdAt: 1000 })
  handlers.sessions.remember(oldAgent)
  ctx.agents.delete(reusedId)
  ctx.persistedSessions.set(reusedId, {
    header: { id: reusedId, createdAt: 2000, agentPreset: 'standard' },
    events: [{ type: 'turn/start', seq: 0, data: { turn: 1 } }],
  })
  const deniedReused = await handlers.syncSession({ session_id: reusedId })
  assert.equal(deniedReused.ok, false)
  assert.equal(deniedReused.status, 403)

  // C. Authentic pre-migration legacy Studio session (`wr_*` + `agentPreset: 'colabreel'`) IS observable via canManage fallback!
  const legacyId = 'wr_legacy_01'
  ctx.persistedSessions.set(legacyId, {
    header: { id: legacyId, createdAt: 1766000000000, agentPreset: 'colabreel' },
    events: [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', content: '旧会话消息', source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, surfaceOp: 'append', data: { turn: 1, step: 1, message: { content: '旧会话回复' } } },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  })
  const legacySync = await handlers.syncSession({ session_id: legacyId })
  assert.equal(legacySync.ok, true)
  assert.equal(legacySync.data.status, 'synced')
  assert.equal(legacySync.data.turns.length, 1)
  assert.equal(legacySync.data.turns[0].answer, '旧会话回复')

  // D. End-to-end reverse WebSocket routing for op: 'sync_session' + BRIDGE_CAPABILITIES.session_sync === true.
  const ownedId = 'as_' + 'e'.repeat(32)
  const ownedCreatedAt = 1766100500000
  const ownedAgent = ctx.newAgent(ownedId, {
    createdAt: ownedCreatedAt,
    events: [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', content: 'WS 补录测试', source: { kind: 'goal', round: 1 } } },
      { type: 'assistant/message', seq: 2, surfaceOp: 'append', data: { turn: 1, step: 1, message: { content: 'WS 补录结果' } } },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  })
  handlers.sessions.remember(ownedAgent)

  const srv = startMiniWsServer()
  const url = await srv.listen()
  t.after(() => srv.close())

  const client = new ColabReelBridgeClient(handlers, {
    pluginConfig: { backendUrl: url, bridgeToken: 'tok-sync-ws' },
    dshHome: home,
  })
  t.after(() => client.dispose())

  client.start()
  const { hello, conn } = await srv.nextHello()
  assert.equal(hello.capabilities.session_sync, true)
  assert.equal(BRIDGE_CAPABILITIES.session_sync, true)
  conn.send({ type: 'hello_ack', ok: true })
  conn.send({ type: 'ping', ts: 1 })
  await conn.nextMessage()

  conn.send({
    type: 'request',
    req_id: 'req-sync-1',
    op: 'sync_session',
    payload: { session_id: ownedId, since_seq: null, expected_created_at: null },
  })
  const resp = await conn.nextMessage()
  assert.equal(resp.type, 'response')
  assert.equal(resp.req_id, 'req-sync-1')
  assert.equal(resp.ok, true)
  assert.equal(resp.status, 200)
  assert.equal(resp.data.status, 'synced')
  assert.equal(resp.data.session_id, ownedId)
  assert.equal(resp.data.dsh_created_at, ownedCreatedAt)
  assert.equal(resp.data.cursor, 3)
  assert.equal(resp.data.log_cursor, 3)
  assert.equal(resp.data.turns.length, 1)
  assert.equal(resp.data.turns[0].answer, 'WS 补录结果')

  // Foreign session over WS returns 403 cleanly
  conn.send({
    type: 'request',
    req_id: 'req-sync-403',
    op: 'sync_session',
    payload: { session_id: 'native-private-chat' },
  })
  const resp403 = await conn.nextMessage()
  assert.equal(resp403.type, 'response')
  assert.equal(resp403.req_id, 'req-sync-403')
  assert.equal(resp403.ok, false)
  assert.equal(resp403.status, 403)

  // Every observation disposed
  assert.ok(ctx.disposedObservations.every((item) => item.disposed === true))
})

test('10. Straddling /goal 0ms race (completed + live open), minEndSeq skipped_turns accuracy, and session/end-seed openTurn cleanup', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-sync-straddle-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeSyncTestCtx(home)
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => handlers.dispose())

  const sid = 'as_' + 'f'.repeat(32)
  const createdAt = 1766100600000

  // Exact /goal 0ms race from test/session-observer.test.mjs:189-208:
  // seq 0: command/run (/goal)
  // seq 1: turn/start (Goal Round 1)
  // seq 2: command/done (/goal) -> ColabReel commits last_dsh_seq = 2, then WS drops!
  // seq 3..8: Goal Round 1 still running live (NO turn/end yet)
  const raceLog = [
    { type: 'command/run', seq: 0, time: 1000, data: { commandId: 'cmd-g0', name: 'goal', args: ' 赛博雨夜' } },
    { type: 'turn/start', seq: 1, time: 1001, data: { turn: 1 } },
    { type: 'command/done', seq: 2, time: 1002, data: { commandId: 'cmd-g0', kind: 'success', text: 'Goal created' } },
    { type: 'step/start', seq: 3, time: 1003, data: { turn: 1, step: 1 } },
    { type: 'user/message', seq: 4, time: 1004, surfaceOp: 'append', data: { role: 'user', content: '<goal_round/>', source: { kind: 'goal', goalId: 'g0', round: 1 } } },
    {
      type: 'assistant/message',
      seq: 5,
      time: 1005,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          source: { kind: 'model', model: 'deepseek-reasoner' },
          content: [
            { type: 'text', text: '正在创建分镜…' },
            { type: 'tool-call', id: 'tc-r1', name: 'studio_edit_workflow', arguments: '{"op":"patch"}' },
          ],
        },
      },
    },
    { type: 'tool/call', seq: 6, time: 1006, data: { turn: 1, step: 1, callId: 'tc-r1', name: 'studio_edit_workflow', arguments: '{"op":"patch"}' } },
    {
      type: 'tool/result',
      seq: 7,
      time: 1007,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: { toolCallId: 'tc-r1', isError: false, content: [{ type: 'text', text: JSON.stringify({ summary: '已写入 3 镜头' }) }] },
      },
    },
    { type: 'assistant/message', seq: 8, time: 1008, surfaceOp: 'append', data: { turn: 1, step: 2, message: { content: '第 1 轮完成中…' } } },
  ]
  const agent = ctx.newAgent(sid, { createdAt, events: raceLog })
  handlers.sessions.remember(agent)

  // Case (b): Sync while straddling Round 1 (started at seq 1 < fromSeq 3) is STILL OPEN LIVE at logCursor=8!
  // Must detect needsEarlierContext, fall back once to [0, 9), keep cursor at since_seq=2 (NOT 8 and NOT -1!),
  // report in_progress: true and active_turn_start_seq: 1, and NOT re-emit /goal (0..2).
  ctx.readEventsCalls.length = 0
  const liveSync = await handlers.syncSession({ session_id: sid, since_seq: 2, expected_created_at: createdAt })
  assert.equal(liveSync.ok, true)
  assert.deepEqual(ctx.readEventsCalls, [
    { sessionId: sid, fromSeq: 3, toSeqExclusive: 9 },
    { sessionId: sid, fromSeq: 0, toSeqExclusive: 9 },
  ])
  assert.equal(liveSync.data.status, 'synced')
  assert.equal(liveSync.data.turns.length, 0)
  assert.equal(liveSync.data.cursor, 2, 'cursor must stay at since_seq=2 and NEVER advance into mid-turn seq 3..8')
  assert.equal(liveSync.data.log_cursor, 8)
  assert.equal(liveSync.data.in_progress, true)
  assert.equal(liveSync.data.active_turn_start_seq, 1)
  assert.equal(liveSync.data.skipped_turns, 0)
  assert.equal(liveSync.data.truncated, false)

  // Case (a): Round 1 commits turn/end at seq 14 -> next sync with since_seq=2 MUST recover complete Round 1 (1..14)
  // WITHOUT duplicating /goal (0..2) and with exact skipped_turns === 0!
  raceLog.push(
    { type: 'step/end', seq: 9, time: 1009, data: { turn: 1, step: 2 } },
    { type: 'session/title', seq: 10, time: 1010, data: { title: '赛博雨夜' } },
    { type: 'step/start', seq: 11, time: 1011, data: { turn: 1, step: 3 } },
    { type: 'assistant/message', seq: 12, time: 1012, surfaceOp: 'append', data: { turn: 1, step: 3, message: { content: '第 1 轮已全部完成。' } } },
    { type: 'step/end', seq: 13, time: 1013, data: { turn: 1, step: 3 } },
    { type: 'turn/end', seq: 14, time: 1014, data: { turn: 1, reason: { kind: 'completed' } } },
  )
  ctx.readEventsCalls.length = 0
  const doneSync = await handlers.syncSession({ session_id: sid, since_seq: 2, expected_created_at: createdAt })
  assert.equal(doneSync.ok, true)
  assert.deepEqual(ctx.readEventsCalls, [
    { sessionId: sid, fromSeq: 3, toSeqExclusive: 15 },
    { sessionId: sid, fromSeq: 0, toSeqExclusive: 15 },
  ])
  assert.equal(doneSync.data.status, 'synced')
  assert.equal(doneSync.data.cursor, 14)
  assert.equal(doneSync.data.log_cursor, 14)
  assert.equal(doneSync.data.in_progress, false)
  assert.equal(doneSync.data.active_turn_start_seq, null)
  assert.equal(doneSync.data.skipped_turns, 0)
  assert.equal(doneSync.data.truncated, false)
  assert.equal(doneSync.data.turns.length, 1, 'must recover Round 1 without duplicating already-synced /goal command')
  assert.equal(doneSync.data.turns[0].kind, 'turn')
  assert.equal(doneSync.data.turns[0].origin, 'goal')
  assert.equal(doneSync.data.turns[0].dsh_start_seq, 1)
  assert.equal(doneSync.data.turns[0].dsh_end_seq, 14)
  assert.equal(doneSync.data.turns[0].dsh_turn, 1)
  assert.equal(doneSync.data.turns[0].answer, '第 1 轮已全部完成。')
  assert.deepEqual(doneSync.data.turns[0].tools, [{ call_id: 'tc-r1', name: 'studio_edit_workflow', op: 'patch', ok: true }])

  // Case (c): Exact skipped_turns when minEndSeq filters out already-synced earlier spans alongside > max_turns new turns!
  const manyLog = [
    // 5 already-synced turns (endSeq <= 19)
    ...Array.from({ length: 5 }, (_, idx) => {
      const base = idx * 4
      return [
        { type: 'turn/start', seq: base, data: { turn: idx + 1 } },
        { type: 'user/message', seq: base + 1, surfaceOp: 'append', data: { role: 'user', content: `old-${idx + 1}`, source: { kind: 'user' } } },
        { type: 'assistant/message', seq: base + 2, surfaceOp: 'append', data: { turn: idx + 1, step: 1, message: { content: `oldA-${idx + 1}` } } },
        { type: 'turn/end', seq: base + 3, data: { turn: idx + 1, reason: { kind: 'completed' } } },
      ]
    }).flat(),
    // Straddling command + turn 6 (command ends at 22, turn 6 starts at 21 and ends at 25)
    { type: 'command/run', seq: 20, data: { commandId: 'c-old', name: 'goal', args: 'x' } },
    { type: 'turn/start', seq: 21, data: { turn: 6 } },
    { type: 'command/done', seq: 22, data: { commandId: 'c-old', kind: 'success', text: 'ok' } },
    { type: 'user/message', seq: 23, surfaceOp: 'append', data: { role: 'user', content: 'new-1', source: { kind: 'goal' } } },
    { type: 'assistant/message', seq: 24, surfaceOp: 'append', data: { turn: 6, step: 1, message: { content: 'newA-1' } } },
    { type: 'turn/end', seq: 25, data: { turn: 6, reason: { kind: 'completed' } } },
    // 4 more new turns (total 5 new turns with endSeq >= 23)
    ...Array.from({ length: 4 }, (_, idx) => {
      const base = 26 + idx * 4
      return [
        { type: 'turn/start', seq: base, data: { turn: 7 + idx } },
        { type: 'user/message', seq: base + 1, surfaceOp: 'append', data: { role: 'user', content: `new-${idx + 2}`, source: { kind: 'user' } } },
        { type: 'assistant/message', seq: base + 2, surfaceOp: 'append', data: { turn: 7 + idx, step: 1, message: { content: `newA-${idx + 2}` } } },
        { type: 'turn/end', seq: base + 3, data: { turn: 7 + idx, reason: { kind: 'completed' } } },
      ]
    }).flat(),
  ]
  const sidMany = 'as_' + '8'.repeat(32)
  const manyAgent = ctx.newAgent(sidMany, { createdAt, events: manyLog })
  handlers.sessions.remember(manyAgent)
  const max3 = await handlers.syncSession({ session_id: sidMany, since_seq: 22, expected_created_at: createdAt, max_turns: 3 })
  assert.equal(max3.data.turns.length, 3)
  assert.equal(max3.data.skipped_turns, 2, 'skipped_turns must count ONLY the 2 unsynced turns dropped by max_turns=3, NOT the 6 earlier already-synced spans')
  assert.equal(max3.data.truncated, true)
  assert.equal(max3.data.turns[0].answer, 'newA-3')
  assert.equal(max3.data.turns[2].answer, 'newA-5')

  // Case (d): Malformed unclosed turn/start before session/end-seed must be cleared so hasOpenLogUnit never wedges!
  const endSeedEvents = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', content: 'orphan', source: { kind: 'user' } } },
    { type: 'session/end-seed', seq: 2, data: {} },
    { type: 'turn/start', seq: 3, data: { turn: 2 } },
    { type: 'user/message', seq: 4, surfaceOp: 'append', data: { role: 'user', content: 'after seed', source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 5, surfaceOp: 'append', data: { turn: 2, step: 1, message: { content: 'recovered' } } },
    { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const seedRes = projectEventsToTurns(endSeedEvents, { header: { createdAt }, isLive: true })
  assert.equal(seedRes.hasOpenLogUnit, false)
  assert.equal(seedRes.cursor, 6)
  assert.equal(seedRes.turns.length, 1)
  assert.equal(seedRes.turns[0].answer, 'recovered')
})


test('an unmarked user instruction and repeated tool deliveries survive a legacy id', () => {
  const original = '[当前界面上下文] literal\n\n请按技能 word 执行。'
  const call = { type: 'tool/call', data: { turn: 1, step: 1, callId: 'one', name: 'studio_read_context' } }
  const result = { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'one', content: 'ok' } } }
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { role: 'user', content: original, source: { kind: 'user', rpcId: 'c'.repeat(32) } } },
    call, result, call, result, call,
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ].map((e, seq) => ({ ...e, seq }))
  const [turn] = projectEventsToTurns(events, { header: { createdAt: 1000 } }).turns
  assert.equal(turn.user, original)
  assert.deepEqual(turn.tools, [{ name: 'studio_read_context', call_id: 'one', ok: true }])
  assert.deepEqual(turn.blocks.filter(b => b.type === 'tool').map(b => b.ok), [true])
})
