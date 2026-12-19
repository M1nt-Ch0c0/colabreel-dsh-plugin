import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { ColabReelBridgeClient } from '../lib/bridge-client.mjs'
import { BridgeSessions } from '../lib/bridge-sessions.mjs'
import { writeStoredConfig } from '../lib/config.mjs'
import { classifyUserMessage } from '../lib/session-observer.mjs'
import { createHandlers } from '../lib/handlers.mjs'
import { apply } from '../lib/index.mjs'
import { getBridgeBus, getSessionTurnEpochs, getTurnEpoch } from '../lib/shared.mjs'

const HEX32_RE = /^[a-f0-9]{32}$/

function makeObserverTestCtx(home) {
  const listeners = new Map()
  const agents = new Map()
  const goalsByAgent = new Map()
  const pauseCalls = []
  const disposers = []
  let selected = { provider: 'deepseek', model: 'deepseek-reasoner' }

  const emit = async (name, ...args) => {
    for (const fn of [...(listeners.get(name) || [])]) {
      await fn(...args)
    }
  }

  function newAgent(id, preset = 'standard', createdAt = Date.now()) {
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
    const agent = {
      id,
      preset,
      tools,
      contexts,
      skills,
      status: 'idle',
      cancelCauses: [],
      session: { id, header: { id, createdAt, agentPreset: preset } },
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

  const goalsService = {
    get: (agent) => goalsByAgent.get(agent) ?? null,
    setState(agent, state) {
      goalsByAgent.set(agent, state)
    },
    async pause(agent, { id, revision }) {
      pauseCalls.push({ sessionId: agent.id, id, revision })
      const cur = goalsByAgent.get(agent)
      if (cur && cur.id === id) {
        goalsByAgent.set(agent, { ...cur, phase: 'paused', activation: 'disarmed', revision: revision + 1 })
      }
    },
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
      list: () => [
        { name: 'goal', description: 'Autonomous goal mode', input: { hint: '<objective>' }, source: 'host' },
        { name: 'compact', description: 'Compact session', input: null, source: 'host' },
      ],
      find: (_agent, name) => (name === 'goal' || name === 'compact' ? { name } : null),
      execute: async () => ({ commandId: 'cmd-1', result: { kind: 'success', text: 'ok' } }),
    }],
    ['goals', goalsService],
    ['agents', {
      list: () => [...agents.values()],
      get: (id) => agents.get(id),
    }],
  ])

  const ctx = {
    get: (k) => services.get(k),
    services,
    agents,
    goalsService,
    pauseCalls,
    emit,
    preStep(payload) {
      const steps = [...(listeners.get('agent/pre-step') ?? [])]
      const next = async () => steps.length ? steps.shift()(payload, next) : { kind: 'enter', messages: payload.messages }
      return next()
    },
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
  return ctx
}

test('1. Studio /goal command + 0ms race & async multi-round goal-round-driver continuations filter synthetic user/messages and project rich blocks', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-obs-goal-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeObserverTestCtx(home)

  const hostFrames = []
  const handlers = createHandlers(ctx, {
    heartbeatIntervalMs: 0,
    onHostTurn: (sessionId, turnId, seq, event) => {
      hostFrames.push({ sessionId, turnId, seq, event })
    },
  })
  t.after(() => handlers.dispose())

  const sid = 'wr_goal_movie_01'
  let round1FinishedResolve
  const round1Finished = new Promise((r) => { round1FinishedResolve = r })

  // Simulate DSH `/goal <obj>`: emits standalone command/run + command/done AND triggers Goal Round 1's
  // `turn/start` synchronously (0ms race BEFORE cmdSvc.execute returns or runSessionTurn's finally runs!).
  ctx.services.get('commands').execute = async (agent, line) => {
    assert.equal(line, '/goal 完成三镜头赛博雨夜短片')
    await ctx.emit('session/event', agent.session, {
      type: 'command/run',
      seq: 0,
      data: { commandId: 'cmd-goal-1', name: 'goal', args: ' 完成三镜头赛博雨夜短片', source: { kind: 'user' } },
    })
    ctx.goalsService.setState(agent, {
      id: 'goal-1',
      revision: 1,
      objective: '完成三镜头赛博雨夜短片',
      phase: 'active',
      activation: 'armed',
    })
    // 0ms race: goal-round-driver opens turn: 1 immediately before command/done and before runSessionTurn finally!
    agent.setRunning()
    await ctx.emit('session/event', agent.session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    await ctx.emit('session/event', agent.session, {
      type: 'command/done',
      seq: 2,
      data: { commandId: 'cmd-goal-1', kind: 'success', text: 'Goal created\nStatus: active\nRounds: 0/256' },
    })

    // Drive Round 1 + Round 2 asynchronously right after `/goal` command returns.
    queueMicrotask(async () => {
      // Step 1 of Round 1: multiple synthetic context user/messages fire BEFORE and AFTER the real goal user/message!
      await ctx.emit('session/event', agent.session, { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } })
      await ctx.emit('session/event', agent.session, {
        type: 'user/message',
        seq: 4,
        surfaceOp: 'append',
        data: {
          role: 'user',
          content: [{ type: 'text', text: '<runtime_context>cwd=/tmp</runtime_context>' }],
          source: { kind: 'runtime-context', form: 'snapshot' },
        },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'user/message',
        seq: 5,
        surfaceOp: 'append',
        data: {
          role: 'user',
          content: [{ type: 'text', text: '<skills>h3-prompt-writing</skills>' }],
          source: { kind: 'skill-catalog', form: 'catalog' },
        },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'user/message',
        seq: 6,
        surfaceOp: { op: 'replace', startSeq: 4, endSeq: 5 },
        data: {
          role: 'user',
          content: [{ type: 'text', text: 'SHOULD BE IGNORED DUE TO REPLACE SURFACE OP' }],
          source: { kind: 'user' },
        },
      })
      // Actual goal round wakeup message (raw XML must NOT leak; must map to `继续执行目标` with `origin: 'goal'`)!
      await ctx.emit('session/event', agent.session, {
        type: 'user/message',
        seq: 7,
        surfaceOp: 'append',
        data: {
          role: 'user',
          content: [{ type: 'text', text: '<goal_round>\nObjective: "完成三镜头赛博雨夜短片"\nRound: 1/256\n</goal_round>' }],
          source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 },
        },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'user/message',
        seq: 8,
        surfaceOp: 'append',
        data: {
          role: 'user',
          content: [{ type: 'text', text: '<tool_goal_notice>active</tool_goal_notice>' }],
          source: { kind: 'tool-goal', form: 'notice' },
        },
      })

      // Stream reasoning + text + plan + studio tool call/result in Round 1
      await ctx.emit('agent/assistant-stream', {
        agent,
        frame: { type: 'start', attemptId: 'g1:1', revision: 1, turn: 1, step: 1 },
      })
      await ctx.emit('agent/assistant-stream', {
        agent,
        frame: { type: 'chunk', attemptId: 'g1:1', revision: 1, index: 0, chunk: { type: 'reasoning-delta', index: 0, text: '先读取工作台上下文' } },
      })
      await ctx.emit('agent/assistant-stream', {
        agent,
        frame: { type: 'chunk', attemptId: 'g1:1', revision: 1, index: 1, chunk: { type: 'text-delta', index: 1, text: '正在规划三个镜头…' } },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'assistant/message',
        seq: 9,
        data: {
          turn: 1,
          step: 1,
          message: {
            content: [
              { type: 'reasoning', text: '先读取工作台上下文' },
              { type: 'text', text: '正在规划三个镜头…' },
              { type: 'tool-call', id: 'tc-1', name: 'studio_edit_workflow', arguments: '{"operations":[]}' },
            ],
            usage: { cacheReadTokens: 64, inputTokens: 16 },
          },
        },
      })
      await ctx.emit('agent/assistant-stream', {
        agent,
        frame: { type: 'end', attemptId: 'g1:1', revision: 1, index: 2, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 9 } },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'todo/write',
        seq: 10,
        data: { todos: [{ id: 's1', content: '创建三镜头工作流', status: 'in_progress' }] },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'tool/call',
        seq: 11,
        data: { turn: 1, step: 1, callId: 'tc-1', name: 'studio_edit_workflow', arguments: '{"operations":[]}' },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'tool/result',
        seq: 12,
        data: {
          turn: 1,
          step: 1,
          message: { toolCallId: 'tc-1', isError: false, content: [{ type: 'text', text: JSON.stringify({ summary: '已写入 3 个分镜节点' }) }] },
        },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'assistant/message',
        seq: 13,
        data: {
          turn: 1,
          step: 2,
          message: { content: [{ type: 'text', text: '第 1 轮分镜骨架已完成。' }] },
        },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'turn/end',
        seq: 14,
        data: { turn: 1, reason: { kind: 'completed' } },
      })
      agent.setIdle()

      // Async flush checkpoint before Goal Round 2 starts:
      await delay(10)
      agent.setRunning()
      await ctx.emit('session/event', agent.session, { type: 'turn/start', seq: 15, data: { turn: 2 } })
      await ctx.emit('session/event', agent.session, {
        type: 'user/message',
        seq: 16,
        surfaceOp: 'append',
        data: {
          role: 'user',
          content: [{ type: 'text', text: '<skill_content>...</skill_content>' }],
          source: { kind: 'skill-invocation', form: 'instructions' },
        },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'user/message',
        seq: 17,
        surfaceOp: 'append',
        data: {
          role: 'user',
          content: [{ type: 'text', text: '<goal_round>Round: 2/256</goal_round>' }],
          source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 2 },
        },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'assistant/message',
        seq: 18,
        data: {
          turn: 2,
          step: 1,
          message: { content: [{ type: 'text', text: '第 2 轮已完成全部润色并结束目标。' }] },
        },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'turn/end',
        seq: 19,
        data: { turn: 2, reason: { kind: 'completed' } },
      })
      agent.setIdle()
      round1FinishedResolve()
    })

    return { commandId: 'cmd-goal-1', result: { kind: 'success', text: 'Goal created\nStatus: active\nRounds: 0/256' } }
  }

  const studioCmdEvents = []
  const cmdRes = await handlers.runTurn(
    {
      session_id: sid,
      turn_id: '0'.repeat(32),
      message: '/goal 完成三镜头赛博雨夜短片',
      command: { name: 'goal', args: '完成三镜头赛博雨夜短片', source: 'host' },
    },
    (ev) => studioCmdEvents.push(ev),
  )
  const createdAt = ctx.agents.get(sid).session.header.createdAt
  assert.equal(cmdRes.ok, true)
  assert.equal(studioCmdEvents[0].type, 'session')
  assert.equal(studioCmdEvents[0].dsh_created_at, createdAt)
  assert.deepEqual(studioCmdEvents.at(-1), {
    type: 'done',
    message: 'Goal created\nStatus: active\nRounds: 0/256',
    dsh_created_at: createdAt,
    dsh_start_seq: 0,
    dsh_end_seq: 2,
  })
  assert.deepEqual(cmdRes.data, {
    settled: true,
    dsh_created_at: createdAt,
    dsh_start_seq: 0,
    dsh_end_seq: 2,
  })

  await round1Finished

  // Group emitted hostFrames by turnId; verify NO duplicate standalone command host_turn was emitted!
  const byTurn = new Map()
  for (const frame of hostFrames) {
    assert.equal(frame.sessionId, sid)
    assert.match(frame.turnId, HEX32_RE, 'minted turn_id MUST be 32 lowercase hex chars')
    if (!byTurn.has(frame.turnId)) byTurn.set(frame.turnId, [])
    byTurn.get(frame.turnId).push(frame)
  }
  assert.equal(byTurn.size, 2, 'must emit exactly 2 observed host turns (Round 1 and Round 2)')

  const [round1Frames, round2Frames] = [...byTurn.values()]
  assert.deepEqual(round1Frames.map((f) => f.seq), round1Frames.map((_, idx) => idx))
  assert.deepEqual(round1Frames[0].event, {
    type: 'started',
    user: '继续执行目标',
    origin: 'goal',
    model: 'deepseek-reasoner',
    dsh_created_at: createdAt,
    dsh_start_seq: 1,
    dsh_turn: 1,
  })
  assert.ok(round1Frames.some((f) => f.event.type === 'thinking_delta' && f.event.text === '先读取工作台上下文'))
  // Streamed reasoning in step 1 must NOT emit a duplicate full `thinking` block.
  assert.equal(round1Frames.filter((f) => f.event.type === 'thinking').length, 0)
  assert.ok(round1Frames.some((f) => f.event.type === 'text_delta' && f.event.text === '正在规划三个镜头…'))
  assert.ok(round1Frames.some((f) => f.event.type === 'assistant_segment' && f.event.text === '正在规划三个镜头…'))
  assert.ok(round1Frames.some((f) => f.event.type === 'plan' && f.event.items[0]?.content === '创建三镜头工作流'))
  assert.ok(round1Frames.some((f) => f.event.type === 'tool_call' && f.event.name === 'studio_edit_workflow'))
  assert.ok(round1Frames.some((f) => f.event.type === 'tool_result' && f.event.summary === '已写入 3 个分镜节点'))
  assert.ok(round1Frames.some((f) => f.event.type === 'usage' && f.event.hit === 64 && f.event.miss === 16))
  assert.deepEqual(round1Frames.at(-1).event, {
    type: 'done',
    message: '第 1 轮分镜骨架已完成。',
    dsh_created_at: createdAt,
    dsh_start_seq: 1,
    dsh_end_seq: 14,
    dsh_turn: 1,
  })

  assert.deepEqual(round2Frames.map((f) => f.seq), [0, 1])
  assert.deepEqual(round2Frames[0].event, {
    type: 'started',
    user: '继续执行目标',
    origin: 'goal',
    model: 'deepseek-reasoner',
    dsh_created_at: createdAt,
    dsh_start_seq: 15,
    dsh_turn: 2,
  })
  assert.deepEqual(round2Frames[1].event, {
    type: 'done',
    message: '第 2 轮已完成全部润色并结束目标。',
    dsh_created_at: createdAt,
    dsh_start_seq: 15,
    dsh_end_seq: 19,
    dsh_turn: 2,
  })
})

test('2. Direct DSH Desktop prompts, image/retry/waking triggers, standalone host commands (/goal pause, /compact), forked session projection, and foreign session isolation', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-obs-desktop-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeObserverTestCtx(home)

  const hostFrames = []
  const handlers = createHandlers(ctx, {
    heartbeatIntervalMs: 0,
    onHostTurn: (sessionId, turnId, seq, event) => {
      hostFrames.push({ sessionId, turnId, seq, event })
    },
  })
  t.after(() => handlers.dispose())

  // A. Foreign non-Studio DSH session MUST never leak into hostFrames.
  const foreign = ctx.newAgent('session-foreign-desktop', 'standard')
  await ctx.emit('session/event', foreign.session, { type: 'turn/start', data: { turn: 1 } })
  await ctx.emit('session/event', foreign.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { role: 'user', content: [{ type: 'text', text: 'Private local chat' }], source: { kind: 'user' } },
  })
  await ctx.emit('session/event', foreign.session, {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { content: 'Private answer' } },
  })
  await ctx.emit('session/event', foreign.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await ctx.emit('session/event', foreign.session, {
    type: 'command/run',
    data: { commandId: 'c-priv', name: 'compact', args: '' },
  })
  await ctx.emit('session/event', foreign.session, {
    type: 'command/done',
    data: { commandId: 'c-priv', kind: 'success', text: 'Private compacted' },
  })
  assert.equal(hostFrames.length, 0, 'foreign DSH session events must be completely ignored')

  // Seed a Studio-owned session.
  const sid = 'cr_' + '2'.repeat(32)
  await handlers.runTurn({ session_id: sid, turn_id: '1'.repeat(32), message: '初始化会话' }, () => {})
  assert.equal(hostFrames.length, 0, 'Studio-originated sc.prompt turn must not double-emit as host_turn')
  const ownedAgent = ctx.agents.get(sid)

  // B. Direct DSH Desktop human prompt (`source: { kind: 'user' }` without Studio rpcId).
  await ctx.emit('session/event', ownedAgent.session, { type: 'turn/start', data: { turn: 2 } })
  await ctx.emit('session/event', ownedAgent.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: {
      role: 'user',
      content: [{ type: 'text', text: '在桌面端继续把镜头二改成特写' }],
      source: { kind: 'user', rpcId: 'desktop-rpc-99' },
    },
  })
  await ctx.emit('session/event', ownedAgent.session, {
    type: 'assistant/message',
    data: { turn: 2, step: 1, message: { content: '已在桌面端改成特写。' } },
  })
  await ctx.emit('session/event', ownedAgent.session, {
    type: 'turn/end',
    data: { turn: 2, reason: { kind: 'completed' } },
  })

  // C. Image-only Desktop prompt, retry prompt, non-human waking source, and no-user-message fallback.
  // C1: image-only
  await ctx.emit('session/event', ownedAgent.session, { type: 'turn/start', data: { turn: 3 } })
  await ctx.emit('session/event', ownedAgent.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'abc' }], source: { kind: 'user' } },
  })
  await ctx.emit('session/event', ownedAgent.session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })

  // C2: retry
  await ctx.emit('session/event', ownedAgent.session, { type: 'turn/start', data: { turn: 4 } })
  await ctx.emit('session/event', ownedAgent.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { role: 'user', content: [], source: { kind: 'retry' } },
  })
  await ctx.emit('session/event', ownedAgent.session, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })

  // C3: other waking source (`subagent-settled`)
  await ctx.emit('session/event', ownedAgent.session, { type: 'turn/start', data: { turn: 5 } })
  await ctx.emit('session/event', ownedAgent.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { role: 'user', content: [], source: { kind: 'subagent-settled' } },
  })
  await ctx.emit('session/event', ownedAgent.session, { type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } })

  // C4: assistant message without any preceding user/message -> fallback `继续对话`
  await ctx.emit('session/event', ownedAgent.session, { type: 'turn/start', data: { turn: 6 } })
  await ctx.emit('session/event', ownedAgent.session, {
    type: 'assistant/message',
    data: { turn: 6, step: 1, message: { content: '无用户消息直出' } },
  })
  await ctx.emit('session/event', ownedAgent.session, { type: 'turn/end', data: { turn: 6, reason: { kind: 'completed' } } })

  // D. Standalone Desktop commands (`/goal pause` success & `/compact` error).
  await ctx.emit('session/event', ownedAgent.session, {
    type: 'command/run',
    data: { commandId: 'desk-cmd-1', name: 'goal', args: ' pause ' },
  })
  await ctx.emit('session/event', ownedAgent.session, {
    type: 'command/done',
    data: { commandId: 'desk-cmd-1', kind: 'success', text: 'Goal paused' },
  })
  await ctx.emit('session/event', ownedAgent.session, {
    type: 'command/run',
    data: { commandId: 'desk-cmd-2', name: 'compact', args: '' },
  })
  await ctx.emit('session/event', ownedAgent.session, {
    type: 'command/done',
    data: { commandId: 'desk-cmd-2', kind: 'error', text: 'No compactable history' },
  })

  // E. Forked Studio session (`session-fork-1`) also streams Desktop turns!
  ctx.services.get('sessionController').fork = async () => {
    const child = ctx.newAgent('session-fork-1', 'standard', 1700555001)
    await ctx.emit('agent/created', { agent: child, source: 'startup' })
    return { sessionId: 'session-fork-1' }
  }
  const forked = await handlers.forkSession({ session_id: sid })
  assert.equal(forked.ok, true)
  const forkAgent = ctx.agents.get('session-fork-1')
  await ctx.emit('session/event', forkAgent.session, { type: 'turn/start', data: { turn: 1 } })
  await ctx.emit('session/event', forkAgent.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { role: 'user', content: [{ type: 'text', text: '在分叉会话里继续编辑' }], source: { kind: 'user' } },
  })
  await ctx.emit('session/event', forkAgent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

  const startedEvents = hostFrames.filter((f) => f.event.type === 'started')
  assert.equal(startedEvents.length, 8)
  assert.ok(hostFrames.every((f) => HEX32_RE.test(f.turnId)))

  assert.equal(startedEvents[0].event.origin, 'host')
  assert.equal(startedEvents[0].event.user, '在桌面端继续把镜头二改成特写')
  assert.equal(startedEvents[1].event.user, '发送了图片')
  assert.equal(startedEvents[2].event.origin, 'retry')
  assert.equal(startedEvents[2].event.user, '继续生成')
  assert.equal(startedEvents[3].event.user, '自动继续')
  assert.equal(startedEvents[4].event.user, '继续对话')

  const ownedCreatedAt = ownedAgent.session.header.createdAt
  assert.deepEqual(startedEvents[5].event, {
    type: 'started',
    user: '/goal pause',
    origin: 'host',
    model: 'deepseek-reasoner',
    command: { name: 'goal', args: 'pause', source: 'command' },
    dsh_created_at: ownedCreatedAt,
  })
  const pauseDone = hostFrames.find((f) => f.turnId === startedEvents[5].turnId && f.seq === 1)
  assert.deepEqual(pauseDone.event, { type: 'done', message: 'Goal paused', dsh_created_at: ownedCreatedAt })

  assert.deepEqual(startedEvents[6].event, {
    type: 'started',
    user: '/compact',
    origin: 'host',
    model: 'deepseek-reasoner',
    command: { name: 'compact', args: '', source: 'command' },
    dsh_created_at: ownedCreatedAt,
  })
  const compactErr = hostFrames.find((f) => f.turnId === startedEvents[6].turnId && f.seq === 1)
  assert.deepEqual(compactErr.event, { type: 'error', code: 'model_error', message: 'No compactable history', dsh_created_at: ownedCreatedAt })

  assert.equal(startedEvents[7].sessionId, 'session-fork-1')
  assert.equal(startedEvents[7].event.user, '在分叉会话里继续编辑')
})

test('3. Back-to-back turns without agent.status dropping to idle: Turn 1 (Studio sc.prompt) settles on turn/end and SessionObserver immediately captures Turn 2', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-obs-b2b-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeObserverTestCtx(home)

  const hostFrames = []
  const handlers = createHandlers(ctx, {
    heartbeatIntervalMs: 0,
    onHostTurn: (sessionId, turnId, seq, event) => {
      hostFrames.push({ sessionId, turnId, seq, event })
    },
  })
  t.after(() => handlers.dispose())

  const sid = 'wr_back_to_back'
  const turn2Gate = Promise.withResolvers()
  const turn2Started = Promise.withResolvers()

  ctx.services.get('sessionController').prompt = async ({ sessionId, requestId }) => {
    const agent = ctx.agents.get(sessionId)
    agent.setRunning() // Stays 'running' across BOTH Turn 1 and Turn 2!
    queueMicrotask(async () => {
      await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
      await ctx.emit('session/event', agent.session, {
        type: 'user/message',
        surfaceOp: 'append',
        data: { role: 'user', content: [{ type: 'text', text: 'Studio turn 1' }], source: { kind: 'user', rpcId: requestId } },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'assistant/message',
        data: { turn: 1, step: 1, message: { content: 'Studio Turn 1 Answer' } },
      })
      // Turn 1 ends -> ReactLoopAgent immediately kicks Turn 2 WITHOUT agent.status dropping to 'idle'!
      await ctx.emit('session/event', agent.session, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'completed' } },
      })
      await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 2 } })
      await ctx.emit('session/event', agent.session, {
        type: 'user/message',
        surfaceOp: 'append',
        data: { role: 'user', content: [{ type: 'text', text: 'Queued Desktop Turn 2' }], source: { kind: 'user' } },
      })
      turn2Started.resolve()
      await turn2Gate.promise
      await ctx.emit('session/event', agent.session, {
        type: 'assistant/message',
        data: { turn: 2, step: 1, message: { content: 'Desktop Turn 2 Answer' } },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'turn/end',
        data: { turn: 2, reason: { kind: 'completed' } },
      })
      agent.setIdle()
    })
    return { accepted: true }
  }

  const studioEvents = []
  const turn1Res = await handlers.runTurn(
    { session_id: sid, turn_id: '3'.repeat(32), message: 'Studio turn 1' },
    (ev) => studioEvents.push(ev),
  )
  // Turn 1 MUST have resolved BEFORE Turn 2 even finished (`turn2Gate` is still locked and `agent.status === 'running'`)!
  assert.equal(turn1Res.ok, true)
  const b2bCreatedAt = ctx.agents.get(sid).session.header.createdAt
  assert.equal(ctx.agents.get(sid).status, 'running')
  assert.deepEqual(studioEvents.at(-1), {
    type: 'done',
    message: 'Studio Turn 1 Answer',
    dsh_created_at: b2bCreatedAt,
    dsh_turn: 1,
  })

  await turn2Started.promise
  assert.equal(hostFrames.length, 1)
  assert.equal(hostFrames[0].seq, 0)
  assert.equal(hostFrames[0].event.type, 'started')
  assert.equal(hostFrames[0].event.user, 'Queued Desktop Turn 2')

  // Release Turn 2 and verify it completes cleanly without polluting Turn 1.
  turn2Gate.resolve()
  await ctx.agents.get(sid).whenIdle()
  assert.equal(studioEvents.length, 2, 'Turn 2 must not emit any extra events onto settled Turn 1')
  assert.deepEqual(hostFrames.at(-1).event, {
    type: 'done',
    message: 'Desktop Turn 2 Answer',
    dsh_created_at: b2bCreatedAt,
    dsh_turn: 2,
  })
})

test('4. stopTurn cancels an active /goal round AND pauses an armed /goal during the inter-round idle gap', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-obs-stop-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeObserverTestCtx(home)

  const hostFrames = []
  const handlers = createHandlers(ctx, {
    heartbeatIntervalMs: 0,
    onHostTurn: (sessionId, turnId, seq, event) => {
      hostFrames.push({ sessionId, turnId, seq, event })
    },
  })
  t.after(() => handlers.dispose())

  const sid = 'wr_stop_goal'
  await handlers.runTurn({ session_id: sid, turn_id: '4'.repeat(32), message: 'seed' }, () => {})
  const agent = ctx.agents.get(sid)

  // A. Stop during an active running `/goal` round: calls goals.pause AND agent.cancel({ kind: 'user' }).
  ctx.goalsService.setState(agent, {
    id: 'goal-run',
    revision: 2,
    objective: 'Keep iterating',
    phase: 'active',
    activation: 'armed',
  })
  agent.setRunning()
  agent.cancel = (cause) => {
    agent.cancelCauses.push(cause)
    void ctx.emit('session/event', agent.session, {
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
    agent.setIdle()
  }
  await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 2 } })
  await ctx.emit('session/event', agent.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { role: 'user', content: [{ type: 'text', text: '<goal_round/>' }], source: { kind: 'goal', round: 1 } },
  })

  const stopActive = await handlers.stopTurn({ session_id: sid })
  assert.deepEqual(stopActive, { ok: true, status: 204, data: { state: 'cancelled' } })
  assert.deepEqual(ctx.pauseCalls, [{ sessionId: sid, id: 'goal-run', revision: 2 }])
  assert.deepEqual(agent.cancelCauses, [{ kind: 'user' }])
  assert.deepEqual(hostFrames.at(-1).event, {
    type: 'error',
    code: 'turn_stopped',
    message: '已停止生成',
    dsh_created_at: agent.session.header.createdAt,
    dsh_turn: 2,
  })

  // B. Stop during the 10-50ms `sessions.flush()` inter-round gap (`agent.status === 'idle'`, no open turn,
  //    but `goal.phase === 'active' && goal.activation === 'armed'`).
  ctx.goalsService.setState(agent, {
    id: 'goal-gap',
    revision: 5,
    objective: 'Gap objective',
    phase: 'active',
    activation: 'armed',
  })
  assert.equal(agent.status, 'idle')
  const stopGap = await handlers.stopTurn({ session_id: sid })
  assert.deepEqual(stopGap, { ok: true, status: 204, data: { state: 'cancelled' } })
  assert.deepEqual(ctx.pauseCalls.at(-1), { sessionId: sid, id: 'goal-gap', revision: 5 })
  assert.equal(ctx.goalsService.get(agent).phase, 'paused')
  assert.equal(ctx.goalsService.get(agent).activation, 'disarmed')

  // C. Once paused and genuinely idle, stopTurn returns 200 idle.
  const stopIdle = await handlers.stopTurn({ session_id: sid })
  assert.deepEqual(stopIdle, { ok: true, status: 200, data: { state: 'idle' } })

  // D. If agent is unloaded from `ctx.agents` map but resolvable via `sc.resolveAgent`, stopTurn still resolves and pauses armed goal.
  ctx.goalsService.setState(agent, {
    id: 'goal-cold',
    revision: 1,
    objective: 'Cold armed goal',
    phase: 'active',
    activation: 'armed',
  })
  ctx.agents.delete(sid)
  ctx.services.get('sessionController').resolveAgent = async (id) => (id === sid ? { agent } : { error: { code: 'session/not-found' } })
  const stopResolved = await handlers.stopTurn({ session_id: sid })
  assert.deepEqual(stopResolved, { ok: true, status: 204, data: { state: 'cancelled' } })
  assert.deepEqual(ctx.pauseCalls.at(-1), { sessionId: sid, id: 'goal-cold', revision: 1 })
})

test('5. Interactive ask_user_question + answerQuestion and host_approval work during observed /goal turns, and fall back to native UI when disconnected', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-obs-questions-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeObserverTestCtx(home)

  let bridgeConnected = true
  const hostFrames = []
  const handlers = createHandlers(ctx, {
    heartbeatIntervalMs: 0,
    isBridgeConnected: () => bridgeConnected,
    onHostTurn: (sessionId, turnId, seq, event) => {
      hostFrames.push({ sessionId, turnId, seq, event })
    },
  })
  t.after(() => handlers.dispose())

  const sid = 'wr_goal_ask'
  await handlers.runTurn({ session_id: sid, turn_id: '5'.repeat(32), message: 'seed' }, () => {})
  const agent = ctx.agents.get(sid)

  // A. Observed `/goal` round asks an intent approval + an interactive multiple-choice question.
  agent.setRunning()
  await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 2 } })
  await ctx.emit('session/event', agent.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { role: 'user', content: [{ type: 'text', text: '<goal_round/>' }], source: { kind: 'goal', round: 1 } },
  })

  // Intent approval delegates to native next() while emitting host_approval waiting -> resolved.
  const intentRes = await ctx.ask({
    agent,
    questions: [{ id: 'appr', question: 'Allow ffmpeg?', intent: { kind: 'approval' } }],
  })
  assert.equal(intentRes, 'native')

  // Interactive ask_user_question intercepts when bridgeConnected === true.
  const askPromise = ctx.ask({
    agent,
    questions: [{ id: 'tone', question: '选择影片色调', options: [{ label: '冷蓝' }, { label: '暖金' }] }],
  })
  const qFrame = hostFrames.find((f) => f.event.type === 'question')
  assert.ok(qFrame, 'must emit question frame on observed /goal turn')
  assert.match(qFrame.turnId, HEX32_RE)

  const ansRes = handlers.answerQuestion({
    session_id: sid,
    turn_id: qFrame.turnId,
    request_id: qFrame.event.request_id,
    answers: [{ id: 'tone', selected: ['冷蓝'] }],
  })
  assert.equal(ansRes.ok, true)
  assert.deepEqual(await askPromise, { answers: [{ id: 'tone', selected: ['冷蓝'] }] })

  await ctx.emit('session/event', agent.session, {
    type: 'assistant/message',
    data: { turn: 2, step: 2, message: { content: '已采用冷蓝色调。' } },
  })
  await ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  agent.setIdle()

  const roundEvents = hostFrames.filter((f) => f.turnId === qFrame.turnId).map((f) => f.event.type)
  assert.deepEqual(roundEvents, [
    'started',
    'host_approval',
    'host_approval',
    'question',
    'question_resolved',
    'done',
  ])

  // B. When bridge is disconnected, Desktop turn questions delegate directly to native DSH UI (`next()`).
  bridgeConnected = false
  await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 3 } })
  await ctx.emit('session/event', agent.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { role: 'user', content: [{ type: 'text', text: 'Desktop offline ask' }], source: { kind: 'user' } },
  })
  const offlineRes = await ctx.ask({
    agent,
    questions: [{ id: 'tone', question: 'Offline?', options: [{ label: 'Yes' }] }],
  })
  assert.equal(offlineRes, 'native', 'offline Desktop turn must not hijack native DSH question card')
  await ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
})

test('6. BridgeSessions keeps isOwnedAgent/isOwnedSession true across refreshTools() scope disposal and upgrades busy cold-restored Desktop agents on whenIdle', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-obs-sessions-'))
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
  const ctx = makeObserverTestCtx(home)
  const hostFrames = []
  const handlers = createHandlers(ctx, {
    heartbeatIntervalMs: 0,
    onHostTurn: (sessionId, turnId, seq, event) => {
      hostFrames.push({ sessionId, turnId, seq, event })
    },
  })
  t.after(() => handlers.dispose())

  // Part A: Mid-dispose window during refreshTools() (`scopes.has(agent)` is temporarily false!).
  const sid = 'wr_scope_race'
  let disposeEnteredResolve
  const disposeEntered = new Promise((r) => { disposeEnteredResolve = r })
  let releaseDispose
  const disposeGate = new Promise((r) => { releaseDispose = r })

  const agent = ctx.newAgent(sid, 'standard', 1700999001)
  const origPlugin = agent.ctx.plugin
  let pluginMounts = 0
  agent.ctx.plugin = (plugin, cfg) => {
    const mountIdx = pluginMounts++
    const inner = origPlugin(plugin, cfg)
    return {
      async dispose() {
        if (mountIdx === 0) {
          disposeEnteredResolve()
          await disposeGate
        }
        await inner.dispose()
      },
    }
  }
  handlers.sessions.remember(agent)
  await handlers.sessions.restore(agent)
  assert.equal(handlers.sessions.scopes.has(agent), true)

  bus.setRemoteSystemPrompt('Authoritative refreshed prompt v1.5')
  const refreshPromise = handlers.sessions.refreshTools()
  await disposeEntered

  // Right now `_restoreNow` has deleted `this.scopes.delete(agent)` and is suspended inside `await scope.dispose()`!
  assert.equal(handlers.sessions.scopes.has(agent), false)
  assert.equal(handlers.sessions.isOwnedAgent(agent), true, 'isOwnedAgent must stay true during scope replacement')
  assert.equal(handlers.sessions.isOwnedSession(agent.session), true, 'isOwnedSession must stay true during scope replacement')

  // stopTurn and SessionObserver MUST NOT fail with 409 unconfirmed or drop events during this window!
  const stopDuringRefresh = await handlers.stopTurn({ session_id: sid })
  assert.deepEqual(stopDuringRefresh, { ok: true, status: 200, data: { state: 'idle' } })
  await ctx.emit('session/event', agent.session, {
    type: 'command/run',
    data: { commandId: 'race-cmd', name: 'compact', args: '' },
  })
  await ctx.emit('session/event', agent.session, {
    type: 'command/done',
    data: { commandId: 'race-cmd', kind: 'success', text: 'Compacted mid-refresh' },
  })
  assert.equal(hostFrames.length, 2, 'SessionObserver must not drop events during refreshTools scope swap')

  releaseDispose()
  await refreshPromise
  assert.equal(agent.contexts.get('colabreel:studio').text, 'Authoritative refreshed prompt v1.5')

  // Part B: Cold-restored Desktop session starts a turn BEFORE hello_ack arrives -> deferred whenIdle upgrade!
  bus.setRemoteBundle({ tools: null, systemPrompt: null, skills: null })
  const sessions2 = new BridgeSessions(ctx, join(home, 'skills'))
  t.after(() => sessions2.dispose())

  const coldId = 'wr_cold_busy'
  const seedAgent = ctx.newAgent(coldId, 'standard', 1700999002)
  sessions2.remember(seedAgent)
  ctx.agents.delete(coldId)

  // Simulate DSH restart + cold resume in Desktop where user immediately runs a turn before WS hello_ack.
  const coldResumed = ctx.newAgent(coldId, 'standard', 1700999002)
  let whenIdleSubscriptions = 0
  const origWhenIdle = coldResumed.whenIdle.bind(coldResumed)
  coldResumed.whenIdle = () => {
    whenIdleSubscriptions += 1
    return origWhenIdle()
  }
  await ctx.emit('agent/created', { agent: coldResumed, source: 'resume' })
  assert.notEqual(coldResumed.contexts.get('colabreel:studio').text, 'Prompt after hello_ack')

  coldResumed.setRunning()
  // hello_ack arrives while coldResumed is running; call refreshTools() twice to verify deduplication.
  bus.setRemoteSystemPrompt('Prompt after hello_ack')
  await sessions2.refreshTools()
  await sessions2.refreshTools()
  assert.equal(whenIdleSubscriptions, 1, 'deferred whenIdle refresh must be deduplicated')
  // Active turn scope must NOT be torn down while running.
  assert.notEqual(coldResumed.contexts.get('colabreel:studio').text, 'Prompt after hello_ack')

  // As soon as Desktop turn finishes and becomes idle, deferred restore upgrades tools & systemPrompt!
  coldResumed.setIdle()
  await delay(15)
  assert.equal(coldResumed.contexts.get('colabreel:studio').text, 'Prompt after hello_ack')
})

test('7. End-to-end apply(ctx) + reverse WebSocket streams host_turn frames, executes studio_* tools with incremented turn_epoch, and cleans ownership on forget', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-obs-e2e-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  // Minimal WS server speaking the ColabReel bridge protocol.
  const sockets = new Set()
  const server = createServer()
  let helloWaiter = null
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
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    sockets.add(socket)
    let buf = Buffer.alloc(0)
    const conn = {
      messages: [],
      waiters: [],
      send: (obj) => socket.write(makeWsFrame(JSON.stringify(obj))),
      nextMessage() {
        if (this.messages.length > 0) return Promise.resolve(this.messages.shift())
        return new Promise((r) => this.waiters.push(r))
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
        if (mask) {
          for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i % 4]
        }
        buf = buf.subarray(pos + maskLen + len)
        if (opcode !== 0x1) continue
        const msg = JSON.parse(data.toString('utf8'))
        if (msg.type === 'hello') {
          helloWaiter?.({ hello: msg, conn })
          continue
        }
        if (conn.waiters.length > 0) conn.waiters.shift()(msg)
        else conn.messages.push(msg)
      }
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const backendUrl = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    for (const s of sockets) s.destroy()
    await new Promise((r) => server.close(r))
  })

  writeStoredConfig({ backendUrl, bridgeToken: 'e2e-tok' }, home)
  const ctx = makeObserverTestCtx(home)
  const helloP = new Promise((r) => { helloWaiter = r })
  await apply(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => ctx.dispose())

  const { hello, conn } = await helloP
  assert.equal(hello.capabilities.host_turn_stream, true)
  conn.send({ type: 'hello_ack', ok: true })
  conn.send({ type: 'ping', ts: 10 })
  assert.deepEqual(await conn.nextMessage(), { type: 'pong', ts: 10 })

  // 1. Seed session via Studio op: 'turn' so it is bridge-owned and completes Turn 1 (epoch -> 1).
  const sid = 'wr_e2e_goal'
  ctx.services.get('sessionController').prompt = async ({ sessionId, requestId }) => {
    const agent = ctx.agents.get(sessionId)
    await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
    await ctx.emit('session/event', agent.session, {
      type: 'user/message',
      surfaceOp: 'append',
      data: { role: 'user', content: [{ type: 'text', text: 'seed' }], source: { kind: 'user', rpcId: requestId } },
    })
    await ctx.emit('session/event', agent.session, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { content: 'Seeded' } },
    })
    await ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    return { accepted: true }
  }
  conn.send({ type: 'request', req_id: 'req-seed', op: 'turn', payload: { session_id: sid, turn_id: '6'.repeat(32), message: 'seed' } })
  while ((await conn.nextMessage()).type !== 'response') { /* drain seed turn */ }
  assert.equal(getTurnEpoch(sid), 1)

  // 2. Now simulate Goal Round 1 running autonomously in DSH and calling `studio_read_context`!
  const agent = ctx.agents.get(sid)
  await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 2 } })
  await ctx.emit('session/event', agent.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { role: 'user', content: [{ type: 'text', text: '<goal_round/>' }], source: { kind: 'goal', round: 1 } },
  })

  const startedFrame = await conn.nextMessage()
  assert.equal(startedFrame.type, 'host_turn')
  assert.equal(startedFrame.session_id, sid)
  assert.match(startedFrame.turn_id, HEX32_RE)
  assert.equal(startedFrame.seq, 0)
  assert.equal(startedFrame.event.origin, 'goal')
  assert.equal(startedFrame.event.user, '继续执行目标')

  const toolPromise = agent.tools.get('studio_read_context').execute({}, { agent })
  const rpcFrame = await conn.nextMessage()
  assert.equal(rpcFrame.type, 'rpc_to_studio')
  assert.equal(rpcFrame.path, '/tool')
  assert.deepEqual(rpcFrame.body, {
    name: 'studio_read_context',
    args: {},
    session_id: sid,
    turn_id: startedFrame.turn_id,
    turn_epoch: 1,
  })
  conn.send({ type: 'rpc_from_studio', req_id: rpcFrame.req_id, ok: true, result: { steps: ['shot_1'] } })
  assert.deepEqual(JSON.parse(await toolPromise), { steps: ['shot_1'] })

  await ctx.emit('session/event', agent.session, {
    type: 'assistant/message',
    data: { turn: 2, step: 1, message: { content: '自动目标完成。' } },
  })
  await ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })

  const doneFrame = await conn.nextMessage()
  assert.equal(doneFrame.type, 'host_turn')
  assert.equal(doneFrame.turn_id, startedFrame.turn_id)
  assert.equal(doneFrame.seq, 1)
  assert.deepEqual(doneFrame.event, {
    type: 'done',
    message: '自动目标完成。',
    dsh_created_at: agent.session.header.createdAt,
    dsh_turn: 2,
  })
  assert.equal(getTurnEpoch(sid), 2, 'observed host_turn end must also increment turnEpochs')
})

function startMiniBridgeServer() {
  const sockets = new Set()
  const server = createServer()
  const helloQueue = []
  const helloWaiters = []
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
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    sockets.add(socket)
    let buf = Buffer.alloc(0)
    const conn = {
      messages: [],
      waiters: [],
      send: (obj) => socket.write(makeWsFrame(JSON.stringify(obj))),
      destroy: () => socket.destroy(),
      nextMessage() {
        if (this.messages.length > 0) return Promise.resolve(this.messages.shift())
        return new Promise((r) => this.waiters.push(r))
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
        if (mask) {
          for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i % 4]
        }
        buf = buf.subarray(pos + maskLen + len)
        if (opcode === 0x8) {
          socket.end()
          continue
        }
        if (opcode !== 0x1) continue
        const msg = JSON.parse(data.toString('utf8'))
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

test('8. Offline ColabReelBridgeClient (connecting/reconnecting with reconnectGraceMs=20000) delegates ask_user_question to native DSH next() without hanging', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-obs-offline-client-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  // Bind and immediately close an ephemeral server to get a guaranteed unreachable localhost port.
  const closedSrv = createServer()
  await new Promise((r) => closedSrv.listen(0, '127.0.0.1', r))
  const unreachableUrl = `http://127.0.0.1:${closedSrv.address().port}`
  await new Promise((r) => closedSrv.close(r))

  const ctx = makeObserverTestCtx(home)
  let waitAttached = false
  ctx.services.set('userQuestions', {
    async *attachWait() {
      waitAttached = true
      yield { remainingMs: 5000 }
    },
  })
  const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
  const client = new ColabReelBridgeClient(handlers, {
    pluginConfig: { backendUrl: unreachableUrl, bridgeToken: 'offline-tok' },
    dshHome: home,
    reconnectGraceMs: 20000,
    backoffMs: [40],
  })
  t.after(async () => {
    client.dispose()
    await handlers.dispose()
  })

  // Seed owned session, then start client against unreachable server so state is connecting/reconnecting!
  const sid = 'wr_offline_desktop_q'
  const agent = ctx.newAgent(sid, 'standard', 1700888001)
  handlers.sessions.remember(agent)
  await handlers.sessions.restore(agent)

  client.start()
  await delay(60)
  assert.equal(client.connected, false)
  assert.ok(client.state === 'connecting' || client.state === 'reconnecting')

  await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
  await ctx.emit('session/event', agent.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { role: 'user', content: [{ type: 'text', text: 'Offline desktop question' }], source: { kind: 'user' } },
  })
  const res = await ctx.ask({
    agent,
    questions: [{ id: 'q-off', question: 'Should go native?', options: [{ label: 'Yes' }] }],
    wait: { timed: true, callId: 'call-off-1' },
  })
  assert.equal(res, 'native', 'offline reconnecting client MUST delegate to native DSH next()')
  assert.equal(waitAttached, false, 'offline client must not claim timed wait')
  await ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
})

test('9. Mid-question WS disconnect during host_turn aborts intercepted question with ASK_ABORTED on grace expiry, unconfirmed hello_ack, or maxBufferedHostTurns eviction', { timeout: 8000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-obs-midq-drop-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))

  const srv = startMiniBridgeServer()
  const url = await srv.listen()
  t.after(() => srv.close())

  // Part A: Grace timeout expiry aborts pending host_turn question with ASK_ABORTED and releases attachWait claim.
  {
    const ctx = makeObserverTestCtx(home)
    let claimReleased = false
    ctx.services.set('userQuestions', {
      async *attachWait(_agent, _callId, signal) {
        try {
          yield { remainingMs: 5000 }
          await new Promise((r) => signal.addEventListener('abort', r, { once: true }))
        } finally {
          claimReleased = true
        }
      },
    })
    const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
    const client = new ColabReelBridgeClient(handlers, {
      pluginConfig: { backendUrl: url, bridgeToken: 'tok-midq-grace' },
      dshHome: home,
      reconnectGraceMs: 65,
      backoffMs: [600],
    })
    t.after(async () => {
      client.dispose()
      await handlers.dispose()
    })

    client.start()
    const { conn: c1 } = await srv.nextHello()
    c1.send({ type: 'hello_ack', ok: true })
    c1.send({ type: 'ping', ts: 1 })
    await c1.nextMessage()

    const sid = 'wr_midq_grace'
    const agent = ctx.newAgent(sid, 'standard', 1700888010)
    handlers.sessions.remember(agent)
    await handlers.sessions.restore(agent)

    await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
    await ctx.emit('session/event', agent.session, {
      type: 'user/message',
      surfaceOp: 'append',
      data: { role: 'user', content: [{ type: 'text', text: '<goal_round/>' }], source: { kind: 'goal', round: 1 } },
    })
    assert.equal((await c1.nextMessage()).event.type, 'started')

    const askP = ctx.ask({
      agent,
      questions: [{ id: 'q1', question: 'Pick style', options: [{ label: 'Film' }] }],
      wait: { timed: true, callId: 'call-mid-1' },
    })
    const qMsg = await c1.nextMessage()
    assert.equal(qMsg.event.type, 'question')

    // Disconnect WS and let grace period expire without reconnecting.
    const rejectP = assert.rejects(askP, { name: 'UserQuestionError', code: 'ASK_ABORTED' })
    c1.destroy()
    await rejectP
    assert.equal(claimReleased, true, 'attachWait claim must be released on grace drop')
    assert.equal(client.activeHostTurns.size, 0)
    await ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    client.dispose()
    await handlers.dispose()
  }

  // Part B: Reconnect hello_ack omitting the host_turn (server restarted) aborts pending question immediately,
  //         and maxBufferedHostTurns caps offline activeHostTurns growth.
  {
    const ctx = makeObserverTestCtx(home)
    const handlers = createHandlers(ctx, { heartbeatIntervalMs: 0 })
    const client = new ColabReelBridgeClient(handlers, {
      pluginConfig: { backendUrl: url, bridgeToken: 'tok-midq-unconfirmed' },
      dshHome: home,
      reconnectGraceMs: 3000,
      backoffMs: [25],
      maxBufferedHostTurns: 4,
    })
    t.after(async () => {
      client.dispose()
      await handlers.dispose()
    })

    client.start()
    const { conn: c1 } = await srv.nextHello()
    c1.send({ type: 'hello_ack', ok: true })
    c1.send({ type: 'ping', ts: 2 })
    await c1.nextMessage()

    const sid = 'wr_midq_restart'
    const agent = ctx.newAgent(sid, 'standard', 1700888020)
    handlers.sessions.remember(agent)
    await handlers.sessions.restore(agent)

    await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
    await ctx.emit('session/event', agent.session, {
      type: 'user/message',
      surfaceOp: 'append',
      data: { role: 'user', content: [{ type: 'text', text: '<goal_round/>' }], source: { kind: 'goal', round: 1 } },
    })
    assert.equal((await c1.nextMessage()).event.type, 'started')

    const askP = ctx.ask({
      agent,
      questions: [{ id: 'q2', question: 'Pick ratio', options: [{ label: '16:9' }] }],
    })
    assert.equal((await c1.nextMessage()).event.type, 'question')

    const rejectP = assert.rejects(askP, { name: 'UserQuestionError', code: 'ASK_ABORTED' })
    c1.destroy()
    const { conn: c2 } = await srv.nextHello()
    // Server restarted -> omits active_host_turns!
    c2.send({ type: 'hello_ack', ok: true, active_host_turns: [] })
    await rejectP
    assert.equal(client.activeHostTurns.size, 0)
    await ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

    // Verify maxBufferedHostTurns=4 bounds offline turn entries strictly <= 4.
    c2.destroy()
    await delay(10)
    for (let i = 0; i < 9; i += 1) {
      const tid = i.toString(16).padStart(32, '0')
      client.sendHostTurnEvent(`wr_cap_${i}`, tid, 0, { type: 'started', user: 'hi', origin: 'host', model: 'm' })
      client.sendHostTurnEvent(`wr_cap_${i}`, tid, 1, { type: 'done', message: 'ok' })
    }
    assert.equal(client.activeHostTurns.size, 4, 'activeHostTurns must be strictly bounded by maxBufferedHostTurns')
    client.dispose()
    await handlers.dispose()
  }
})

test('10. op:"forget" during an active host_turn purges client.activeHostTurns, aborts open questions, disposes scopes, and keeps turnEpochs === 0 across dying turn/end', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-obs-forget-race-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const srv = startMiniBridgeServer()
  const backendUrl = await srv.listen()
  t.after(() => srv.close())

  writeStoredConfig({ backendUrl, bridgeToken: 'tok-forget-race' }, home)
  const ctx = makeObserverTestCtx(home)
  await apply(ctx, { heartbeatIntervalMs: 0 })
  t.after(() => ctx.dispose())

  const { conn } = await srv.nextHello()
  conn.send({ type: 'hello_ack', ok: true })
  conn.send({ type: 'ping', ts: 1 })
  await conn.nextMessage()

  const sid = 'wr_forget_active_host'
  // Seed Turn 1 via Studio op:'turn' so turnEpochs becomes 1.
  ctx.services.get('sessionController').prompt = async ({ sessionId, requestId }) => {
    const agent = ctx.agents.get(sessionId)
    await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
    await ctx.emit('session/event', agent.session, {
      type: 'user/message',
      surfaceOp: 'append',
      data: { role: 'user', content: [{ type: 'text', text: 'seed' }], source: { kind: 'user', rpcId: requestId } },
    })
    await ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    return { accepted: true }
  }
  conn.send({ type: 'request', req_id: 'r-seed', op: 'turn', payload: { session_id: sid, turn_id: '7'.repeat(32), message: 'seed' } })
  while ((await conn.nextMessage()).type !== 'response') { /* drain */ }
  assert.equal(getTurnEpoch(sid), 1)

  const agent = ctx.agents.get(sid)
  const client = getBridgeBus().activeClient
  assert.ok(client)

  // Start an observed `/goal` round with an open question, and delay cancel -> turn/end inside forgetSession!
  agent.setRunning()
  agent.cancel = (cause) => {
    agent.cancelCauses.push(cause)
    setTimeout(async () => {
      // Fires DURING forgetSession's `await agent.whenIdle()`! Must NOT resurrect turnEpochs or SessionObserver!
      await ctx.emit('session/event', agent.session, {
        type: 'turn/end',
        data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'command/run',
        data: { commandId: 'dying-cmd', name: 'compact', args: '' },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'command/done',
        data: { commandId: 'dying-cmd', kind: 'success', text: 'should not project' },
      })
      agent.setIdle()
    }, 25)
  }

  await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 2 } })
  await ctx.emit('session/event', agent.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: { role: 'user', content: [{ type: 'text', text: '<goal_round/>' }], source: { kind: 'goal', round: 1 } },
  })
  assert.equal((await conn.nextMessage()).event.type, 'started')
  assert.equal(client.activeHostTurns.size, 1)

  const askP = ctx.ask({
    agent,
    questions: [{ id: 'qf', question: 'Open during forget', options: [{ label: 'A' }] }],
  })
  assert.equal((await conn.nextMessage()).event.type, 'question')
  const askRejected = assert.rejects(askP, { code: 'ASK_ABORTED' })

  conn.send({ type: 'request', req_id: 'r-forget', op: 'forget', payload: { session_id: sid } })
  await askRejected

  // Drain until `r-forget` response (question_resolved cancellation frame may precede response).
  let forgetResp = null
  while (!forgetResp) {
    const msg = await conn.nextMessage()
    if (msg.type === 'response' && msg.req_id === 'r-forget') forgetResp = msg
  }
  assert.equal(forgetResp.ok, true)
  assert.equal(client.activeHostTurns.size, 0, 'forgetSession must purge client.activeHostTurns without leak')
  assert.equal(getSessionTurnEpochs().has(sid), false, 'dying turn/end must not resurrect turnEpochs')
  assert.equal(getTurnEpoch(sid), 0)
  assert.equal(agent.tools.size, 0, 'BridgeSessions.forget must dispose mounted studio scope even without agent/disposed')
})

test('11. Foreign agent/inbox/spliced ahead of sc.prompt admission (and async chatImages pre-admission) projects foreign turn via SessionObserver while Studio turn keeps its own output & question binding', { timeout: 6000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-obs-inbox-race-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeObserverTestCtx(home)

  const hostFrames = []
  const handlers = createHandlers(ctx, {
    heartbeatIntervalMs: 0,
    onHostTurn: (sessionId, turnId, seq, event) => {
      hostFrames.push({ sessionId, turnId, seq, event })
    },
  })
  t.after(() => handlers.dispose())

  const sid = 'wr_inbox_race'
  await handlers.runTurn({ session_id: sid, turn_id: '8'.repeat(32), message: 'seed' }, () => {})
  const agent = ctx.agents.get(sid)

  // Slow async `attachments.saveImage` during which a Desktop turn runs BEFORE Studio's prompt is even submitted,
  // AND THEN inside `sc.prompt`, another foreign message splices `next-turn` ahead of Studio's `requestId`!
  ctx.services.set('attachments', {
    async saveImage() {
      // Desktop Turn A starts and finishes during `await chatImages(...)`!
      await ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 2 } })
      await ctx.emit('session/event', agent.session, {
        type: 'user/message',
        surfaceOp: 'append',
        data: { role: 'user', content: [{ type: 'text', text: '图片上传期间的桌面消息' }], source: { kind: 'user' } },
      })
      await ctx.emit('session/event', agent.session, {
        type: 'assistant/message',
        data: { turn: 2, step: 1, message: { content: '桌面消息 A 回复' } },
      })
      await ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
      return { attachmentId: 'img-race-1' }
    },
  })

  ctx.services.get('sessionController').prompt = async ({ sessionId, requestId }) => {
    const a = ctx.agents.get(sessionId)
    a.setRunning()
    queueMicrotask(async () => {
      // 1. Foreign message B splices `next-turn` ahead of Studio's prompt admission!
      await ctx.emit('session/event', a.session, {
        type: 'agent/inbox/spliced',
        data: {
          target: 'next-turn',
          start: 0,
          inserted: [{
            id: 'msg-foreign-b',
            role: 'user',
            content: [{ type: 'text', text: '抢先入队的桌面消息 B' }],
            source: { kind: 'user', rpcId: 'desktop-rpc-b' },
          }],
        },
      })
      // 2. Studio's prompt finishes admission and splices behind foreign message B at index 1.
      await ctx.emit('session/event', a.session, {
        type: 'agent/inbox/spliced',
        data: {
          target: 'next-turn',
          start: 1,
          inserted: [{
            id: 'msg-studio',
            role: 'user',
            content: [{ type: 'text', text: '工作台带图提问' }],
            source: { kind: 'user', rpcId: requestId },
          }],
        },
      })
      // 3. Turn 3 opens for foreign message B, claims index 0, asks a question, and completes!
      await ctx.emit('session/event', a.session, { type: 'turn/start', data: { turn: 3 } })
      await ctx.emit('session/event', a.session, {
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
      })
      await ctx.emit('session/event', a.session, {
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          role: 'user',
          content: [{ type: 'text', text: '抢先入队的桌面消息 B' }],
          source: { kind: 'user', rpcId: 'desktop-rpc-b' },
        },
      })
      const foreignQ = ctx.ask({
        agent: a,
        questions: [{ id: 'fq', question: 'Foreign Q?', options: [{ label: 'F1' }] }],
      })
      await delay(5)
      const fqFrame = hostFrames.find((f) => f.event.type === 'question')
      assert.ok(fqFrame, 'foreign turn ahead of sc.prompt must route question to SessionObserver')
      assert.equal(handlers.answerQuestion({
        session_id: sessionId,
        turn_id: fqFrame.turnId,
        request_id: fqFrame.event.request_id,
        answers: [{ id: 'fq', selected: ['F1'] }],
      }).ok, true)
      await foreignQ
      await ctx.emit('session/event', a.session, {
        type: 'assistant/message',
        data: { turn: 3, step: 1, message: { content: '桌面消息 B 回复' } },
      })
      await ctx.emit('session/event', a.session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })

      // 4. Back-to-back Turn 4 opens for Studio's prompt (`requestId`), asks a Studio question, and completes!
      await ctx.emit('session/event', a.session, { type: 'turn/start', data: { turn: 4 } })
      await ctx.emit('session/event', a.session, {
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
      })
      await ctx.emit('session/event', a.session, {
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          role: 'user',
          content: [{ type: 'text', text: '工作台带图提问' }],
          source: { kind: 'user', rpcId: requestId },
        },
      })
      const studioQ = ctx.ask({
        agent: a,
        questions: [{ id: 'sq', question: 'Studio Q?', options: [{ label: 'S1' }] }],
      })
      await delay(5)
      await studioQ
      await ctx.emit('session/event', a.session, {
        type: 'assistant/message',
        data: { turn: 4, step: 1, message: { content: '工作台专属回复' } },
      })
      await ctx.emit('session/event', a.session, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
      a.setIdle()
    })
    return { accepted: true }
  }

  const studioTurnId = '9'.repeat(32)
  const studioEvents = []
  const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const res = await handlers.runTurn(
    {
      session_id: sid,
      turn_id: studioTurnId,
      message: '工作台带图提问',
      interactive_questions: true,
      images: [{ label: 'Ref', data_b64: png1x1 }],
    },
    (ev) => {
      studioEvents.push(ev)
      if (ev.type === 'question') {
        assert.equal(handlers.answerQuestion({
          session_id: sid,
          turn_id: studioTurnId,
          request_id: ev.request_id,
          answers: [{ id: 'sq', selected: ['S1'] }],
        }).ok, true)
      }
    },
  )

  assert.equal(res.ok, true)
  // Studio turn MUST receive ONLY Turn 4's question & answer ('工作台专属回复')!
  assert.ok(studioEvents.some((e) => e.type === 'question' && e.questions[0]?.id === 'sq'))
  assert.equal(studioEvents.some((e) => e.type === 'question' && e.questions[0]?.id === 'fq'), false)
  assert.deepEqual(studioEvents.at(-1), {
    type: 'done',
    message: '工作台专属回复',
    dsh_created_at: agent.session.header.createdAt,
    dsh_turn: 4,
  })

  // SessionObserver MUST have projected BOTH foreign Turn 2 and foreign Turn 3, and NOT Studio Turn 4!
  const hostStarts = hostFrames.filter((f) => f.event.type === 'started').map((f) => f.event.user)
  assert.deepEqual(hostStarts, ['图片上传期间的桌面消息', '抢先入队的桌面消息 B'])
  const hostDones = hostFrames.filter((f) => f.event.type === 'done').map((f) => f.event.message)
  assert.deepEqual(hostDones, ['桌面消息 A 回复', '桌面消息 B 回复'])
})


test('claim identity owns the stage and instructions, including a desktop turn ahead of it', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cr-native-claim-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeObserverTestCtx(home)
  const host = []
  const handlers = createHandlers(ctx, { onHostTurn: (_sid, _id, _seq, e) => host.push(e) })
  t.after(() => handlers.dispose())
  const user = '[当前界面上下文] 工作区=workflow\n\n这是原文\n\n写作要求\n也属于原文'
  const sid = 'native-claim'
  const seen = []
  const turnId = 'b'.repeat(32)
  const controller = ctx.services.get('sessionController')
  controller.prompt = async ({ sessionId, requestId, content }) => {
    const agent = ctx.agents.get(sessionId)
    const stage = agent.contexts.get('colabreel:stage').text
    const session = (type, data, seq) => ctx.emit('session/event', agent.session, { type, data, seq })
    const preStep = (turn, messages) => ctx.preStep({ agent, turn, messages })
    assert.equal(stage(), '')
    seen.push({ requestId, content })
    for (const [turn, rpcId] of [[1, 'foreign'], [2, requestId], [3, 'later']]) {
      const msg = { role: 'user', content: turn === 2 ? content : 'desktop', source: { kind: 'user', rpcId } }
      await session('turn/start', { turn }, turn * 10)
      await ctx.emit('agent/inbox/claimed', { agent, turn, message: msg })
      assert.equal(stage(), turn === 2 ? 'stage-A' : '')
      const decision = await preStep(turn, [msg])
      if (turn === 2) {
        assert.deepEqual(decision.messages.map(m => m.source.kind), ['user', 'colabreel'])
        const extra = decision.messages[1]
        assert.deepEqual(extra.source.sections, [
          { name: 'colabreel:history', text: '[{"user":"one"}]' },
          { name: 'colabreel:instructions', text: 'write JSON' },
        ])
        assert.equal(extra.source.form, 'snapshot')
        assert.equal((await preStep(turn, [])).messages.length, 0)
      } else assert.deepEqual(decision.messages, [msg])
      await session('user/message', msg, turn * 10 + 1)
      await session('assistant/message', { turn, step: 1, message: { content: 'result-' + turn } }, turn * 10 + 2)
      await session('turn/end', { turn, reason: { kind: 'completed' } }, turn * 10 + 3)
      assert.equal(stage(), '')
    }
    return { accepted: true }
  }
  const studio = []
  await handlers.runTurn({ session_id: sid, turn_id: turnId, message: user, context_note: 'stage-A',
    turn_instructions: 'write JSON', history: [{ user: 'one' }] }, e => studio.push(e))
  assert.equal(studio.at(-1).message, 'result-2', JSON.stringify(studio.at(-1)))
  assert.deepEqual(seen[0].content, [{ type: 'text', text: user }])
  assert.equal(studio.at(-1).dsh_start_seq, 20)
  assert.equal(studio.at(-1).dsh_end_seq, 23)
  assert.deepEqual(host.filter(e => e.type === 'done').map(e => e.message), ['result-1', 'result-3'])
  const projected = classifyUserMessage({ type: 'user/message', data: { role: 'user', content: seen[0].content,
    source: { kind: 'user', rpcId: seen[0].requestId } } }, { stripStudioPrefix: true })
  assert.equal(projected.user, user)
  assert.equal(projected.rpcId, turnId)
  assert.equal(projected.origin, 'studio')
})

test('selectModel updates owned agents only, including delayed selection after idle', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cr-native-selection-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeObserverTestCtx(home)
  const handlers = createHandlers(ctx)
  t.after(() => handlers.dispose())
  const own = ctx.newAgent('studio')
  const foreign = ctx.newAgent('foreign')
  const delayed = ctx.newAgent('delayed')
  handlers.sessions.remember(own)
  handlers.sessions.remember(delayed)
  delayed.setRunning()
  const changed = []
  for (const a of [own, foreign, delayed]) a.model.select = () => changed.push(a.id)
  assert.equal((await handlers.selectModel({provider:'deepseek', model:'deepseek-reasoner'})).ok, true)
  handlers.sessions.forget(delayed.id)
  delayed.setIdle()
  await Promise.resolve()
  assert.deepEqual(changed, ['studio'])
})

test('a targeted stop retracts only the queued Studio prompt, including during attachment admission', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cr-targeted-stop-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = makeObserverTestCtx(home)
  const handlers = createHandlers(ctx, { abortGraceMs: 5 })
  t.after(() => handlers.dispose())
  const sid = 'native-stop'
  const sc = ctx.services.get('sessionController')
  const turnId = 'e'.repeat(32)
  const removals = []
  const responses = []
  sc.updateQueue = async req => {
    removals.push(req)
    const queue = ctx.agents.get(sid).inbox.nextTurn
    queue.splice(queue.findIndex(m => m.id === req.itemId), 1)
    return { accepted: true }
  }
  sc.prompt = async ({ requestId }) => {
    const agent = ctx.agents.get(sid)
    agent.setRunning()
    const session = (type, data) => ctx.emit('session/event', agent.session, { type, data })
    await session('turn/start', { turn: 1 })
    await session('user/message', { role: 'user', content: 'desktop', source: { kind: 'user', rpcId: 'other' } })
    agent.inbox = { nextTurn: [{ id: 'desk', source: { rpcId: 'later' } }] }
    responses.push(await handlers.stopTurn({ session_id: sid, turn_id: 'a'.repeat(32) }))
    responses.push(await handlers.stopTurn({ session_id: sid, turn_id: turnId }))
    // A controller only tests its signal before async attachment admission.
    agent.inbox.nextTurn.push({ id: 'ours', source: { kind: 'user', rpcId: requestId } })
    agent.setIdle()
    return { accepted: true }
  }
  const events = []
  await handlers.runTurn({ session_id: sid, turn_id: turnId, message: 'queued' }, e => events.push(e))
  const agent = ctx.agents.get(sid)
  assert.deepEqual(agent.cancelCauses, [])
  assert.deepEqual(responses.map(r => r.data.state), ['unconfirmed', 'cancelled'])
  assert.deepEqual(removals, [{ sessionId: sid, itemId: 'ours', action: { kind: 'remove' } }])
  assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), ['desk'])
  assert.equal(events.at(-1).code, 'turn_stopped')
})
