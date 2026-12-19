import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ColabReelBridgeClient } from '../lib/bridge-client.mjs'
import { BridgeSessions } from '../lib/bridge-sessions.mjs'
import { buildBridgeWsUrl, readStoredConfig, writeStoredConfig } from '../lib/config.mjs'
import { createHandlers, TURN_TIMEOUT_CANCEL } from '../lib/handlers.mjs'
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
          onHello?.({ hello: msg, conn })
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
    nextHello() { return new Promise(resolve => { onHello = resolve }) },
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise((r) => server.close(r))
    },
  }
}

async function acknowledgeHost(conn) {
  conn.send({ type: 'hello_ack', ok: true })
  // The pong confirms the host has processed the preceding handshake frame.
  conn.send({ type: 'ping', ts: 1 })
  assert.deepEqual(await conn.nextMessage(), { type: 'pong', ts: 1 })
}

function makeFakeCtx(home, webServer) {
  const listeners = new Map()
  const agents = new Map()
  const disposers = []
  const emit = async (name, ...args) => {
    for (const fn of listeners.get(name) || []) await fn(...args)
  }
  let selected = { provider: 'openai', model: 'gpt-4o' }
  function newAgent(id, preset, createdAt = Date.now()) {
    const tools = new Map()
    const contexts = new Map()
    const skills = new Map()
    const scope = {
      tools: { register(tool) { assert.ok(!tools.has(tool.name)); tools.set(tool.name, tool) } },
      systemPrompt: {
        section(entry) { contexts.set(entry.name, { ...entry, channel: 'section' }) },
        context(entry) { contexts.set(entry.name, { ...entry, channel: 'context' }) },
      },
      skills: { register(skill) { skills.set(skill.name, skill) } },
    }
    const agent = {
      id, preset, tools, contexts, skills, status: 'idle',
      session: { header: { id, createdAt, agentPreset: preset } },
      ctx: { plugin(plugin, config) {
        plugin.apply(scope, config)
        return { dispose() { tools.clear(); contexts.clear(); skills.clear() } }
      } },
      model: { current: () => selected, select: next => { selected = { ...next } } },
      whenIdle: () => Promise.resolve(), cancel() {},
    }
    agents.set(id, agent)
    return agent
  }
  const services = new Map([
    ['webServer', webServer],
    ['profileContext', { name: 'desktop', home }],
    ['agentPresets', {
      defaultId: 'standard', list: async () => [{ id: 'standard' }, { id: 'minimal' }],
      presetForSession: session => session.header.agentPreset,
    }],
    ['sessionController', {
      modelCatalog: async () => ({
        default: selected,
        routableProviders: ['openai'],
        groups: [{ id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-4o', name: 'GPT-4o' }, { id: 'o3', name: 'o3' }] }],
      }),
      resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId, agentPreset }) => {
        const agent = newAgent(sessionId, agentPreset ?? services.get('agentPresets').defaultId)
        await emit('agent/created', { agent, source: 'startup' })
        return { sessionId, agentPreset: agent.preset }
      },
      prompt: async ({ sessionId, requestId }) => {
        await emit('agent/inbox/claimed', { agent: agents.get(sessionId), message: { source: { kind: 'user', rpcId: requestId } } })
        await emit('session/event', { id: sessionId }, { type: 'assistant/message', data: { message: {
          content: '已完成分镜调整。', usage: { cacheReadTokens: 8, inputTokens: 4 },
        } } })
        await emit('session/event', { id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'stop' } } })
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
      list: () => [...agents.values()],
      get: id => agents.get(id),
    }],
  ])

  return {
    root: {
      get: (k) => services.get(k),
      on: () => { throw new Error('Root event subscription is unavailable from a plugin activation') },
    },
    emit, newAgent,
    ask(request) {
      const handlers = [...(listeners.get('user-questions/request') || [])]
      const next = () => handlers.length ? handlers.shift()(request, next) : Promise.resolve('native')
      return next()
    },
    inject() {},
    effect(setup) { disposers.push(setup()) },
    async dispose() {
      for (const dispose of disposers.splice(0).reverse()) await dispose()
    },
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set())
      listeners.get(ev).add(fn)
      return () => listeners.get(ev).delete(fn)
    },
  }
}

test('writing prompts and labelled reference images are submitted to the selected native chat', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-writing-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeFakeCtx(home)
  const sessionId = 'as_' + 'c'.repeat(32)
  const attachment = { attachmentId: 'ref-1' }
  const originalGet = ctx.root.get
  ctx.root.get = key => key === 'attachments' ? { saveImage: async ({ mediaType }) => {
    assert.equal(mediaType, 'image/png')
    return attachment
  } } : originalGet(key)
  const controller = ctx.root.get('sessionController')
  const originalPrompt = controller.prompt
  const seen = []
  controller.prompt = (request) => { seen.push(request); return originalPrompt(request) }
  const handlers = createHandlers(ctx)
  t.after(() => handlers.dispose())
  const input = { session_id: sessionId, turn_id: 'first', message: '只输出含 scenes 的分镜 JSON。', context_note: 'workflow instructions' }
  await handlers.runTurn(input, () => {})
  await handlers.runTurn({ ...input, turn_id: 'second', message: '按首帧改写', context_note: 'image instructions', images: [
    { label: 'First Frame', data_b64: 'iVBORw0KGgo=' },
  ] }, () => {})
  assert.deepEqual(seen.map(r => r.sessionId), [sessionId, sessionId])
  assert.equal(seen[0].content[0].text, '只输出含 scenes 的分镜 JSON。')
  assert.deepEqual(seen[1].content, [{ type: 'text', text: '按首帧改写' }, { type: 'text', text: 'First Frame' },
    { type: 'image', attachment }])
})

test('only the active workbench turn redirects ask_user_question to a chat reply', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cr-questions-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeFakeCtx(home)
  const guards = new Set()
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.get = name => name === 'tools' ? { guard(check) {
      guards.add(check)
      return () => guards.delete(check)
    } } : undefined
  })
  const handlers = createHandlers(ctx)
  t.after(() => handlers.dispose())
  const controller = ctx.root.get('sessionController')
  const prompt = controller.prompt
  controller.prompt = async request => {
    const agent = ctx.root.get('agents').get(request.sessionId)
    await ctx.emit('agent/inbox/claimed', { agent, message: { source: { kind: 'user', rpcId: request.requestId } } })
    const [check] = guards
    assert.match(check({ agent, name: 'ask_user_question' }), /最终回复/)
    assert.equal(check({ agent: {}, name: 'ask_user_question' }), undefined)
    assert.equal(check({ agent, name: 'studio_read_context' }), undefined)
    return prompt(request)
  }
  const events = []
  await handlers.runTurn({ session_id: 'workbench-questions', turn_id: 'question', message: 'Prepare the current draft' }, e => events.push(e))
  assert.equal(events.at(-1).type, 'done')
  assert.equal(guards.size, 0)
})

test('a Studio prompt restores its archived host session and reports a rejected step', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cr-archived-turn-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeFakeCtx(home)
  const id = 'cr_' + 'c'.repeat(32)
  const native = ctx.newAgent('native-chat', 'standard')
  const archived = new Set([native.id])
  const workspace = {
    get archivedSessionIds() { return [...archived] },
    async unarchiveSession(key) { assert.equal(key, id); archived.delete(key) },
  }
  const get = ctx.root.get
  ctx.root.get = key => key === 'workspaceRegistry' ? workspace : get(key)
  const controller = ctx.root.get('sessionController')
  const prompt = controller.prompt
  let rejectStep = false
  controller.prompt = async request => {
    if (!archived.has(request.sessionId) && !rejectStep) return prompt(request)
    await ctx.emit('agent/inbox/claimed', { agent: ctx.root.get('agents').get(request.sessionId), message: { source: { kind: 'user', rpcId: request.requestId } } })
    await ctx.emit('session/event', { id: request.sessionId }, { type: 'turn/end', data: { reason: { kind: 'blocked' } } })
    return { accepted: true }
  }
  const handlers = createHandlers(ctx)
  t.after(() => handlers.dispose())
  const events = []
  const send = session_id => handlers.runTurn({ session_id, message: 'hello' }, event => events.push(event))
  await send(id)
  const original = await controller.resolveAgent(id)
  archived.add(id)
  await send(id)
  assert.deepEqual(events.at(-1), {
    type: 'done',
    message: '已完成分镜调整。',
    dsh_created_at: original.agent.session.header.createdAt,
  })
  assert.equal((await controller.resolveAgent(id)).agent, original.agent)
  assert.equal((await send(native.id)).code, 'invalid_argument')
  assert.deepEqual([...archived], [native.id])
  rejectStep = true
  await send(id)
  assert.equal(events.at(-1).type, 'error')
  assert.equal(events.at(-1).code, 'turn_blocked')
  await handlers.runTurn({ session_id: id, message: 'hello', interactive_questions: true }, event => events.push(event))
  assert.equal(events.at(-1).code, 'session_blocked')
  const unarchive = workspace.unarchiveSession
  workspace.unarchiveSession = async () => { throw new Error('archived by workspace') }
  archived.add(id)
  const locked = await handlers.runTurn({ session_id: id, message: 'hello', interactive_questions: true }, event => events.push(event))
  assert.equal(locked.code, 'session_archived')
  workspace.unarchiveSession = unarchive
  archived.add(id)
  await handlers.forgetSession({ session_id: id })
  assert.deepEqual([...archived], [native.id])
})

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

test('desktop bridges use the saved profile pairing and hand over tools after hello_ack', { timeout: 5000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'cr-desktop-home-'))
  const server = startMockColabServer('saved-token')
  const ctx = makeFakeCtx(home)
  const replacement = makeFakeCtx(home)
  const bus = getBridgeBus()
  try {
    const backendUrl = await server.listen()
    writeStoredConfig({ backendUrl, bridgeToken: 'saved-token' }, home)
    const incoming = server.nextHello()
    await apply(ctx)
    const { hello, conn } = await incoming
    assert.equal(hello.host_profile, 'desktop')
    assert.ok(bus.activeClient === null, 'the initial handshake is still pending')
    await acknowledgeHost(conn)
    const firstClient = bus.activeClient
    assert.equal(firstClient.snapshot().configPath, join(home, 'colabreel-bridge.json'))

    const nextHello = server.nextHello()
    await apply(replacement)
    const next = await nextHello
    assert.ok(bus.activeClient === firstClient, 'the paired client serves tools during handoff')
    await acknowledgeHost(next.conn)
    const nextClient = bus.activeClient
    assert.ok(nextClient?.connected && nextClient !== firstClient)
    await ctx.dispose()
    assert.ok(bus.activeClient === nextClient, 'unloading the first client preserves its replacement')
  } finally {
    await replacement.dispose()
    await ctx.dispose()
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
  assert.ok(bus.activeClient === null, 'unloading the active client releases the bus')
})

test('first Studio tool uses the paired socket after a second activation fails', { timeout: 5000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'cr-overlapping-bridge-'))
  const routes = new Set()
  const webServer = {
    register({ path }) {
      if (routes.has(path)) throw new Error(`duplicate route: ${path}`)
      routes.add(path)
      return () => routes.delete(path)
    },
  }
  const live = makeFakeCtx(home, webServer)
  const second = makeFakeCtx(home, webServer)
  const server = startMockColabServer('paired')
  try {
    const backendUrl = await server.listen()
    writeStoredConfig({ backendUrl, bridgeToken: 'paired' }, home)
    const incoming = server.nextHello()
    await apply(live)
    const { conn } = await incoming
    await acknowledgeHost(conn)
    await assert.rejects(apply(second), { message: 'duplicate route: /colabreel/api/status' })

    let toolResult
    live.root.get('sessionController').prompt = async ({ sessionId }) => {
      const agent = live.root.get('agents').get(sessionId)
      toolResult = await agent.tools.get('studio_read_context').execute({}, { agent })
      return { ok: true }
    }
    conn.send({ type: 'request', req_id: 'first', op: 'turn', payload: { session_id: 'studio-new', message: 'Read the Studio context' } })
    assert.equal((await conn.nextMessage()).event.state, 'new')
    const rpc = await conn.nextMessage()
    assert.equal(rpc.type, 'rpc_to_studio')
    assert.equal(rpc.path, '/tool')
    assert.deepEqual(rpc.body, { name: 'studio_read_context', args: {}, session_id: 'studio-new', turn_epoch: 0 })
    conn.send({ type: 'rpc_from_studio', req_id: rpc.req_id, ok: true, result: { selected_step: 'shot-1' } })
    assert.equal((await conn.nextMessage()).event.type, 'done')
    const response = await conn.nextMessage()
    assert.equal(response.req_id, 'first')
    assert.equal(response.ok, true)
    assert.deepEqual(JSON.parse(toolResult), { selected_step: 'shot-1' })
  } finally {
    await second.dispose()
    await live.dispose()
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('reverse WebSocket bridge handles handshake, status/commands, model select, turn, llm, and studio RPC', { timeout: 8000 }, async t => {
  const srv = startMockColabServer('secret-token')
  const baseUrl = await srv.listen()
  const home = mkdtempSync(join(tmpdir(), 'cr-bridge-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeFakeCtx(home)
  const handlers = createHandlers(ctx, {})
  const client = new ColabReelBridgeClient(handlers, {
    pluginConfig: { backendUrl: baseUrl, bridgeToken: 'secret-token' },
  })

  try {
    const readyPromise = srv.nextHello()
    client.start()
    const { hello, conn } = await readyPromise
    await acknowledgeHost(conn)
    assert.equal(hello.host_profile, 'desktop')
    assert.equal(hello.web_url, null)
    assert.equal(hello.status.preset, 'standard')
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

    // Question answers use a separate RPC while a turn stream may still be open.
    conn.send({ type: 'request', req_id: 'r-answer', op: 'answer_question', payload: {
      session_id: 'run_1', turn_id: 'old-turn', request_id: 'expired', answers: [],
    } })
    const answerResp = await conn.nextMessage()
    assert.equal(answerResp.req_id, 'r-answer')
    assert.equal(answerResp.code, 'question_expired')

    // 7. Reject wrong token probe cleanly
    const bad = await client.testConnection({ backendUrl: baseUrl, bridgeToken: 'wrong' })
    assert.equal(bad.ok, false)
  } finally {
    client.dispose()
    await handlers.dispose()
    await srv.close()
  }
})

test('bridge origin follows one session across modes, reload and resume', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cr-session-scope-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeFakeCtx(home)
  const controller = ctx.root.get('sessionController')
  const presets = ctx.root.get('agentPresets')
  presets.defaultId = 'minimal'
  const first = createHandlers(ctx)
  const [bridge, explicit] = await Promise.all([
    first.sessions.resolve(controller, 'studio-a', 'colabreel'), // Older Studio sends the retired preset.
    first.sessions.resolve(controller, 'studio-b', 'standard'),
    controller.create({ sessionId: 'native', agentPreset: 'minimal' }),
  ])
  const native = ctx.root.get('agents').get('native')
  assert.equal(bridge.agent.preset, 'minimal')
  assert.equal(explicit.agent.preset, 'standard')
  for (const { agent } of [bridge, explicit]) {
    assert.ok(agent.tools.has('studio_read_context'))
    assert.equal(agent.contexts.get('colabreel:studio').channel, 'section')
    assert.equal(agent.contexts.get('colabreel:stage').channel, 'context')
    assert.equal(agent.skills.size, 0)
  }
  assert.equal((await first.sessions.resolve(controller, 'studio-a')).state, 'reused')
  assert.equal((await first.sessions.resolve(controller, 'native')).error.code, 'invalid_argument')
  assert.equal(native.tools.size + native.contexts.size + native.skills.size, 0)

  const header = bridge.agent.session.header
  await first.dispose()
  assert.equal(bridge.agent.tools.size, 0)
  const next = createHandlers(ctx)
  t.after(() => next.dispose())
  const resumed = ctx.newAgent(header.id, 'minimal', header.createdAt)
  await ctx.emit('agent/created', { agent: resumed, source: 'resume' })
  assert.ok(resumed.tools.has('studio_read_context'))
  const fork = ctx.newAgent('native-fork', 'minimal', header.createdAt)
  await ctx.emit('agent/created', { agent: fork, source: 'startup' })
  assert.equal(fork.tools.size, 0)
  const reusedId = ctx.newAgent(header.id, 'minimal', header.createdAt + 1)
  await ctx.emit('agent/created', { agent: reusedId, source: 'startup' })
  assert.equal(reusedId.tools.size, 0)
})

test('a cold legacy Studio transcript migrates in place while a native legacy chat stays independent', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cr-bridge-upgrade-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeFakeCtx(home)
  const presets = ctx.root.get('agentPresets')
  const controller = ctx.root.get('sessionController')
  const legacy = ctx.newAgent('wr_previous_run', 'colabreel')
  const history = ['existing work']
  legacy.session.append = (kind, data) => {
    assert.equal(kind, 'agent-preset/selected')
    legacy.preset = data.agentPreset
    history.push(data)
  }
  presets.presetForSession = session => ctx.root.get('agents').get(session.header.id).preset
  presets.mount = async (_ctx, preset) => ({ id: preset ?? presets.defaultId })
  const get = ctx.root.get
  ctx.root.get = name => name === 'sessionQuery'
    ? { inspectSession: async (id, read) => read(get('agents').get(id).session) } : get(name)
  const resolve = controller.resolveAgent
  controller.resolveAgent = async id => id === legacy.id && legacy.preset === 'colabreel'
    ? { error: { code: 'gateway/internal', message: 'Recorded preset unavailable' } } : resolve(id)
  get('agents').resume = async ({ resumeSessionId, setup }) => {
    assert.equal(resumeSessionId, legacy.id)
    await setup(legacy.ctx, legacy)
    await ctx.emit('agent/created', { agent: legacy, source: 'resume' })
    return { agent: legacy }
  }
  const handlers = createHandlers(ctx)
  t.after(() => handlers.dispose())
  const migrated = await handlers.sessions.resolve(controller, legacy.id)
  assert.equal(migrated.state, 'reused')
  assert.equal(migrated.agent.preset, 'standard')
  assert.deepEqual(history, ['existing work', { agentPreset: 'standard' }])
  assert.ok(legacy.tools.has('studio_read_context'))

  const native = ctx.newAgent('session-from-dsh', 'colabreel')
  assert.equal((await handlers.sessions.resolve(controller, native.id)).error.code, 'invalid_argument')
  assert.equal(await handlers.sessions.canForget(native.id), false)
  assert.equal(native.contexts.size, 0)
  assert.equal(native.tools.size, 0)
  const bundle = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(bundle, /dsh-agent-preset|(?:colabreel|colabreel-dsh-plugin)\/tools/)
})

test('callStudio honors custom timeoutMs, sends rpc_cancel on timeout/abort, and inbound cancel aborts llm stream', { timeout: 6000 }, async t => {
  const srv = startMockColabServer('cancel-token')
  const baseUrl = await srv.listen()
  let streamAborted = false
  let streamStartedResolve
  const streamStarted = new Promise((resolve) => { streamStartedResolve = resolve })

  const home = mkdtempSync(join(tmpdir(), 'cr-cancel-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const customCtx = makeFakeCtx(home)
  const origGet = customCtx.root.get
  customCtx.root.get = (k) => {
    if (k !== 'llm') return origGet(k)
    return {
      ...origGet('llm'),
      stream: async function* ({ signal }) {
        streamStartedResolve()
        await new Promise((resolve) => {
          if (signal?.aborted) { streamAborted = true; resolve(); return }
          signal?.addEventListener('abort', () => { streamAborted = true; resolve() }, { once: true })
        })
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'Aborted' } } }
      },
    }
  }

  const handlers = createHandlers(customCtx, {})
  const client = new ColabReelBridgeClient(handlers, {
    pluginConfig: { backendUrl: baseUrl, bridgeToken: 'cancel-token' }, dshHome: home,
  })

  try {
    const hello = srv.nextHello()
    client.start()
    const { conn } = await hello
    await acknowledgeHost(conn)

    // 1. Custom timeoutMs fires quickly and sends rpc_cancel.
    const timeoutRpc = client.callStudio('/tool', { name: 'studio_rewrite_prompt' }, undefined, 40)
    const timedOut = assert.rejects(timeoutRpc, { code: 'turn_timeout' })
    const rpcReq1 = await conn.nextMessage()
    assert.equal(rpcReq1.type, 'rpc_to_studio')
    await timedOut
    const cancelMsg1 = await conn.nextMessage()
    assert.deepEqual(cancelMsg1, { type: 'rpc_cancel', req_id: rpcReq1.req_id })

    // 2. AbortSignal abort rejects with AbortError and sends rpc_cancel.
    const ac = new AbortController()
    const abortRpc = client.callStudio('/tool', { name: 'studio_rewrite_prompt' }, ac.signal, 5000)
    const rpcReq2 = await conn.nextMessage()
    assert.equal(rpcReq2.type, 'rpc_to_studio')
    ac.abort()
    await assert.rejects(abortRpc, (err) => err.name === 'AbortError')
    const cancelMsg2 = await conn.nextMessage()
    assert.deepEqual(cancelMsg2, { type: 'rpc_cancel', req_id: rpcReq2.req_id })

    // 3. Inbound { type: 'cancel', req_id } aborts in-flight op: 'llm' stream.
    conn.send({ type: 'request', req_id: 'r-llm-cancel', op: 'llm', payload: { messages: [{ role: 'user', content: 'hi' }] } })
    await streamStarted
    conn.send({ type: 'cancel', req_id: 'r-llm-cancel' })
    const llmResp = await conn.nextMessage()
    assert.equal(llmResp.req_id, 'r-llm-cancel')
    assert.equal(streamAborted, true)
  } finally {
    client.dispose()
    await handlers.dispose()
    await srv.close()
  }
})

test('a workbench question pauses the deadline and resumes or stops its original turn', { timeout: 6000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'cr-question-turn-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeFakeCtx(home)
  const handlers = createHandlers(ctx)
  t.after(() => handlers.dispose())
  const session = 'cr_' + 'e'.repeat(32)
  const sc = ctx.root.get('sessionController')
  sc.prompt = async ({ sessionId, requestId }) => {
    const agent = ctx.root.get('agents').get(sessionId)
    await ctx.emit('agent/inbox/claimed', { agent, message: { source: { kind: 'user', rpcId: requestId } } })
    agent.status = 'running'
    const question = ctx.ask({ agent, questions: [{ id: 'style', question: '选择风格', options: [{ label: '写实' }] }] })
    agent.whenIdle = async () => {
      try {
        const result = await question
        await ctx.emit('session/event', { id: sessionId }, {
          type: 'assistant/message', data: { message: { content: result.answers[0].selected.join(',') } },
        })
      } finally { agent.status = 'idle' }
    }
    return { ok: true }
  }

  for (const outcome of ['answer', 'stop']) {
    const events = []
    const opened = Promise.withResolvers()
    const turn = handlers.runTurn({ session_id: session, turn_id: outcome, message: 'help me choose',
      interactive_questions: true, timeout_seconds: 0.1 }, event => {
      events.push(event)
      if (event.type === 'question') opened.resolve(event.request_id)
    })
    const request_id = await opened.promise
    const answer = { session_id: session, turn_id: outcome, request_id, answers: [{ id: 'style', selected: ['写实'] }] }
    if (outcome === 'answer') {
      await new Promise(resolve => setTimeout(resolve, 160))
      assert.equal(handlers.answerQuestion(answer).ok, true)
      await turn
      assert.equal(events.find(event => event.type === 'question_resolved').outcome, 'answered')
      assert.equal(events.at(-1).type, 'done')
      assert.equal(events.at(-1).message, '写实')
      assert.equal(typeof events.at(-1).dsh_created_at, 'number')
    } else {
      await handlers.stopTurn({ session_id: session })
      await turn
      assert.equal(events.find(event => event.type === 'question_resolved').outcome, 'cancelled')
      assert.equal(events.at(-1).code, 'turn_stopped')
    }
    assert.equal(handlers.answerQuestion(answer).code, 'question_expired')
  }
})

test('DSH 0.3.0 / Cordis 4.2 contract: strict proxy without .root, modelController, observeSession, command result, encoded images, RemoteError, entry-url, peer auth, and deferred status_update', { timeout: 6000 }, async t => {
  const CORDIS_ROOT = Symbol.for('cordis.root')
  const home = mkdtempSync(join(tmpdir(), 'cr-dsh030-unit-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const listeners = new Map()
  const agents = new Map()
  const routes = new Map()
  const disposers = []
  const injectCallbacks = []
  let selected = { provider: 'deepseek-official', model: 'deepseek-flash' }
  let observedDisposals = 0

  const emit = (first, ...rest) => {
    const [name, args] = typeof first === 'string' ? [first, rest] : [rest[0], rest.slice(1)]
    for (const fn of listeners.get(name) || []) fn(...args)
  }

  const webServer = {
    protocol: 'http:',
    port: 4321,
    getOrigin: () => 'http://127.0.0.1:4321',
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }

  function newAgent(id, preset = 'standard', createdAt = Date.now()) {
    const tools = new Map()
    const contexts = new Map()
    const skills = new Map()
    const scope = {
      tools: { register(tool) { tools.set(tool.name, tool) } },
      systemPrompt: {
        section(entry) { contexts.set(entry.name, { ...entry, channel: 'section' }) },
        context(entry) { contexts.set(entry.name, { ...entry, channel: 'context' }) },
      },
      skills: { register(skill) { skills.set(skill.name, skill) } },
    }
    const agent = {
      id, preset, tools, contexts, skills, status: 'idle',
      session: { header: { id, createdAt, agentPreset: preset } },
      ctx: {
        get: () => undefined,
        plugin(plugin, config) {
          plugin.apply(scope, config)
          return { dispose() { tools.clear(); contexts.clear(); skills.clear() } }
        },
      },
      model: { current: () => selected, select: next => { selected = { ...next } } },
      whenIdle: () => Promise.resolve(),
      cancel() {},
    }
    agents.set(id, agent)
    return agent
  }

  let commandResult = { commandId: 'cmd-1', result: { kind: 'success', text: 'No compactable history yet.' } }
  let promptBehavior = async ({ sessionId }) => {
    emit('session/event', { id: sessionId }, { type: 'assistant/message', data: { message: { content: 'ok' } } })
    emit('session/event', { id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'stop' } } })
    return { accepted: true }
  }
  let createThrows = null
  const seenPrompts = []
  const coldRecords = new Map()

  const services = new Map([
    ['webServer', webServer],
    ['webApp', { getAdvertisedUrl: () => 'http://127.0.0.1:4321' }],
    ['profileContext', { name: 'web', home }],
    ['agentPresets', {
      defaultId: 'standard',
      list: async () => [{ id: 'standard' }],
      presetForSession: (session) => {
        if ('projections' in session) throw new Error('presetForSession must not be called on a SessionObservation')
        return session.header.agentPreset
      },
    }],
    ['modelController', {
      catalog: async () => ({
        default: selected,
        routableProviders: ['deepseek-official'],
        groups: [{ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }] }],
        failures: [],
      }),
    }],
    ['sessionController', {
      // No modelCatalog() in DSH 0.3.0!
      resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId, agentPreset }) => {
        if (createThrows) throw createThrows
        const agent = newAgent(sessionId, agentPreset ?? 'standard')
        emit('agent/created', { agent, source: 'startup' })
        return { sessionId, agentPreset: agent.preset }
      },
      prompt: async (request) => {
        emit('agent/inbox/claimed', { agent: agents.get(request.sessionId), message: { source: { kind: 'user', rpcId: request.requestId } } })
        seenPrompts.push(request)
        return await promptBehavior(request)
      },
    }],
    ['agentDefaultModel', {
      currentSelection: () => selected,
      saveSelection: async next => { selected = { ...next } },
    }],
    ['llm', {
      resolveCallConfig: async ({ provider, model }) => {
        if (provider !== 'deepseek-official' || model !== 'deepseek-flash') throw new Error('unconfigured')
      },
    }],
    ['attachments', {
      admitPromptContent: async content => content,
      saveImage: async () => { throw new Error('saveImage should not be called directly when admitPromptContent exists') },
    }],
    ['commands', {
      list: () => [{ name: 'compact', description: 'Compact', input: null, source: 'host' }],
      find: (_agent, name) => (name === 'compact' ? { name: 'compact' } : null),
      execute: async () => commandResult,
    }],
    ['sessionQuery', {
      // No inspectSession() in DSH 0.3.0!
      observeSession: async (id) => {
        const record = coldRecords.get(id)
        if (!record) throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return {
          source: 'prepared',
          header: record.header,
          projections: { asOfSeq: 0, values: { agentPreset: record.preset } },
          [Symbol.dispose]() { observedDisposals += 1 },
        }
      },
    }],
    ['agents', {
      list: () => [...agents.values()],
      get: id => agents.get(id),
    }],
  ])

  const makeStrictProxy = (rootRef) => {
    const raw = {
      get: k => services.get(k),
      emit,
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set())
        listeners.get(ev).add(fn)
        return () => listeners.get(ev).delete(fn)
      },
      inject(deps, cb) { injectCallbacks.push({ deps, cb }) },
      effect(setup) { disposers.push(setup()) },
    }
    const proxy = new Proxy(raw, {
      get(target, prop, receiver) {
        if (prop === CORDIS_ROOT) return rootRef ? rootRef() : proxy
        if (prop === 'root') throw new Error('cannot get property "root" without inject')
        if (prop in target) return Reflect.get(target, prop, receiver)
        if (typeof prop === 'string' && services.has(prop)) return services.get(prop)
        return undefined
      },
    })
    return proxy
  }
  const rootCtx = makeStrictProxy(null)
  const ctx = makeStrictProxy(() => rootCtx)

  // Register DSH 0.3.0 token-auth entry-url listener
  ctx.on('webserver/entry-url', (baseUrl, entries) => {
    entries.push({ label: 'dsh web', url: `${baseUrl}/?token=dsh030tok`, open: true })
  })

  const handlers = createHandlers(ctx)
  t.after(async () => {
    for (const d of disposers.splice(0).reverse()) await d?.()
    await handlers.dispose()
  })

  // 1. buildStatus uses modelController.catalog() and webserver/entry-url
  const status = await handlers.buildStatus()
  assert.equal(status.routable, true)
  assert.equal(status.groups.length, 1)
  assert.equal(status.groups[0].id, 'deepseek-official')
  assert.equal(status.web_url, 'http://127.0.0.1:4321/?token=dsh030tok')

  // 2. commands.execute() unwraps { commandId, result } for both success and error
  const cmdEvents = []
  await handlers.runTurn({ session_id: 'cr_' + '1'.repeat(32), message: '/compact', command: { name: 'compact', args: '', source: 'host' } }, e => cmdEvents.push(e))
  const cmdCreatedAt = agents.get('cr_' + '1'.repeat(32)).session.header.createdAt
  assert.deepEqual(cmdEvents.at(-1), { type: 'done', message: 'No compactable history yet.', dsh_created_at: cmdCreatedAt })

  commandResult = { commandId: 'cmd-2', result: { kind: 'error', text: 'Compact failed' } }
  const cmdErrEvents = []
  await handlers.runTurn({ session_id: 'cr_' + '1'.repeat(32), message: '/compact', command: { name: 'compact', args: '', source: 'host' } }, e => cmdErrEvents.push(e))
  assert.deepEqual(cmdErrEvents.at(-1), { type: 'error', code: 'model_error', message: 'Compact failed', dsh_created_at: cmdCreatedAt })

  // 3. Encoded image admission passes canonical base64 { type: 'image', mediaType, data }
  const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const imgEvents = []
  await handlers.runTurn({
    session_id: 'cr_' + '1'.repeat(32),
    message: 'look',
    images: [{ label: 'Frame1', data_b64: `${png1x1}\n` }],
  }, e => imgEvents.push(e))
  assert.deepEqual(seenPrompts.at(-1).content, [
    { type: 'text', text: 'look' },
    { type: 'text', text: 'Frame1' },
    { type: 'image', mediaType: 'image/png', data: png1x1 },
  ])
  assert.equal(imgEvents.at(-1).type, 'done')

  // 4. Thrown RemoteError from sc.prompt and Cordis agent/error event both surface cleanly
  promptBehavior = async () => { throw Object.assign(new Error('Model does not support images'), { code: 'session/attachment-invalid' }) }
  const rejectEvents = []
  await handlers.runTurn({ session_id: 'cr_' + '1'.repeat(32), message: 'hi' }, e => rejectEvents.push(e))
  assert.deepEqual(rejectEvents.at(-1), { type: 'error', code: 'model_error', message: 'Model does not support images', dsh_created_at: cmdCreatedAt })

  promptBehavior = async ({ sessionId }) => {
    emit('agent/error', { agent: agents.get(sessionId), error: new Error('upstream 401') })
    return { accepted: true }
  }
  const agentErrEvents = []
  await handlers.runTurn({ session_id: 'cr_' + '1'.repeat(32), message: 'hi' }, e => agentErrEvents.push(e))
  assert.deepEqual(agentErrEvents.at(-1), { type: 'error', code: 'model_error', message: 'upstream 401', dsh_created_at: cmdCreatedAt })

  // 5. Thrown RemoteError from sc.create returns a structured error
  createThrows = Object.assign(new Error('preset unavailable'), { code: 'agent-preset/not-found' })
  const createErr = await handlers.runTurn({ session_id: 'cr_' + '2'.repeat(32), message: 'hi' }, () => {})
  assert.equal(createErr.ok, false)
  assert.equal(createErr.error, 'preset unavailable')
  createThrows = null

  // 6. observeSession is used for cold canForget & disposes observation lease
  const legacyColdId = 'wr_legacy_cold_1'
  coldRecords.set(legacyColdId, { header: { id: legacyColdId, createdAt: 1000 }, preset: 'colabreel' })
  assert.equal(await handlers.sessions.canForget(legacyColdId), true)
  assert.equal(await handlers.sessions.canForget('cr_' + '9'.repeat(32)), false)
  assert.equal(observedDisposals, 1)

  // 7. webServer route auth accepts DSH 0.3.0 owner peer and rejects guest peer, and deferred status_update flushes on hello_ack
  const srv = startMockColabServer('tok-030')
  const backendUrl = await srv.listen()
  t.after(() => srv.close())
  writeStoredConfig({ backendUrl, bridgeToken: 'tok-030' }, home)
  const helloP = srv.nextHello()
  await apply(ctx)
  const statusRoute = routes.get('/colabreel/api/status')
  assert.ok(statusRoute, 'webServer registered /colabreel/api/status')
  const makeMockRes = () => {
    const out = { status: 0, body: '' }
    return {
      writeHead(code) { out.status = code },
      end(buf) { out.body = String(buf || '') },
      out,
    }
  }
  const guestRes = makeMockRes()
  await statusRoute.handler({ method: 'GET', headers: {} }, guestRes, { principal: { kind: 'guest' } })
  assert.equal(guestRes.out.status, 403)
  const ownerRes = makeMockRes()
  await statusRoute.handler({ method: 'GET', headers: {} }, ownerRes, { principal: { kind: 'owner' } })
  assert.equal(ownerRes.out.status, 200)
  assert.equal(JSON.parse(ownerRes.out.body).ok, true)

  // Trigger sessionController/llm inject before hello_ack so sendStatusUpdate queues pendingStatusUpdate
  const { conn } = await helloP
  for (const { deps, cb } of injectCallbacks) {
    if (deps.includes('sessionController')) cb(ctx)
  }
  conn.send({ type: 'hello_ack', ok: true })
  const updateMsg = await conn.nextMessage()
  assert.equal(updateMsg.type, 'status_update')
  assert.equal(updateMsg.status.ready, true)
})

test('hello_ack carrying tools updates client.remoteTools and fires onToolsSync', { timeout: 5000 }, async (t) => {
  const srv = startMockColabServer('tok-sync')
  const url = await srv.listen()
  t.after(() => srv.close())
  const synced = []
  const client = new ColabReelBridgeClient(
    { buildStatus: async () => ({ ready: true, host_profile: 'web' }) },
    {
      pluginConfig: { backendUrl: url, bridgeToken: 'tok-sync' },
      onToolsSync: (tools) => synced.push(tools),
    },
  )
  t.after(() => client.dispose())
  const helloP = srv.nextHello()
  client.start()
  const { hello, conn } = await helloP
  assert.equal(hello.type, 'hello')
  const pushed = [{ name: 'studio_jobs', description: 'v2', parameters: { type: 'object', properties: {} } }]
  conn.send({ type: 'hello_ack', ok: true, tools: pushed })
  conn.send({ type: 'ping', ts: 7 })
  assert.deepEqual(await conn.nextMessage(), { type: 'pong', ts: 7 })
  assert.equal(client.connected, true)
  assert.deepEqual(client.remoteTools, pushed)
  assert.deepEqual(synced, [pushed])
})

test('reconnecting to an older host without tools clears remoteTools and refreshes scopes back to fallback', { timeout: 5000 }, async (t) => {
  const newSrv = startMockColabServer('tok-new')
  const oldSrv = startMockColabServer('tok-old')
  const newUrl = await newSrv.listen()
  const oldUrl = await oldSrv.listen()
  const home = mkdtempSync(join(tmpdir(), 'cr-fallback-tools-'))
  const bus = getBridgeBus()
  t.after(async () => {
    bus.setRemoteTools(null)
    await newSrv.close()
    await oldSrv.close()
    rmSync(home, { recursive: true, force: true })
  })

  const synced = []
  const client = new ColabReelBridgeClient(
    { buildStatus: async () => ({ ready: true, host_profile: 'web' }) },
    {
      pluginConfig: { backendUrl: newUrl, bridgeToken: 'tok-new' },
      onToolsSync: (tools) => {
        synced.push(tools)
        bus.setRemoteTools(tools)
      },
    },
  )
  t.after(() => client.dispose())

  // 1. Pair with a new host advertising custom tool schemas.
  const firstHello = newSrv.nextHello()
  client.start()
  const { conn: newConn } = await firstHello
  const pushed = [{ name: 'studio_jobs', description: 'v2-only', parameters: { type: 'object', properties: {} } }]
  newConn.send({ type: 'hello_ack', ok: true, tools: pushed })
  newConn.send({ type: 'ping', ts: 1 })
  await newConn.nextMessage()
  assert.deepEqual(client.remoteTools, pushed)
  assert.deepEqual(bus.getTools(), pushed)

  // Track a managed idle agent scope mounted with the remote tools.
  const mounted = []
  const fakeCtx = makeFakeCtx(home)
  const sessions = new BridgeSessions(fakeCtx, join(home, 'skills'))
  t.after(() => sessions.dispose())
  const agent = {
    id: 'sess-fallback-1',
    status: 'idle',
    session: { header: { id: 'sess-fallback-1', createdAt: 1700000000 } },
    ctx: {
      plugin(_plugin, cfg) {
        const record = { tools: cfg.tools, disposed: false }
        mounted.push(record)
        const p = Promise.resolve()
        p.dispose = async () => { record.disposed = true }
        return p
      },
    },
  }
  sessions.remember(agent)
  await sessions.restore(agent)
  assert.equal(mounted.length, 1)
  assert.deepEqual(mounted[0].tools, pushed)

  // 2. Reconfigure to an older host whose hello_ack omits `tools`.
  const oldHello = oldSrv.nextHello()
  client.reloadConfig({ backendUrl: oldUrl, bridgeToken: 'tok-old' })
  const { conn: oldConn } = await oldHello
  oldConn.send({ type: 'hello_ack', ok: true })
  oldConn.send({ type: 'ping', ts: 2 })
  await oldConn.nextMessage()

  assert.equal(client.remoteTools, null)
  assert.equal(bus.getTools(), null)
  assert.deepEqual(synced, [pushed, null])

  // 3. Refreshing sessions disposes the stale remote scope and remounts with null (fallback to STUDIO_TOOLS).
  await sessions.refreshTools()
  assert.equal(mounted[0].disposed, true)
  assert.equal(mounted.length, 2)
  assert.equal(mounted[1].tools, null)
})

test('concurrent refreshTools and restore serialize scope replacement without leaking duplicate scopes', { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-serial-scope-'))
  const bus = getBridgeBus()
  t.after(() => {
    bus.setRemoteTools(null)
    rmSync(home, { recursive: true, force: true })
  })

  const fakeCtx = makeFakeCtx(home)
  const sessions = new BridgeSessions(fakeCtx, join(home, 'skills'))
  t.after(() => sessions.dispose())

  let releaseFirstDispose
  const firstDisposeStarted = new Promise(resolve => { releaseFirstDispose = resolve })
  let finishFirstDispose
  const firstDisposeGate = new Promise(resolve => { finishFirstDispose = resolve })

  const mounted = []
  const agent = {
    id: 'sess-serial-1',
    status: 'idle',
    session: { header: { id: 'sess-serial-1', createdAt: 1700000001 } },
    ctx: {
      plugin(_plugin, cfg) {
        const idx = mounted.length
        const record = { idx, tools: cfg.tools, disposed: false }
        mounted.push(record)
        const p = Promise.resolve()
        p.dispose = async () => {
          if (idx === 0) {
            releaseFirstDispose()
            await firstDisposeGate
          }
          record.disposed = true
        }
        return p
      },
    },
  }
  sessions.remember(agent)
  await sessions.restore(agent)
  assert.equal(mounted.length, 1)

  // Switch tools so refreshTools must replace scope #0.
  const nextTools = [{ name: 'studio_jobs', description: 'v3', parameters: { type: 'object', properties: {} } }]
  bus.setRemoteTools(nextTools)

  const refreshP = sessions.refreshTools()
  await firstDisposeStarted

  // While scope #0 disposal is in flight, a concurrent restore (e.g. from sessions.resolve) arrives.
  const concurrentRestoreP = sessions.restore(agent)
  finishFirstDispose()
  await Promise.all([refreshP, concurrentRestoreP])

  assert.equal(mounted[0].disposed, true)
  assert.equal(mounted.length, 2, 'must mount exactly one replacement scope, not two')
  assert.deepEqual(mounted[1].tools, nextTools)

  await sessions.dispose()
  assert.equal(mounted.every(m => m.disposed), true, 'every mounted scope must be disposed on teardown')
})

test('handshake without hello_ack times out, abandons the socket and reconnects', { timeout: 6000 }, async t => {
  const srv = startMockColabServer('tok-hello')
  const url = await srv.listen()
  t.after(() => srv.close())
  const states = []
  const client = new ColabReelBridgeClient(
    { buildStatus: async () => ({ ready: true, host_profile: 'web' }) },
    { pluginConfig: { backendUrl: url, bridgeToken: 'tok-hello' }, helloTimeoutMs: 150, onStateChange: s => states.push(s) },
  )
  t.after(() => client.dispose())
  const first = srv.nextHello()
  client.start()
  await first // never acknowledged: the server stays silent like a half-open path
  const second = srv.nextHello()
  const { conn } = await second
  assert.ok(states.some(s => s.state === 'reconnecting' && s.lastError === '握手超时'))
  await acknowledgeHost(conn)
  assert.equal(client.connected, true)
})

test('turn deadline cancels the DSH agent with a valid AgentCancelCause', { timeout: 5000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'cr-cancel-cause-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeFakeCtx(home)
  const handlers = createHandlers(ctx)
  t.after(() => handlers.dispose())
  const sc = ctx.root.get('sessionController')
  const causes = []
  sc.prompt = async ({ sessionId, requestId }) => {
    const agent = ctx.root.get('agents').get(sessionId)
    await ctx.emit('agent/inbox/claimed', { agent, message: { source: { kind: 'user', rpcId: requestId } } })
    agent.status = 'running'
    const idle = Promise.withResolvers()
    agent.whenIdle = () => idle.promise
    agent.cancel = cause => { causes.push(cause); agent.status = 'idle'; idle.resolve() }
    return { ok: true }
  }
  const events = []
  // The plugin's deadline timer is unref()'d; keep the loop alive so the test observes it firing.
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  await handlers.runTurn({ session_id: 'cr_' + 'f'.repeat(32), turn_id: 'slow', message: 'slow', timeout_seconds: 0.05 },
    event => events.push(event))
  assert.deepEqual(causes, [{ kind: 'hook', reason: 'colabreel-turn-timeout' }])
  assert.equal(events.at(-1).code, 'turn_timeout')
})

test('every agent.cancel() call passes a cause DSH can persist', () => {
  // DSH writes turn/end reason:null for unknown kinds, which breaks session history loading.
  const allowed = new Set(['user', 'parent', 'hook', 'disposed'])
  assert.ok(allowed.has(TURN_TIMEOUT_CANCEL.kind) && TURN_TIMEOUT_CANCEL.reason)
  const libDir = new URL('../lib/', import.meta.url)
  let calls = 0
  for (const name of readdirSync(libDir).filter(n => n.endsWith('.mjs'))) {
    const src = readFileSync(new URL(name, libDir), 'utf8')
    for (const m of src.matchAll(/\.cancel\??\.?\(([^)]*)\)/g)) {
      const arg = m[1].trim()
      calls += 1
      if (arg === 'TURN_TIMEOUT_CANCEL') continue
      const kind = /^\{\s*kind:\s*'([a-z-]+)'/.exec(arg)?.[1]
      assert.ok(kind && allowed.has(kind), `${name}: agent.cancel(${arg}) must use kind user|parent|hook|disposed`)
      if (kind === 'hook') assert.match(arg, /reason:\s*'/, `${name}: hook cancel needs a reason`)
    }
  }
  assert.ok(calls >= 4)
})

test('forkSession forks a bridge-owned DSH session, claims ownership, mounts tools, and enforces boundaries', { timeout: 5000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'cr-fork-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeFakeCtx(home)
  const handlers = createHandlers(ctx)
  t.after(() => handlers.dispose())
  const sc = ctx.root.get('sessionController')

  // Without sc.fork, buildStatus reports session_fork: false and forkSession returns 501 unsupported.
  assert.equal((await handlers.buildStatus()).session_fork, false)
  const unsupported = await handlers.forkSession({ session_id: 'wr_oldrun01' })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.status, 501)
  assert.equal(unsupported.code, 'unsupported')

  // Install a realistic DSH sc.fork implementation returning a generated `session-<uuid>` child.
  const forkCalls = []
  let childSeq = 0
  sc.fork = async ({ sessionId, atSeq }) => {
    forkCalls.push({ sessionId, atSeq })
    if (!ctx.root.get('agents').get(sessionId)) {
      throw Object.assign(new Error(`session "${sessionId}" not found`), { code: 'session/not-found' })
    }
    if (atSeq === 999) {
      throw Object.assign(new Error('no completed turn'), { code: 'session/fork-unavailable' })
    }
    childSeq += 1
    const childId = `session-fork-${childSeq}`
    const child = ctx.newAgent(childId, 'standard', 1700000100 + childSeq)
    await ctx.emit('agent/created', { agent: child, source: 'startup' })
    return { sessionId: childId }
  }
  assert.equal((await handlers.buildStatus()).session_fork, true)

  // Seed a bridge-owned session via runTurn and a native non-bridge session directly.
  const sourceId = 'wr_lighthouse01'
  await handlers.runTurn({ session_id: sourceId, turn_id: 't1', message: 'build space workflow' }, () => {})
  ctx.newAgent('native-dsh-chat', 'standard', 1700000050)

  // Security: native DSH session cannot be forked over the bridge.
  const denied = await handlers.forkSession({ session_id: 'native-dsh-chat' })
  assert.equal(denied.ok, false)
  assert.equal(denied.status, 403)
  assert.equal(denied.code, 'invalid_argument')
  assert.equal(forkCalls.length, 0)

  // Busy source session is rejected with 409 busy.
  const sourceAgent = ctx.root.get('agents').get(sourceId)
  sourceAgent.status = 'running'
  const busyRes = await handlers.forkSession({ session_id: sourceId })
  assert.equal(busyRes.ok, false)
  assert.equal(busyRes.status, 409)
  assert.equal(busyRes.code, 'busy')
  sourceAgent.status = 'idle'

  // DSH session/fork-unavailable maps to 409 fork_unavailable.
  const unavail = await handlers.forkSession({ session_id: sourceId, at_seq: 999 })
  assert.equal(unavail.ok, false)
  assert.equal(unavail.status, 409)
  assert.equal(unavail.code, 'fork_unavailable')

  // Happy path: fork bridge-owned session -> claims marker, mounts studio tools, reusable on next turn.
  const forked = await handlers.forkSession({ session_id: sourceId })
  assert.equal(forked.ok, true)
  assert.equal(forked.status, 200)
  assert.equal(forked.data.session_id, 'session-fork-1')
  assert.equal(forked.data.source_session_id, sourceId)
  const childAgent = ctx.root.get('agents').get('session-fork-1')
  assert.ok(childAgent.tools.size > 0, 'forked session must mount studio tools')
  assert.ok(childAgent.contexts.has('colabreel:studio'), 'forked session must mount studio context')
  assert.equal(await handlers.sessions.canForget('session-fork-1'), true)

  // Subsequent turn on the forked session reuses it cleanly without creating a new session.
  const turnEvents = []
  const turnRes = await handlers.runTurn({ session_id: 'session-fork-1', turn_id: 't2', message: 'edit shot 5' }, e => turnEvents.push(e))
  assert.equal(turnRes.ok, true)
  assert.equal(turnEvents.find(e => e.type === 'session')?.state, 'reused')

  // WebSocket bridge routes op="fork" to handlers.forkSession.
  const srv = startMockColabServer('tok-fork')
  const url = await srv.listen()
  t.after(() => srv.close())
  const client = new ColabReelBridgeClient(handlers, {
    pluginConfig: { backendUrl: url, bridgeToken: 'tok-fork' },
    dshHome: home,
  })
  t.after(() => client.dispose())
  const helloP = srv.nextHello()
  client.start()
  const { conn, hello } = await helloP
  assert.equal(hello.status.session_fork, true)
  await acknowledgeHost(conn)
  conn.send({ type: 'request', req_id: 'req-fork-1', op: 'fork', payload: { session_id: sourceId } })
  const wsResp = await conn.nextMessage()
  assert.equal(wsResp.type, 'response')
  assert.equal(wsResp.req_id, 'req-fork-1')
  assert.equal(wsResp.ok, true)
  assert.equal(wsResp.data.session_id, 'session-fork-2')
  assert.equal(await handlers.sessions.canForget('session-fork-2'), true)
})

test('each handshake publishes one bundle and an identical reconnect keeps existing scopes', { timeout: 8000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'cr-reconnect-bundle-'))
  const ctx = makeFakeCtx(home)
  const server = startMockColabServer('bundle-token')
  const bus = getBridgeBus()
  const prior = { tools: bus.remoteTools, systemPrompt: bus.remoteSystemPrompt, skills: bus.remoteSkills }
  const publish = t.mock.method(bus, 'setRemoteBundle')
  const refresh = t.mock.method(BridgeSessions.prototype, 'refreshTools')
  t.after(async () => {
    await ctx.dispose()
    await server.close()
    publish.mock.restore()
    refresh.mock.restore()
    bus.setRemoteBundle(prior)
    rmSync(home, { recursive: true, force: true })
  })
  const backendUrl = await server.listen()
  writeStoredConfig({ backendUrl, bridgeToken: 'bundle-token' }, home)
  const incoming = server.nextHello()
  await apply(ctx)
  const first = await incoming
  async function hello(conn) {
    conn.send({ type: 'hello_ack', ok: true, system_prompt: 'native reconnect test' })
    conn.send({ type: 'ping', ts: 2 })
    assert.deepEqual(await conn.nextMessage(), { type: 'pong', ts: 2 })
  }
  await hello(first.conn)
  assert.equal(publish.mock.callCount(), 1)
  assert.equal(refresh.mock.callCount(), 1)
  const reconnect = server.nextHello()
  first.conn.close(1012)
  await hello((await reconnect).conn)
  assert.equal(publish.mock.callCount(), 2)
  assert.equal(refresh.mock.callCount(), 1)
  assert.equal(bus.getSystemPrompt(), 'native reconnect test')
})
