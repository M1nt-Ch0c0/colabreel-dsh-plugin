import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BridgeSessions, FALLBACK_STUDIO_CONTEXT } from '../lib/bridge-sessions.mjs'
import { writeStoredConfig } from '../lib/config.mjs'
import { createHandlers } from '../lib/handlers.mjs'
import { apply } from '../lib/index.mjs'
import { classifyUserMessage, mapTurnEndOutcome } from '../lib/session-observer.mjs'
import { getBridgeBus } from '../lib/shared.mjs'

function makeNativeChannelCtx(home) {
  const listeners = new Map()
  const agents = new Map()
  const disposers = []
  let selected = { provider: 'deepseek', model: 'deepseek-reasoner' }

  const emit = async (name, ...args) => {
    for (const fn of [...(listeners.get(name) || [])]) {
      await fn(...args)
    }
  }

  function newAgent(id, preset = 'standard', createdAt = Date.now()) {
    const tools = new Map()
    const sections = new Map()
    const contexts = new Map()
    const skills = new Map()
    const scopeListeners = new Map()
    const modelSelections = []
    let idleWaiters = []
    let agentModel = { ...selected }

    const scopeApi = {
      tools: { register(tool) { tools.set(tool.name, tool) } },
      systemPrompt: {
        section(entry) { sections.set(entry.name, entry) },
        context(entry) { contexts.set(entry.name, entry) },
      },
      skills: {
        register(skill) { skills.set(skill.name, skill) },
        async get(name) { return skills.get(name) ?? null },
      },
      on(ev, fn, opts) {
        if (!scopeListeners.has(ev)) scopeListeners.set(ev, [])
        const list = scopeListeners.get(ev)
        if (opts?.prepend) list.unshift(fn)
        else list.push(fn)
        return () => {
          const idx = list.indexOf(fn)
          if (idx >= 0) list.splice(idx, 1)
        }
      },
    }

    const agent = {
      id,
      preset,
      tools,
      sections,
      contexts,
      skills,
      scopeListeners,
      modelSelections,
      status: 'idle',
      session: { id, header: { id, createdAt, agentPreset: preset } },
      scope: { dispose: async () => {} },
      ctx: {
        get: () => undefined,
        plugin(plugin, config) {
          plugin.apply(scopeApi, config)
          return {
            async dispose() {
              tools.clear()
              sections.clear()
              contexts.clear()
              skills.clear()
              scopeListeners.clear()
            },
          }
        },
      },
      model: {
        current: () => agentModel,
        select: (next) => {
          agentModel = { ...next }
          modelSelections.push({ ...next })
        },
      },
      async runPreStep(messages, innerHandler = null, signal = undefined) {
        const chain = [...(scopeListeners.get('agent/pre-step') || [])]
        if (innerHandler) chain.push(innerHandler)
        let idx = 0
        const next = async () => {
          if (idx < chain.length) {
            const fn = chain[idx++]
            return await fn({ agent, messages, signal }, next)
          }
          return { kind: 'proceed', messages: [...messages] }
        }
        return await next()
      },
      setRunning() {
        this.status = 'running'
      },
      setIdle() {
        this.status = 'idle'
        const waiters = idleWaiters
        idleWaiters = []
        for (const r of waiters) r()
      },
      whenIdle() {
        if (this.status === 'idle') return Promise.resolve()
        return new Promise((r) => idleWaiters.push(r))
      },
      cancel() {},
    }
    agents.set(id, agent)
    return agent
  }

  const services = new Map([
    ['profileContext', { name: 'desktop', home }],
    ['agentPresets', {
      defaultId: 'standard',
      list: async () => [{ id: 'standard' }, { id: 'minimal' }],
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
    ['agents', {
      list: () => [...agents.values()],
      get: (id) => agents.get(id),
    }],
  ])

  return {
    get: (k) => services.get(k),
    services,
    agents,
    emit,
    newAgent,
    inject() {},
    effect(setup) { disposers.push(setup()) },
    async dispose() {
      for (const fn of disposers.splice(0).reverse()) await fn?.()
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
}

test('1. Native channels: pure sc.prompt text, static section(colabreel:studio), dynamic per-session context(colabreel:stage), and lifecycle cleanup', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-native-ch-'))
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

  bus.setRemoteBundle({
    tools: null,
    systemPrompt: 'Static Workbench Manual {{vars.example}}',
    skills: [{ name: 'h3-prompt-writing', description: 'H3', content: '# H3 Guide' }],
  })

  const ctx = makeNativeChannelCtx(home)
  const seenPrompts = []
  ctx.services.get('sessionController').prompt = async (req) => {
    seenPrompts.push(req)
    const agent = ctx.agents.get(req.sessionId)
    await ctx.emit('session/event', agent.session, { type: 'turn/start', seq: 0, data: { turn: 1 } })
    await ctx.emit('session/event', agent.session, {
      type: 'user/message',
      seq: 1,
      surfaceOp: 'append',
      data: { role: 'user', content: req.content, source: { kind: 'user', rpcId: req.requestId } },
    })
    await ctx.emit('session/event', agent.session, {
      type: 'assistant/message',
      seq: 2,
      surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { content: 'ok' } },
    })
    await ctx.emit('session/event', agent.session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
    return { accepted: true }
  }

  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => handlers.dispose())

  const s1 = 'as_' + '1'.repeat(32)
  const s2 = 'as_' + '2'.repeat(32)

  // Turn on s1 with empty context_note -> colabreel:stage returns '' (cleanly omitted by DSH).
  await handlers.runTurn({
    session_id: s1,
    turn_id: 'a'.repeat(32),
    message: '直接生成提示词',
    context_note: '   ',
    history: [{ user: 'prev', answer: 'ans' }],
    turn_instructions: '只输出成稿',
  }, () => {})
  const a1 = ctx.agents.get(s1)
  assert.equal(a1.sections.get('colabreel:studio').text, 'Static Workbench Manual {{vars.example}}')
  assert.equal(a1.sections.get('colabreel:studio').order, 100)
  assert.equal(a1.sections.get('colabreel:studio').interpolate, false)
  assert.equal(a1.contexts.get('colabreel:stage').order, 110)
  assert.equal(a1.contexts.get('colabreel:stage').required, true)
  assert.equal(a1.contexts.get('colabreel:stage').text({ session: a1.session }), '')
  assert.equal(seenPrompts[0].content[0].text, '直接生成提示词')

  // Non-empty context_note updates ONLY that session's colabreel:stage snapshot; skill command sends pure /skill args.
  await handlers.runTurn({
    session_id: s1,
    turn_id: 'b'.repeat(32),
    message: '',
    command: { name: 'h3-prompt-writing', args: '赛博雨夜镜头', source: 'skill' },
    context_note: '工作区=workflow，运行=run_1',
  }, () => {})
  await handlers.runTurn({
    session_id: s2,
    turn_id: 'c'.repeat(32),
    message: '编辑工作区',
    context_note: '工作区=composer，运行=无',
  }, () => {})
  const a2 = ctx.agents.get(s2)
  assert.equal(seenPrompts[1].content[0].text, '/h3-prompt-writing 赛博雨夜镜头')
  assert.equal(a1.contexts.get('colabreel:stage').text({ session: a1.session }), '工作区=workflow，运行=run_1')
  assert.equal(a2.contexts.get('colabreel:stage').text({ session: a2.session }), '工作区=composer，运行=无')

  // Empty context_note on a follow-up turn preserves existing stage snapshot (updates ONLY when non-empty).
  await handlers.runTurn({ session_id: s1, turn_id: 'd'.repeat(32), message: '继续', context_note: '' }, () => {})
  assert.equal(a1.contexts.get('colabreel:stage').text({ session: a1.session }), '工作区=workflow，运行=run_1')

  // Stage snapshot survives refreshTools() scope disposal & remount.
  bus.setRemoteSystemPrompt('Updated Manual v2')
  await handlers.sessions.refreshTools()
  assert.equal(a1.sections.get('colabreel:studio').text, 'Updated Manual v2')
  assert.equal(a1.contexts.get('colabreel:stage').text({ session: a1.session }), '工作区=workflow，运行=run_1')

  // agent/disposed clears s1's stage context; forget(s2) clears s2's stage context.
  await ctx.emit('agent/disposed', { agent: a1 })
  assert.equal(handlers.sessions.stageContextBySession.has(s1), false)
  handlers.sessions.forget(s2)
  assert.equal(handlers.sessions.stageContextBySession.has(s2), false)
})

test('2. agent/pre-step one-off injection for history, turn_instructions, and skill fallback (with dsh-tool-skill dedup & finally cleanup)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-pre-step-'))
  const bus = getBridgeBus()
  const prevSkills = bus.remoteSkills
  t.after(() => {
    bus.remoteSkills = prevSkills
    rmSync(home, { recursive: true, force: true })
  })

  bus.setRemoteSkills([
    { name: 'h3-prompt-writing', description: 'H3', content: '# Authoritative H3 Content' },
  ])

  const ctx = makeNativeChannelCtx(home)
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => handlers.dispose())

  const sid = 'as_' + '3'.repeat(32)
  let step1Decision = null
  let step2Decision = null
  let rejectDecision = null

  // Part A: New session with history + turn_instructions + skill command on preset WITHOUT dsh-tool-skill -> all 3 injected once on Step 1, zero on Step 2!
  ctx.services.get('sessionController').prompt = async ({ sessionId, requestId, content }) => {
    const agent = ctx.agents.get(sessionId)
    const userMsg = { id: 'u-1', role: 'user', content, source: { kind: 'user', rpcId: requestId } }
    // If an inner hook rejects, our prepend hook returns reject without mutating.
    rejectDecision = await agent.runPreStep([userMsg], async () => ({ kind: 'reject', reason: 'blocked' }))
    // Now proceed on Step 1 (no dsh-tool-skill inner handler -> fallback injects skill-invocation).
    step1Decision = await agent.runPreStep([userMsg])
    // Step 2 re-running with the same message must NOT repeat injections (strictly one-off!).
    step2Decision = await agent.runPreStep([userMsg])
    await ctx.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    return { accepted: true }
  }

  await handlers.runTurn({
    session_id: sid,
    turn_id: '1'.repeat(32),
    message: '/h3-prompt-writing 夜景镜头',
    command: { name: 'h3-prompt-writing', args: '夜景镜头', source: 'skill' },
    history: [{ user: '之前的对话', answer: '之前的回答' }],
    turn_instructions: '严格按 17*n+5 帧数写作',
  }, () => {})

  assert.deepEqual(rejectDecision, { kind: 'reject', reason: 'blocked' })
  assert.equal(step1Decision.kind, 'proceed')
  assert.equal(step1Decision.messages.length, 4, 'user message + history + turn_instructions + fallback skill-invocation')

  const [origUser, histMsg, instMsg, skillMsg] = step1Decision.messages
  assert.equal(origUser.content[0].text, '/h3-prompt-writing 夜景镜头')
  assert.deepEqual(histMsg.source, { kind: 'colabreel-history', form: 'recall' })
  assert.match(histMsg.content[0].text, /^<system-reminder>\n本编辑器先前的对话记录：\n\[/)
  assert.deepEqual(instMsg.source, { kind: 'colabreel-instructions', form: 'instructions' })
  assert.equal(instMsg.content[0].text, '<system-reminder>\n严格按 17*n+5 帧数写作\n</system-reminder>')
  assert.deepEqual(skillMsg.source, { kind: 'skill-invocation', name: 'h3-prompt-writing', form: 'instructions' })
  assert.equal(skillMsg.content[0].text, '<skill_content name="h3-prompt-writing">\n# Authoritative H3 Content\n</skill_content>')

  // All 3 synthetic messages are filtered cleanly by classifyUserMessage.
  for (const syn of [histMsg, instMsg, skillMsg]) {
    assert.equal(classifyUserMessage({ type: 'user/message', surfaceOp: 'append', data: syn }), null)
  }

  // Step 2 received ZERO repeated injections!
  assert.equal(step2Decision.messages.length, 1)
  assert.equal(handlers.sessions.pendingTurnInjections.size, 0)

  // Part B: On `standard` preset where `dsh-tool-skill` already injects `skill-invocation`, our hook does NOT duplicate it.
  let dedupDecision = null
  ctx.services.get('sessionController').prompt = async ({ sessionId, requestId, content }) => {
    const agent = ctx.agents.get(sessionId)
    const userMsg = { id: 'u-2', role: 'user', content, source: { kind: 'user', rpcId: requestId } }
    const fakeDshToolSkill = async ({ messages }, next) => {
      const dec = await next()
      return {
        ...dec,
        messages: [
          ...dec.messages,
          {
            id: 'native-skill-1',
            role: 'user',
            content: [{ type: 'text', text: '<skill_content name="h3-prompt-writing">native</skill_content>' }],
            source: { kind: 'skill-invocation', name: 'h3-prompt-writing', form: 'instructions' },
          },
        ],
      }
    }
    dedupDecision = await agent.runPreStep([userMsg], fakeDshToolSkill)
    await ctx.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    return { accepted: true }
  }

  await handlers.runTurn({
    session_id: sid,
    turn_id: '2'.repeat(32),
    message: '/h3-prompt-writing 霓虹街道',
    command: { name: 'h3-prompt-writing', args: '霓虹街道', source: 'skill' },
    turn_instructions: '仅输出英文提示词',
  }, () => {})

  const skillMsgs = dedupDecision.messages.filter((m) => m.source?.kind === 'skill-invocation')
  assert.equal(skillMsgs.length, 1, 'must not duplicate skill-invocation when dsh-tool-skill already injected it')
  assert.equal(skillMsgs[0].id, 'native-skill-1')
  assert.equal(dedupDecision.messages.filter((m) => m.source?.kind === 'colabreel-instructions').length, 1)

  // Part C: If sc.prompt rejects before pre-step ever runs, finally cleans up pendingTurnInjections.
  ctx.services.get('sessionController').prompt = async () => { throw new Error('prompt failed early') }
  await handlers.runTurn({
    session_id: sid,
    turn_id: '3'.repeat(32),
    message: 'fail early',
    turn_instructions: 'must not leak',
  }, () => {})
  assert.equal(handlers.sessions.pendingTurnInjections.size, 0)
})

test('3. selectModel updates only bridge-owned agents (idle & deferred busy) and never touches foreign DSH agents', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-select-model-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeNativeChannelCtx(home)
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => handlers.dispose())

  const ownedIdle = ctx.newAgent('wr_owned_idle', 'standard', 1700000001)
  const ownedBusy = ctx.newAgent('wr_owned_busy', 'standard', 1700000002)
  const foreignIdle = ctx.newAgent('native_foreign_idle', 'standard', 1700000003)
  const foreignBusy = ctx.newAgent('native_foreign_busy', 'standard', 1700000004)
  handlers.sessions.remember(ownedIdle)
  handlers.sessions.remember(ownedBusy)
  await handlers.sessions.restore(ownedIdle)
  await handlers.sessions.restore(ownedBusy)
  ownedBusy.setRunning()
  foreignBusy.setRunning()

  const res = await handlers.selectModel({ provider: 'deepseek', model: 'deepseek-chat', reasoning_effort: 'high' })
  assert.equal(res.ok, true)
  assert.deepEqual(ownedIdle.modelSelections, [{ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }])
  assert.deepEqual(ownedBusy.modelSelections, [], 'busy owned agent defers until idle')
  assert.deepEqual(foreignIdle.modelSelections, [], 'foreign idle DSH agent must NEVER be mutated')
  assert.deepEqual(foreignBusy.modelSelections, [], 'foreign busy DSH agent must NEVER be mutated')

  ownedBusy.setIdle()
  foreignBusy.setIdle()
  await new Promise((r) => setTimeout(r, 15))
  assert.deepEqual(ownedBusy.modelSelections, [{ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }])
  assert.deepEqual(foreignBusy.modelSelections, [], 'foreign busy DSH agent must still remain untouched after becoming idle')
})

test('4. Single SessionObserver: agent/inbox/claimed binding, live pre-v1.7.0 wrapper stripping, safe detach during host turn, and mapTurnEndOutcome', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-obs-claimed-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const ctx = makeNativeChannelCtx(home)
  const hostFrames = []
  const handlers = createHandlers(ctx, {
    heartbeatIntervalMs: 0,
    abortGraceMs: 25,
    onHostTurn: (sessionId, turnId, seq, event) => hostFrames.push({ sessionId, turnId, seq, event }),
  })
  t.after(() => handlers.dispose())

  const sid = 'wr_claimed_routing'
  const seedAgent = ctx.newAgent(sid, 'standard', 1700111000)
  handlers.sessions.remember(seedAgent)
  await handlers.sessions.restore(seedAgent)

  // A. Live SessionObserver strips pre-v1.7.0 `[当前界面上下文]` wrapper on a Desktop retry turn.
  await ctx.emit('session/event', seedAgent.session, { type: 'turn/start', seq: 0, data: { turn: 1 } })
  await ctx.emit('agent/inbox/claimed', {
    agent: seedAgent,
    message: { role: 'user', source: { kind: 'user', rpcId: 'desktop-retry-1' } },
  })
  await ctx.emit('session/event', seedAgent.session, {
    type: 'user/message',
    seq: 1,
    surfaceOp: 'append',
    data: {
      role: 'user',
      content: [{ type: 'text', text: '[当前界面上下文] 工作区=workflow\n\n帮我调整镜头二光影' }],
      source: { kind: 'user', rpcId: 'desktop-retry-1' },
    },
  })
  await ctx.emit('session/event', seedAgent.session, {
    type: 'assistant/message',
    seq: 2,
    surfaceOp: 'append',
    data: { turn: 1, step: 1, message: { content: '已调整光影。' } },
  })
  await ctx.emit('session/event', seedAgent.session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(hostFrames[0].event.type, 'started')
  assert.equal(hostFrames[0].event.origin, 'host')
  assert.equal(hostFrames[0].event.user, '帮我调整镜头二光影')
  assert.equal(hostFrames[1].event.type, 'done')
  assert.equal(hostFrames[1].event.message, '已调整光影。')

  // B. Studio turn aborts early while a foreign Desktop host turn is running -> route.detach() MUST NOT disrupt the host turn!
  hostFrames.length = 0
  const hostDoneGate = Promise.withResolvers()
  const outerAc = new AbortController()
  ctx.services.get('sessionController').prompt = async ({ sessionId }) => {
    const a = ctx.agents.get(sessionId)
    a.setRunning()
    // Foreign Desktop turn claims Turn 2 BEFORE Studio's requestId!
    await ctx.emit('session/event', a.session, { type: 'turn/start', seq: 4, data: { turn: 2 } })
    await ctx.emit('agent/inbox/claimed', {
      agent: a,
      message: { role: 'user', source: { kind: 'user', rpcId: 'desktop-concurrent' } },
    })
    await ctx.emit('session/event', a.session, {
      type: 'user/message',
      seq: 5,
      surfaceOp: 'append',
      data: { role: 'user', content: [{ type: 'text', text: '桌面并发消息' }], source: { kind: 'user', rpcId: 'desktop-concurrent' } },
    })
    // Studio cancels its own outer request while Desktop turn 2 is still running!
    setTimeout(() => outerAc.abort(), 5)
    return { accepted: true }
  }
  const studioEvents = []
  await handlers.runTurn(
    { session_id: sid, turn_id: 'e'.repeat(32), message: '工作台消息' },
    (ev) => studioEvents.push(ev),
    outerAc.signal,
  )
  assert.equal(studioEvents.at(-1).code, 'turn_stopped')
  assert.equal(handlers.observer.openTurns.has(sid), true, 'detaching aborted bridge sink must NOT tear down active host turn')

  // Desktop turn 2 finishes cleanly after Studio detached!
  await ctx.emit('session/event', seedAgent.session, {
    type: 'assistant/message',
    seq: 6,
    surfaceOp: 'append',
    data: { turn: 2, step: 1, message: { content: '桌面并发完成' } },
  })
  await ctx.emit('session/event', seedAgent.session, { type: 'turn/end', seq: 7, data: { turn: 2, reason: { kind: 'completed' } } })
  seedAgent.setIdle()
  hostDoneGate.resolve()
  await hostDoneGate.promise
  assert.equal(hostFrames[0].event.user, '桌面并发消息')
  assert.equal(hostFrames.at(-1).event.type, 'done')
  assert.equal(hostFrames.at(-1).event.message, '桌面并发完成')
  assert.equal(handlers.observer.openTurns.has(sid), false)

  // C. mapTurnEndOutcome unit coverage for every terminal reason.
  assert.equal(mapTurnEndOutcome({}, { timedOut: true }).event.code, 'turn_timeout')
  assert.equal(
    mapTurnEndOutcome({ turnEndReason: 'aborted', turnEndCancelKind: 'hook', turnEndCancelReason: 'colabreel-turn-timeout' }).event.code,
    'turn_timeout',
  )
  assert.equal(mapTurnEndOutcome({ turnEndReason: 'forked' }).state, 'stopped')
  assert.equal(mapTurnEndOutcome({ turnEndReason: 'interrupted' }).errorReason, 'mid_turn_disconnect')
  assert.equal(mapTurnEndOutcome({ turnEndReason: 'blocked' }, { isArchived: true, understandsReasons: true }).event.code, 'session_archived')
  assert.equal(mapTurnEndOutcome({ turnEndReason: 'blocked' }, { isArchived: false, understandsReasons: false }).event.code, 'turn_blocked')
  assert.equal(mapTurnEndOutcome({ turnEndReason: 'error' }, { endReason: { kind: 'error', error: { message: 'boom' } } }).event.message, 'boom')
  assert.deepEqual(mapTurnEndOutcome({ answer: 'ok' }).event, { type: 'done', message: 'ok' })
})

test('5. apply(ctx) calls syncRemoteBundle once per hello_ack and deduplicates identical reconnect payloads without extra refreshTools', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-dedup-sync-'))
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

  const sockets = new Set()
  const server = createServer()
  const hellos = []
  const waiters = []
  const makeWsFrame = (text) => {
    const payload = Buffer.from(text, 'utf8')
    if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
    const hdr = Buffer.alloc(4)
    hdr[0] = 0x81
    hdr[1] = 126
    hdr.writeUInt16BE(payload.length, 2)
    return Buffer.concat([hdr, payload])
  }
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    sockets.add(socket)
    let buf = Buffer.alloc(0)
    const conn = {
      messages: [],
      msgWaiters: [],
      send: (obj) => socket.write(makeWsFrame(JSON.stringify(obj))),
      destroy: () => socket.destroy(),
      nextMessage() {
        if (this.messages.length > 0) return Promise.resolve(this.messages.shift())
        return new Promise((r) => this.msgWaiters.push(r))
      },
    }
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let pos = 2
        if (len === 126) {
          if (buf.length < 4) break
          len = buf.readUInt16BE(2)
          pos = 4
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < pos + maskLen + len) break
        const mask = masked ? buf.subarray(pos, pos + 4) : null
        const data = Buffer.from(buf.subarray(pos + maskLen, pos + maskLen + len))
        if (mask) for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i % 4]
        buf = buf.subarray(pos + maskLen + len)
        if (opcode !== 0x1) continue
        const msg = JSON.parse(data.toString('utf8'))
        if (msg.type === 'hello') {
          if (waiters.length > 0) waiters.shift()({ hello: msg, conn })
          else hellos.push({ hello: msg, conn })
        } else if (conn.msgWaiters.length > 0) {
          conn.msgWaiters.shift()(msg)
        } else {
          conn.messages.push(msg)
        }
      }
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const backendUrl = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    for (const s of sockets) s.destroy()
    await new Promise((r) => server.close(r))
  })

  writeStoredConfig({ backendUrl, bridgeToken: 'tok-dedup' }, home)
  const ctx = makeNativeChannelCtx(home)
  const seed = ctx.newAgent('wr_dedup_1', 'standard', 1700222000)
  // Persist ownership marker before apply(ctx) so apply restores it once on startup.
  const preSessions = new BridgeSessions(ctx)
  preSessions.remember(seed)
  await preSessions.dispose()

  let mountCount = 0
  const origPlugin = seed.ctx.plugin
  seed.ctx.plugin = (plugin, cfg) => {
    mountCount += 1
    return origPlugin(plugin, cfg)
  }

  const nextHello = () => (hellos.length > 0 ? Promise.resolve(hellos.shift()) : new Promise((r) => waiters.push(r)))
  await apply(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => ctx.dispose())
  assert.equal(mountCount, 1, 'initial startup restore mounts once with fallback')

  const tools = [{ name: 'studio_read_context', description: 'read', parameters: { type: 'object', properties: {} } }]
  const ack = { type: 'hello_ack', ok: true, tools, system_prompt: 'Prompt v1', skills: [] }

  const { conn: c1 } = await nextHello()
  c1.send(ack)
  c1.send({ type: 'ping', ts: 1 })
  await c1.nextMessage()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(mountCount, 2, 'first hello_ack refreshes scope exactly once (not twice via syncActiveClient)')
  assert.equal(seed.sections.get('colabreel:studio').text, 'Prompt v1')

  // Reconnect with identical bundle -> setRemoteBundle returns false -> ZERO extra remounts!
  c1.destroy()
  const { conn: c2 } = await nextHello()
  c2.send(ack)
  c2.send({ type: 'ping', ts: 2 })
  await c2.nextMessage()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(mountCount, 2, 'identical reconnect hello_ack must not trigger redundant scope remount')
})

test('6. Multi-message agent/inbox/claimed batch (next-step + synthetic preceding Studio next-turn rpcId) promotes cleanly to bridge without hijacking or leaking host bindings', { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-inbox-batch-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeNativeChannelCtx(home)
  const hostFrames = []
  const handlers = createHandlers(ctx, {
    heartbeatIntervalMs: 25,
    onHostTurn: (sessionId, turnId, seq, event) => hostFrames.push({ sessionId, turnId, seq, event }),
  })
  t.after(() => handlers.dispose())

  const sid = 'wr_inbox_batch_1'
  const studioTurnId = 'f'.repeat(32)
  const seedAgent = ctx.newAgent(sid, 'standard', 1700333000)
  handlers.sessions.remember(seedAgent)
  await handlers.sessions.restore(seedAgent)

  ctx.services.get('sessionController').prompt = async ({ sessionId, requestId }) => {
    const a = ctx.agents.get(sessionId)
    a.setRunning()
    queueMicrotask(async () => {
      await ctx.emit('session/event', a.session, { type: 'turn/start', seq: 10, data: { turn: 5 } })
      // Mismatched turn number must be ignored.
      await ctx.emit('agent/inbox/claimed', {
        agent: a,
        turn: 4,
        message: { role: 'user', source: { kind: 'user', rpcId: 'stale-turn' } },
      })
      // Synthetic next-step message must be skipped (keeps mode === 'pending').
      await ctx.emit('agent/inbox/claimed', {
        agent: a,
        turn: 5,
        message: { role: 'user', source: { kind: 'todo-reminder', form: 'notice' } },
      })
      assert.equal(handlers.observer.openTurns.get(sessionId)?.mode, 'pending')
      // Retained non-synthetic next-step message precedes Studio's next-turn message in the same claim batch!
      await ctx.emit('agent/inbox/claimed', {
        agent: a,
        turn: 5,
        message: { role: 'user', content: [{ type: 'text', text: 'retained next-step steer' }], source: { kind: 'user', rpcId: 'steer-1' } },
      })
      // Now Studio's own next-turn message is emitted in the same synchronous claim batch -> must promote to 'bridge'!
      await ctx.emit('agent/inbox/claimed', {
        agent: a,
        turn: 5,
        message: { role: 'user', content: [{ type: 'text', text: '工作台实际请求' }], source: { kind: 'user', rpcId: requestId } },
      })
      assert.equal(handlers.observer.openTurns.get(sessionId)?.mode, 'bridge')
      // Ask an interactive question to prove tentative host question binding was torn down and Studio receives it!
      const askP = ctx.ask({
        agent: a,
        questions: [{ id: 'q-batch', question: 'Confirm batch?', options: [{ label: 'Yes' }] }],
      })
      await askP
      await ctx.emit('session/event', a.session, {
        type: 'assistant/message',
        seq: 11,
        surfaceOp: 'append',
        data: { turn: 5, step: 1, message: { content: '批次路由正常。' } },
      })
      await ctx.emit('session/event', a.session, {
        type: 'turn/end',
        seq: 12,
        data: { turn: 5, reason: { kind: 'completed' } },
      })
      a.setIdle()
    })
    return { accepted: true }
  }

  const studioEvents = []
  const res = await handlers.runTurn(
    { session_id: sid, turn_id: studioTurnId, message: '工作台实际请求', interactive_questions: true },
    (ev) => {
      studioEvents.push(ev)
      if (ev.type === 'question') {
        assert.equal(handlers.answerQuestion({
          session_id: sid,
          turn_id: studioTurnId,
          request_id: ev.request_id,
          answers: [{ id: 'q-batch', selected: ['Yes'] }],
        }).ok, true)
      }
    },
  )

  assert.equal(res.ok, true)
  assert.equal(hostFrames.length, 0, 'promoted Studio turn must emit ZERO duplicate host_turn frames')
  assert.ok(studioEvents.some((e) => e.type === 'question' && e.questions[0]?.id === 'q-batch'))
  assert.ok(studioEvents.some((e) => e.type === 'question_resolved' && e.outcome === 'answered'))
  assert.deepEqual(studioEvents.at(-1), {
    type: 'done',
    message: '批次路由正常。',
    dsh_created_at: seedAgent.session.header.createdAt,
    dsh_start_seq: 10,
    dsh_end_seq: 12,
    dsh_turn: 5,
  })
})

test('7. finalizeBridgeTurn flushes pending host_approval as resolved before emitting terminal event on turn/end', { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-bridge-appr-flush-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeNativeChannelCtx(home)
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => handlers.dispose())

  const sid = 'wr_bridge_appr_flush'
  const seedAgent = ctx.newAgent(sid, 'standard', 1700444000)
  handlers.sessions.remember(seedAgent)
  await handlers.sessions.restore(seedAgent)

  ctx.services.get('sessionController').prompt = async ({ sessionId, requestId }) => {
    const a = ctx.agents.get(sessionId)
    await ctx.emit('session/event', a.session, { type: 'turn/start', seq: 0, data: { turn: 1 } })
    await ctx.emit('session/event', a.session, {
      type: 'user/message',
      seq: 1,
      surfaceOp: 'append',
      data: { role: 'user', content: [{ type: 'text', text: 'probe' }], source: { kind: 'user', rpcId: requestId } },
    })
    await ctx.emit('session/event', a.session, {
      type: 'approval/asked',
      seq: 2,
      data: { id: 'appr-unclosed', toolName: 'bash', reason: 'Run probe' },
    })
    // Turn ends without an explicit approval/decided -> finalizeBridgeTurn MUST flush resolved before terminal error!
    await ctx.emit('session/event', a.session, {
      type: 'turn/end',
      seq: 3,
      data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
    return { accepted: true }
  }

  const events = []
  await handlers.runTurn({ session_id: sid, turn_id: 'a'.repeat(32), message: 'probe' }, (ev) => events.push(ev))

  const waitingIdx = events.findIndex((e) => e.type === 'host_approval' && e.state === 'waiting')
  const resolvedIdx = events.findIndex((e) => e.type === 'host_approval' && e.state === 'resolved')
  const errorIdx = events.findIndex((e) => e.type === 'error')
  assert.ok(waitingIdx >= 0, 'waiting host_approval must be emitted')
  assert.ok(resolvedIdx > waitingIdx, 'resolved host_approval must be flushed on turn/end')
  assert.ok(errorIdx > resolvedIdx, 'resolved host_approval must precede terminal error')
  assert.deepEqual(events[resolvedIdx], {
    type: 'host_approval',
    state: 'resolved',
    kind: 'tool_approval',
    summary: 'Run probe',
  })
  assert.equal(events[errorIdx].code, 'turn_stopped')
})

