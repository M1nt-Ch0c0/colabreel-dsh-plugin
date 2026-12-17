import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { BRIDGE_CAPABILITIES, ColabReelBridgeClient } from '../lib/bridge-client.mjs'
import { PLUGIN_VERSION } from '../lib/shared.mjs'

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

function makeCloseFrame(code = 1000) {
  const buf = Buffer.alloc(4)
  buf[0] = 0x88
  buf[1] = 2
  buf.writeUInt16BE(code, 2)
  return buf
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
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4]
    }
    frames.push({ opcode, data })
    offset = pos + maskLen + len
  }
  return { frames, rest: buffer.subarray(offset) }
}

function startWsServer() {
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
      closed: false,
      closeCode: null,
      send: (obj) => socket.write(makeWsFrame(JSON.stringify(obj))),
      close: (code = 1000) => {
        try { socket.write(makeCloseFrame(code)) } catch { /* ignore */ }
        socket.end()
      },
      destroy: () => socket.destroy(),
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
        if (f.opcode === 0x8) {
          conn.closed = true
          conn.closeCode = f.data.length >= 2 ? f.data.readUInt16BE(0) : null
          socket.end()
          continue
        }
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
    socket.on('close', () => { conn.closed = true; sockets.delete(socket) })
  })

  return {
    helloCount: () => helloQueue.length,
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

test('hello advertises v1.4.0 capabilities and hello_ack syncs min_plugin_version, system_prompt, and skills', { timeout: 5000 }, async (t) => {
  const srv = startWsServer()
  const url = await srv.listen()
  t.after(() => srv.close())

  const configSyncs = []
  const client = new ColabReelBridgeClient(
    { buildStatus: async () => ({ ready: true, host_profile: 'web' }) },
    {
      pluginConfig: { backendUrl: url, bridgeToken: 'tok-cap' },
      onConfigSync: (cfg) => configSyncs.push(cfg),
    },
  )
  t.after(() => client.dispose())

  client.start()
  const { hello, conn } = await srv.nextHello()
  assert.equal(hello.plugin_version, PLUGIN_VERSION)
  assert.equal(PLUGIN_VERSION, '1.4.0')
  assert.deepEqual(hello.active_req_ids, [])
  assert.deepEqual(hello.capabilities, BRIDGE_CAPABILITIES)

  const skills = [{ name: 'colabreel-workbench', description: 'Workbench skill', content: 'Always read context first.' }]
  conn.send({
    type: 'hello_ack',
    ok: true,
    min_plugin_version: '1.4.0',
    system_prompt: 'Authoritative studio system prompt',
    skills,
  })
  conn.send({ type: 'ping', ts: 42 })
  assert.deepEqual(await conn.nextMessage(), { type: 'pong', ts: 42 })

  assert.equal(client.minPluginVersion, '1.4.0')
  assert.equal(client.snapshot().minPluginVersion, '1.4.0')
  assert.equal(client.remoteSystemPrompt, 'Authoritative studio system prompt')
  assert.deepEqual(client.remoteSkills, skills)
  assert.equal(configSyncs.length, 1)
  assert.equal(configSyncs[0].systemPrompt, 'Authoritative studio system prompt')
  assert.deepEqual(configSyncs[0].skills, skills)
})

test('WS disconnect during a turn enters grace period, buffers events, resumes on hello_ack.active_turns, and streams on new socket', { timeout: 6000 }, async (t) => {
  const srv = startWsServer()
  const url = await srv.listen()
  t.after(() => srv.close())

  let turnEmit
  let turnSignal
  const turnGate = Promise.withResolvers()
  const turnStarted = Promise.withResolvers()

  const client = new ColabReelBridgeClient(
    {
      buildStatus: async () => ({ ready: true, host_profile: 'web' }),
      runTurn: async (_payload, emit, signal) => {
        turnEmit = emit
        turnSignal = signal
        emit({ type: 'session', state: 'new', process_id: 1, model: 'gpt-5' })
        turnStarted.resolve()
        await turnGate.promise
        emit({ type: 'text_delta', text: 'after-reconnect' })
        emit({ type: 'done', message: 'complete' })
        return { ok: true, status: 200, data: { settled: true } }
      },
    },
    {
      pluginConfig: { backendUrl: url, bridgeToken: 'tok-resume' },
      reconnectGraceMs: 2000,
      backoffMs: [30],
    },
  )
  t.after(() => client.dispose())

  client.start()
  const { conn: conn1 } = await srv.nextHello()
  conn1.send({ type: 'hello_ack', ok: true })

  // Start a turn on conn1.
  conn1.send({ type: 'request', req_id: 'turn-req-1', op: 'turn', payload: { session_id: 's1', message: 'go' } })
  const firstEvent = await conn1.nextMessage()
  assert.equal(firstEvent.type, 'stream')
  assert.equal(firstEvent.event.type, 'session')
  await turnStarted.promise

  // Drop conn1 abruptly while the turn is in flight.
  conn1.destroy()
  await delay(20)
  assert.equal(turnSignal.aborted, false, 'transient disconnect must not abort in-flight turn during grace period')

  // Emit events while disconnected (heartbeats should be skipped, real events buffered).
  turnEmit({ type: 'heartbeat' })
  turnEmit({ type: 'text_delta', text: 'during-blip-1' })
  turnEmit({ type: 'thinking_delta', text: 'thought-1' })

  // Client reconnects and advertises active_req_ids.
  const { hello: hello2, conn: conn2 } = await srv.nextHello()
  assert.deepEqual(hello2.active_req_ids, ['turn-req-1'])

  // Server confirms turn-req-1 using dsh_daemon's object list format.
  conn2.send({
    type: 'hello_ack',
    ok: true,
    active_turns: [{ req_id: 'turn-req-1', session_id: 's1', turn_id: 't1' }],
  })

  // Buffered events arrive in order on conn2 (heartbeat skipped).
  const replayed1 = await conn2.nextMessage()
  const replayed2 = await conn2.nextMessage()
  assert.deepEqual(replayed1, { type: 'stream', req_id: 'turn-req-1', event: { type: 'text_delta', text: 'during-blip-1' } })
  assert.deepEqual(replayed2, { type: 'stream', req_id: 'turn-req-1', event: { type: 'thinking_delta', text: 'thought-1' } })

  // Release the turn; post-reconnect events and terminal response arrive live on conn2.
  turnGate.resolve()
  const live1 = await conn2.nextMessage()
  const live2 = await conn2.nextMessage()
  const resp = await conn2.nextMessage()
  assert.deepEqual(live1.event, { type: 'text_delta', text: 'after-reconnect' })
  assert.deepEqual(live2.event, { type: 'done', message: 'complete' })
  assert.equal(resp.type, 'response')
  assert.equal(resp.req_id, 'turn-req-1')
  assert.equal(resp.ok, true)
})

test('turn that finishes during WS blip retains terminal response and flushes it on reconnect', { timeout: 6000 }, async (t) => {
  const srv = startWsServer()
  const url = await srv.listen()
  t.after(() => srv.close())

  const turnGate = Promise.withResolvers()
  const turnStarted = Promise.withResolvers()
  const client = new ColabReelBridgeClient(
    {
      buildStatus: async () => ({ ready: true, host_profile: 'web' }),
      runTurn: async (_payload, emit) => {
        turnStarted.resolve()
        await turnGate.promise
        emit({ type: 'done', message: 'finished-offline' })
        return { ok: true, status: 200, data: { settled: true } }
      },
    },
    {
      pluginConfig: { backendUrl: url, bridgeToken: 'tok-finish-offline' },
      reconnectGraceMs: 2000,
      backoffMs: [80],
    },
  )
  t.after(() => client.dispose())

  client.start()
  const { conn: conn1 } = await srv.nextHello()
  conn1.send({ type: 'hello_ack', ok: true })
  conn1.send({ type: 'request', req_id: 'turn-offline-1', op: 'turn', payload: { session_id: 's1', message: 'go' } })
  await turnStarted.promise

  conn1.destroy()
  await delay(15)
  turnGate.resolve()
  await delay(15)

  const { hello: hello2, conn: conn2 } = await srv.nextHello()
  assert.deepEqual(hello2.active_req_ids, ['turn-offline-1'])
  conn2.send({ type: 'hello_ack', ok: true, active_turns: ['turn-offline-1'] })

  const doneFrame = await conn2.nextMessage()
  const respFrame = await conn2.nextMessage()
  assert.deepEqual(doneFrame, { type: 'stream', req_id: 'turn-offline-1', event: { type: 'done', message: 'finished-offline' } })
  assert.equal(respFrame.type, 'response')
  assert.equal(respFrame.req_id, 'turn-offline-1')
  assert.equal(respFrame.ok, true)
  assert.equal(client.activeOps.size, 0)
})

test('reconnect aborts turns omitted from hello_ack.active_turns and grace timeout aborts unrecovered turns', { timeout: 6000 }, async (t) => {
  const srv = startWsServer()
  const url = await srv.listen()
  t.after(() => srv.close())

  // Part A: server abandons turn on reconnect (omits from active_turns).
  {
    const aborted = Promise.withResolvers()
    const started = Promise.withResolvers()
    const client = new ColabReelBridgeClient(
      {
        buildStatus: async () => ({ ready: true, host_profile: 'web' }),
        runTurn: async (_payload, _emit, signal) => {
          started.resolve()
          await new Promise((resolve) => signal.addEventListener('abort', () => { aborted.resolve(true); resolve() }, { once: true }))
          return { ok: true, status: 200, data: { settled: true } }
        },
      },
      { pluginConfig: { backendUrl: url, bridgeToken: 'tok-drop' }, reconnectGraceMs: 2000, backoffMs: [30] },
    )
    t.after(() => client.dispose())
    client.start()
    const { conn: c1 } = await srv.nextHello()
    c1.send({ type: 'hello_ack', ok: true })
    c1.send({ type: 'request', req_id: 'turn-dropped', op: 'turn', payload: { session_id: 's1', message: 'go' } })
    await started.promise
    c1.destroy()
    const { hello: h2, conn: c2 } = await srv.nextHello()
    assert.deepEqual(h2.active_req_ids, ['turn-dropped'])
    // Server omits active_turns -> turn must abort immediately.
    c2.send({ type: 'hello_ack', ok: true })
    assert.equal(await aborted.promise, true)
    client.dispose()
  }

  // Part B: grace timeout expires before reconnect -> turn aborts.
  {
    const aborted = Promise.withResolvers()
    const started = Promise.withResolvers()
    const client = new ColabReelBridgeClient(
      {
        buildStatus: async () => ({ ready: true, host_profile: 'web' }),
        runTurn: async (_payload, _emit, signal) => {
          started.resolve()
          await new Promise((resolve) => signal.addEventListener('abort', () => { aborted.resolve(true); resolve() }, { once: true }))
          return { ok: true, status: 200, data: { settled: true } }
        },
      },
      { pluginConfig: { backendUrl: url, bridgeToken: 'tok-grace' }, reconnectGraceMs: 60, backoffMs: [500] },
    )
    t.after(() => client.dispose())
    client.start()
    const { conn: c1 } = await srv.nextHello()
    c1.send({ type: 'hello_ack', ok: true })
    c1.send({ type: 'request', req_id: 'turn-expired', op: 'turn', payload: { session_id: 's1', message: 'go' } })
    await started.promise
    c1.destroy()
    assert.equal(await aborted.promise, true)
    client.dispose()
  }
})

test('4401 close and hello_ack ok:false enter terminal auth_error without reconnect flicker; open error abandons socket cleanly; reloadConfig sets persisted=true', { timeout: 6000 }, async (t) => {
  const srv = startWsServer()
  const url = await srv.listen()
  t.after(() => srv.close())

  // 1. Close code 4401 does NOT reconnect.
  {
    const states = []
    const client = new ColabReelBridgeClient(
      { buildStatus: async () => ({ ready: true, host_profile: 'web' }) },
      { pluginConfig: { backendUrl: url, bridgeToken: 'wrong' }, backoffMs: [25], onStateChange: (s) => states.push(s.state) },
    )
    t.after(() => client.dispose())
    client.start()
    const { conn } = await srv.nextHello()
    conn.close(4401)
    await delay(120)
    assert.equal(client.state, 'auth_error')
    assert.equal(client.reconnectTimer, null)
    assert.equal(srv.helloCount(), 0, '4401 must not trigger another reconnect hello')
    assert.equal(states.includes('reconnecting'), false)

    // reloadConfig resets auth_error, sets persisted=true, and connects again.
    const snap = client.reloadConfig({ backendUrl: url, bridgeToken: 'fixed' })
    assert.equal(snap.persisted, true)
    const { hello: h2, conn: c2 } = await srv.nextHello()
    assert.equal(h2.token, 'fixed')
    c2.send({ type: 'hello_ack', ok: true })
    c2.send({ type: 'ping', ts: 9 })
    await c2.nextMessage()
    assert.equal(client.connected, true)
    client.dispose()
  }

  // 2. hello_ack { ok: false } closes socket cleanly without dangling and without reconnecting.
  {
    const client = new ColabReelBridgeClient(
      { buildStatus: async () => ({ ready: true, host_profile: 'web' }) },
      { pluginConfig: { backendUrl: url, bridgeToken: 'bad-ack' }, backoffMs: [25] },
    )
    t.after(() => client.dispose())
    client.start()
    const { conn } = await srv.nextHello()
    conn.send({ type: 'hello_ack', ok: false, error: 'token rejected' })
    await delay(100)
    assert.equal(client.state, 'auth_error')
    assert.equal(client.lastError, 'token rejected')
    assert.equal(client.ws, null)
    assert.equal(conn.closed, true, 'dangling socket must be closed after hello_ack ok:false')
    assert.equal(client.reconnectTimer, null)
    assert.equal(srv.helloCount(), 0)
    client.dispose()
  }

  // 3. Exception inside open handler (even with >123 UTF-8 byte error reason) closes/unbinds socket and schedules exactly one reconnect.
  {
    let attempts = 0
    const longErr = '状态构建失败：' + '中文错误详情'.repeat(20)
    assert.ok(Buffer.byteLength(longErr, 'utf8') > 123)
    const openedSockets = []
    const origNextHello = srv.nextHello.bind(srv)
    const states = []
    const client = new ColabReelBridgeClient(
      {
        buildStatus: async () => {
          attempts += 1
          if (attempts === 1) throw new Error(longErr)
          return { ready: true, host_profile: 'web' }
        },
      },
      {
        pluginConfig: { backendUrl: url, bridgeToken: 'tok-open' },
        backoffMs: [30],
        onStateChange: (s) => states.push(s),
      },
    )
    t.after(() => client.dispose())
    // Wrap WebSocketImpl so we can observe the first underlying socket's readyState closing.
    const NativeWs = globalThis.WebSocket
    client.WebSocketImpl = class TrackedWs extends NativeWs {
      constructor(target) {
        super(target)
        openedSockets.push(this)
      }
    }
    client.start()
    const { conn } = await origNextHello()
    assert.equal(attempts, 2)
    assert.ok(openedSockets.length >= 2)
    // First socket must be closing/closed despite the >123-byte close reason.
    assert.ok(openedSockets[0].readyState === 2 || openedSockets[0].readyState === 3)
    assert.ok(states.some((s) => s.state === 'reconnecting' && s.lastError === longErr))
    conn.send({ type: 'hello_ack', ok: true })
    conn.send({ type: 'ping', ts: 3 })
    await conn.nextMessage()
    assert.equal(client.connected, true)
    client.dispose()
  }
})
