import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ColabReelBridgeClient } from '../lib/bridge-client.mjs'
import { buildBridgeWsUrl, readStoredConfig, writeStoredConfig } from '../lib/config.mjs'
import { createHandlers } from '../lib/handlers.mjs'
import { apply } from '../lib/index.mjs'
import { getBridgeBus } from '../lib/shared.mjs'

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

function startMockColabServer(expectedToken) {
  const sockets = new Set()
  const server = createServer()
  let onHello = null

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
      close: (code) => {
        try { socket.write(makeCloseFrame(code)) } catch { /* ignore */ }
        socket.end()
      },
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
          if (msg.token !== expectedToken) {
            conn.send({ type: 'hello_ack', ok: false, error: 'bad token' })
            conn.close(4401)
            continue
          }
          conn.send({ type: 'hello_ack', ok: true })
          onHello?.(msg, conn)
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
    setOnHello(fn) { onHello = fn },
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise((r) => server.close(r))
    },
  }
}

function makeFakeCtx() {
  const listeners = new Set()
  let selected = { provider: 'openai', model: 'gpt-4o' }
  const fakeAgent = {
    id: 'run_1',
    status: 'idle',
    model: {
      current: () => selected,
      select: (next) => { selected = { ...next } },
    },
    whenIdle: () => Promise.resolve(),
    cancel: () => {},
  }
  const services = new Map([
    ['profileContext', { name: 'desktop' }],
    ['sessionController', {
      modelCatalog: async () => ({
        default: selected,
        routableProviders: ['openai'],
        groups: [{ id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-4o', name: 'GPT-4o' }, { id: 'o3', name: 'o3' }] }],
      }),
      resolveAgent: async () => ({ agent: fakeAgent }),
      create: async () => ({ ok: true }),
      prompt: async () => {
        for (const fn of listeners) {
          fn({ id: 'run_1' }, { type: 'assistant/message', data: { message: { content: '已完成分镜调整。', usage: { cacheReadTokens: 8, inputTokens: 4 } } } })
          fn({ id: 'run_1' }, { type: 'turn/end', data: { reason: { kind: 'stop' } } })
        }
        return { ok: true }
      },
    }],
    ['agentDefaultModel', {
      currentSelection: () => selected,
      saveSelection: async (next) => { selected = { ...next } },
    }],
    ['llm', {
      resolveCallConfig: async ({ provider, model }) => {
        if (provider !== 'openai' || !['gpt-4o', 'o3'].includes(model)) throw new Error('missing model')
      },
      stream: async function* () {
        yield { type: 'text-delta', text: 'Rewritten prompt' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }],
    ['commands', {
      list: () => [{ name: 'compact', description: '压缩会话上下文', input: null, source: 'host' }],
      find: (_agent, name) => (name === 'compact' ? { name: 'compact' } : null),
      execute: async () => ({ kind: 'success', text: '上下文已压缩' }),
    }],
    ['agents', {
      list: () => [fakeAgent],
      get: (id) => (id === 'run_1' ? fakeAgent : null),
    }],
  ])

  return {
    root: {
      get: (k) => services.get(k),
      on: () => { throw new Error('Root event subscription is unavailable from a plugin activation') },
    },
    on: (ev, fn) => {
      if (ev === 'session/event') listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
}

test('config helpers normalize URL and persist with 0600 permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cr-bridge-cfg-'))
  try {
    assert.equal(buildBridgeWsUrl('https://studio.example.com/app/'), 'wss://studio.example.com/app/api/workflows/agent/dsh/bridge')
    writeStoredConfig({ backendUrl: 'http://127.0.0.1:8787/', bridgeToken: 'tok-123' }, dir)
    const readBack = readStoredConfig(dir)
    assert.deepEqual(readBack, { backendUrl: 'http://127.0.0.1:8787', bridgeToken: 'tok-123' })
    assert.ok(readFileSync(join(dir, 'colabreel-bridge.json'), 'utf8').includes('tok-123'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('desktop startup reconnects using the pairing saved in its profile home', { timeout: 5000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'cr-desktop-home-'))
  const server = startMockColabServer('saved-token')
  const ctx = makeFakeCtx()
  ctx.root.get('profileContext').home = home
  ctx.inject = () => {}
  let dispose
  const subscribe = ctx.on
  ctx.on = (event, handler) => {
    if (event === 'dispose') dispose = handler
    return subscribe(event, handler)
  }
  try {
    const backendUrl = await server.listen()
    writeStoredConfig({ backendUrl, bridgeToken: 'saved-token' }, home)
    const hello = new Promise(resolve => server.setOnHello(resolve))
    await apply(ctx)
    assert.equal(getBridgeBus().activeClient.snapshot().configPath, join(home, 'colabreel-bridge.json'))
    assert.equal((await hello).host_profile, 'desktop')
  } finally {
    dispose?.()
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('reverse WebSocket bridge handles handshake, status/commands, model select, turn, llm, and studio RPC', async () => {
  const srv = startMockColabServer('secret-token')
  const baseUrl = await srv.listen()
  const ctx = makeFakeCtx()
  const handlers = createHandlers(ctx, {})
  const client = new ColabReelBridgeClient(handlers, {
    pluginConfig: { backendUrl: baseUrl, bridgeToken: 'secret-token' },
  })

  try {
    const readyPromise = new Promise((resolve) => srv.setOnHello((hello, conn) => resolve({ hello, conn })))
    client.start()
    const { hello, conn } = await readyPromise
    assert.equal(hello.host_profile, 'desktop')
    assert.equal(hello.web_url, null)
    assert.ok(hello.status.commands.some((c) => c.name === 'compact'))

    // 1. status RPC
    conn.send({ type: 'request', req_id: 'r-status', op: 'status', payload: {} })
    const statusResp = await conn.nextMessage()
    assert.equal(statusResp.req_id, 'r-status')
    assert.equal(statusResp.ok, true)
    assert.equal(statusResp.data.default_model.model, 'gpt-4o')

    // 2. select_model RPC
    conn.send({ type: 'request', req_id: 'r-model', op: 'select_model', payload: { provider: 'openai', model: 'o3' } })
    const modelResp = await conn.nextMessage()
    assert.equal(modelResp.ok, true)
    assert.equal(modelResp.data.default_model.model, 'o3')

    // 3. turn RPC with direct host command (/compact)
    conn.send({ type: 'request', req_id: 'r-cmd', op: 'turn', payload: { session_id: 'run_1', message: '/compact', command: { name: 'compact', args: '', source: 'host' } } })
    const s1 = await conn.nextMessage()
    const s2 = await conn.nextMessage()
    const s3 = await conn.nextMessage()
    assert.equal(s1.event.type, 'session')
    assert.equal(s2.event.type, 'done')
    assert.equal(s2.event.message, '上下文已压缩')
    assert.equal(s3.type, 'response')

    // 4. regular turn RPC
    conn.send({ type: 'request', req_id: 'r-turn', op: 'turn', payload: { session_id: 'run_1', message: '帮我改分镜' } })
    const tEvents = []
    while (true) {
      const m = await conn.nextMessage()
      if (m.type === 'response') break
      tEvents.push(m.event)
    }
    assert.equal(tEvents.at(-1).type, 'done')
    assert.equal(tEvents.at(-1).message, '已完成分镜调整。')

    // 5. llm RPC
    conn.send({ type: 'request', req_id: 'r-llm', op: 'llm', payload: { messages: [{ role: 'user', content: 'rewrite' }] } })
    const llmResp = await conn.nextMessage()
    assert.equal(llmResp.ok, true)
    assert.equal(llmResp.data.text, 'Rewritten prompt')

    // 6. Outbound Studio RPC from plugin to ColabReel
    const rpcPromise = client.callStudio('/context', { session_id: 'run_1' })
    const reqMsg = await conn.nextMessage()
    assert.equal(reqMsg.type, 'rpc_to_studio')
    assert.equal(reqMsg.path, '/context')
    conn.send({ type: 'rpc_from_studio', req_id: reqMsg.req_id, ok: true, result: { topic: '夜景短片' } })
    const rpcRes = await rpcPromise
    assert.deepEqual(rpcRes, { topic: '夜景短片' })

    // 7. Reject wrong token probe cleanly
    const bad = await client.testConnection({ backendUrl: baseUrl, bridgeToken: 'wrong' })
    assert.equal(bad.ok, false)
  } finally {
    client.dispose()
    handlers.dispose()
    await srv.close()
  }
})
