// A DSH preset is the host's choice. Bridge provenance belongs to the individual session.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveStudioSkills } from './commands.mjs'
import { clearTurnEpoch, getBridgeBus, getService } from './shared.mjs'
import { apply as registerStudioTools } from './tools.mjs'

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const LEGACY_PRESET = 'colabreel'
// Older Studio versions minted these IDs but did not record a separate origin marker.
const LEGACY_STUDIO_ID = /^(?:wr_[A-Za-z0-9_-]{4,48}|(?:as_|cr_|once-)[a-f0-9]{32})$/

// Minimal non-conflicting fallback used only when an older ColabReel server omits hello_ack.system_prompt.
export const FALLBACK_STUDIO_CONTEXT = '这段会话由 ColabReel 工作台发起。工作台可能运行在远端，宿主机本地文件、环境变量和本地端口不能代表工作台的状态。查询或修改工作台数据时只使用本会话注册的 studio_* 工具，不要在宿主查找仓库或直接请求工作台后端。'

const studioSession = {
  name: 'colabreel-session',
  inject: ['tools', 'systemPrompt', 'skills'],
  apply(ctx, { sessionId, tools, systemPrompt, skills, stageContextBySession, pendingTurnInjections }) {
    registerStudioTools(ctx, { tools })
    ctx.systemPrompt.section({
      name: 'colabreel:studio',
      order: 100,
      interpolate: false,
      text: systemPrompt || FALLBACK_STUDIO_CONTEXT,
    })
    ctx.systemPrompt.context({
      name: 'colabreel:stage',
      order: 110,
      required: true,
      interpolate: false,
      text: (assembleCtx) => {
        const sid = assembleCtx?.session?.id ?? assembleCtx?.agent?.id ?? sessionId
        return stageContextBySession?.get(sid) || ''
      },
    })
    for (const skill of resolveStudioSkills(skills)) ctx.skills.register(skill)
    if (typeof ctx.on === 'function' && pendingTurnInjections) {
      ctx.on('agent/pre-step', async ({ agent, messages, signal } = {}, next) => {
        const agentSid = agent?.id ?? agent?.session?.header?.id ?? agent?.session?.id
        if (sessionId && agentSid && agentSid !== sessionId) return next()
        const decision = await next()
        if (!decision || decision.kind === 'reject') return decision
        const baseMessages = Array.isArray(decision.messages) ? decision.messages : []
        const incoming = Array.isArray(messages) ? messages : []
        const extra = []
        for (const msg of incoming) {
          if (msg?.source?.kind !== 'user') continue
          const rpcId = typeof msg.source?.rpcId === 'string' ? msg.source.rpcId : ''
          if (!rpcId || !pendingTurnInjections.has(rpcId)) continue
          const entry = pendingTurnInjections.get(rpcId)
          pendingTurnInjections.delete(rpcId)
          if (Array.isArray(entry.prior) && entry.prior.length > 0) {
            extra.push({
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: `<system-reminder>\n本编辑器先前的对话记录：\n${JSON.stringify(entry.prior)}\n</system-reminder>` }],
              source: { kind: 'colabreel-history', form: 'recall' },
            })
          }
          if (typeof entry.instructions === 'string' && entry.instructions.trim()) {
            extra.push({
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: `<system-reminder>\n${entry.instructions.trim()}\n</system-reminder>` }],
              source: { kind: 'colabreel-instructions', form: 'instructions' },
            })
          }
          const skillName = typeof entry.skillName === 'string' ? entry.skillName.trim() : ''
          if (skillName) {
            const alreadyInjected = baseMessages.some(
              (item) => item?.source?.kind === 'skill-invocation' && item?.source?.name === skillName,
            )
            if (!alreadyInjected) {
              let skill = null
              try {
                if (typeof ctx.skills?.get === 'function') {
                  skill = await ctx.skills.get(skillName, { scope: agent, signal })
                }
              } catch { /* fallback to studio skills */ }
              if (!skill) {
                const candidates = resolveStudioSkills(Array.isArray(skills) ? skills : getBridgeBus().getSkills())
                skill = candidates.find((item) => item.name === skillName) ?? null
              }
              if (skill?.content) {
                extra.push({
                  id: randomUUID(),
                  role: 'user',
                  content: [{ type: 'text', text: `<skill_content name="${skillName}">\n${skill.content}\n</skill_content>` }],
                  source: { kind: 'skill-invocation', name: skillName, form: 'instructions' },
                })
              }
            }
          }
        }
        if (extra.length === 0) return decision
        return { ...decision, messages: [...baseMessages, ...extra] }
      }, { prepend: true })
    }
  },
}

export function hostDefaultPreset(ctx) {
  const preset = getService(ctx, 'agentPresets')?.defaultId
  // An older host profile may still have the retired preset saved as its default.
  return preset === LEGACY_PRESET ? 'standard' : preset
}

export class BridgeSessions {
  constructor(ctx) {
    this.ctx = ctx
    const home = getService(ctx, 'profileContext')?.home || process.env.DSH_HOME || join(homedir(), '.dsh')
    this.directory = join(home, 'colabreel-sessions')
    this.creating = new AsyncLocalStorage()
    this.scopes = new Map()
    this.scopeToolsHash = new Map()
    this.pendingRestores = new Map()
    this.stageContextBySession = new Map()
    this.pendingTurnInjections = new Map()
    this.ownedAgents = new WeakSet()
    this.ownedAgentsById = new Map()
    this.deferredIdleRestores = new WeakSet()
    this.disposedAgents = new WeakSet()
    this.closed = false

    this.offCreated = ctx.on('agent/created', ({ agent, source }) => {
      if (source === 'startup' && this.creating.getStore() === agent.id) this.remember(agent)
      return this.restore(agent)
    })
    this.offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      this.disposedAgents.add(agent)
      const sid = agent?.id ?? agent?.session?.header?.id
      this._unmarkOwned(agent, sid)
      if (sid) {
        clearTurnEpoch(sid)
        this._clearSessionEphemera(sid)
      }
      const scope = this.scopes.get(agent)
      this.scopes.delete(agent)
      this.scopeToolsHash.delete(agent)
      this.pendingRestores.delete(agent)
      return scope?.dispose()
    })
  }

  setStageContext(sessionId, text) {
    if (typeof sessionId !== 'string' || !sessionId) return
    const trimmed = typeof text === 'string' ? text.trim() : ''
    if (trimmed) this.stageContextBySession.set(sessionId, trimmed)
  }

  setPendingTurnInjection(turnId, entry) {
    if (typeof turnId !== 'string' || !turnId || !entry || typeof entry !== 'object') return
    this.pendingTurnInjections.set(turnId, entry)
  }

  clearPendingTurnInjection(turnId) {
    if (typeof turnId === 'string' && turnId) {
      this.pendingTurnInjections.delete(turnId)
    }
  }

  _clearSessionEphemera(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return
    this.stageContextBySession.delete(sessionId)
    for (const [turnId, entry] of this.pendingTurnInjections.entries()) {
      if (entry?.sessionId === sessionId) this.pendingTurnInjections.delete(turnId)
    }
  }

  _markOwned(agent) {
    if (!agent || this.disposedAgents.has(agent)) return
    this.ownedAgents.add(agent)
    const sid = agent.id ?? agent.session?.header?.id ?? agent.session?.id
    if (typeof sid === 'string' && sid) {
      let tracked = this.ownedAgentsById.get(sid)
      if (!tracked) {
        tracked = new Set()
        this.ownedAgentsById.set(sid, tracked)
      }
      tracked.add(agent)
    }
  }

  _unmarkOwned(agent, sidHint) {
    if (agent) {
      this.ownedAgents.delete(agent)
      this.deferredIdleRestores.delete(agent)
    }
    const sid = sidHint ?? agent?.id ?? agent?.session?.header?.id ?? agent?.session?.id
    if (typeof sid === 'string' && sid) {
      const tracked = this.ownedAgentsById.get(sid)
      if (tracked && agent) {
        tracked.delete(agent)
        if (tracked.size === 0) this.ownedAgentsById.delete(sid)
      }
    }
  }

  isOwnedAgent(agent) {
    if (!agent || this.closed || this.disposedAgents.has(agent)) return false
    if (this.ownedAgents.has(agent)) return true
    if (this.owns(agent.session?.header)) {
      this._markOwned(agent)
      return true
    }
    return false
  }

  isOwnedSession(session) {
    if (!session || this.closed) return false
    const sid = typeof session === 'string'
      ? session
      : (session.id ?? session.header?.id)
    if (typeof sid !== 'string' || !sid) return false
    const liveAgent = getService(this.ctx, 'agents')?.get?.(sid)
    if (liveAgent) {
      if (
        Number.isSafeInteger(session?.header?.createdAt)
        && Number.isSafeInteger(liveAgent?.session?.header?.createdAt)
        && session.header.createdAt !== liveAgent.session.header.createdAt
      ) {
        return this.owns(session.header)
      }
      return this.isOwnedAgent(liveAgent)
    }
    const tracked = this.ownedAgentsById.get(sid)
    if (tracked && tracked.size > 0) {
      if (Number.isSafeInteger(session?.header?.createdAt)) {
        return this.owns(session.header)
      }
      return true
    }
    if (session?.header) return this.owns(session.header)
    return false
  }

  _toolsSnapshot() {
    const bus = getBridgeBus()
    const tools = bus.getTools()
    const systemPrompt = bus.getSystemPrompt()
    const skills = bus.getSkills()
    const hasCustom = Boolean(tools || systemPrompt || skills)
    const hash = hasCustom
      ? createHash('sha256').update(JSON.stringify({ tools, systemPrompt, skills })).digest('hex')
      : 'fallback'
    return { tools, systemPrompt, skills, hash }
  }

  markerPath(id) {
    return join(this.directory, createHash('sha256').update(id).digest('hex'))
  }

  hasMarker(id) {
    if (typeof id !== 'string' || !SESSION_ID.test(id)) return false
    return existsSync(this.markerPath(id))
  }

  sessionPreset(sessionOrObs) {
    if (!sessionOrObs) return undefined
    if (sessionOrObs.projections && typeof sessionOrObs.projections === 'object') {
      const projected = sessionOrObs.projections.values?.agentPreset
      if (typeof projected === 'string') return projected
      return sessionOrObs.header?.agentPreset
    }
    return getService(this.ctx, 'agentPresets')?.presetForSession?.(sessionOrObs)
      ?? sessionOrObs.header?.agentPreset
  }

  isLegacyStudioSession(sessionOrObs) {
    return typeof sessionOrObs?.header?.id === 'string'
      && LEGACY_STUDIO_ID.test(sessionOrObs.header.id)
      && this.sessionPreset(sessionOrObs) === LEGACY_PRESET
  }

  async inspectSessionRecord(sessionId, predicate) {
    const sq = getService(this.ctx, 'sessionQuery')
    if (!sq) return false
    if (typeof sq.observeSession === 'function') {
      const obs = await sq.observeSession(sessionId)
      try {
        return Boolean(predicate(obs))
      } finally {
        obs?.[Symbol.dispose]?.()
      }
    }
    if (typeof sq.inspectSession === 'function') {
      return Boolean(await sq.inspectSession(sessionId, predicate))
    }
    return false
  }

  // Match the creation timestamp too: DSH may reuse a deleted session ID. Forks get a new ID.
  owns(header) {
    if (typeof header?.id !== 'string' || !SESSION_ID.test(header.id) || !Number.isSafeInteger(header.createdAt)) return false
    try {
      return readFileSync(this.markerPath(header.id), 'utf8') === String(header.createdAt)
    } catch (err) {
      if (err.code === 'ENOENT') return false
      throw err
    }
  }

  remember(agent) {
    const { id, createdAt } = agent.session.header
    if (!SESSION_ID.test(id) || !Number.isSafeInteger(createdAt)) throw new Error('Invalid bridge session identity')
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const temporary = join(this.directory, randomUUID() + '.tmp')
    try {
      writeFileSync(temporary, String(createdAt), { mode: 0o600 })
      renameSync(temporary, this.markerPath(id))
    } finally {
      rmSync(temporary, { force: true })
    }
    this._markOwned(agent)
  }

  _scheduleRestoreWhenIdle(agent) {
    if (this.closed || this.disposedAgents.has(agent) || this.deferredIdleRestores.has(agent)) return
    if (typeof agent?.whenIdle !== 'function') return
    this.deferredIdleRestores.add(agent)
    Promise.resolve(agent.whenIdle())
      .then(() => {
        this.deferredIdleRestores.delete(agent)
        if (this.closed || this.disposedAgents.has(agent)) return
        const { hash } = this._toolsSnapshot()
        if (this.scopeToolsHash.get(agent) === hash) return
        if (agent.status && agent.status !== 'idle') {
          this._scheduleRestoreWhenIdle(agent)
          return
        }
        void this.restore(agent).catch(() => {})
      })
      .catch(() => {
        this.deferredIdleRestores.delete(agent)
      })
  }

  async restore(agent) {
    if (this.closed) throw new Error('ColabReel bridge unloaded')
    if (this.disposedAgents.has(agent) || !this.owns(agent.session?.header)) return
    this._markOwned(agent)
    const prev = this.pendingRestores.get(agent)
    const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(() => this._restoreNow(agent))
    this.pendingRestores.set(agent, run)
    try {
      await run
    } finally {
      if (this.pendingRestores.get(agent) === run) this.pendingRestores.delete(agent)
    }
  }

  async _restoreNow(agent) {
    if (this.closed) throw new Error('ColabReel bridge unloaded')
    if (this.disposedAgents.has(agent) || !this.owns(agent.session?.header)) return
    this._markOwned(agent)
    const { tools, systemPrompt, skills, hash } = this._toolsSnapshot()
    let scope = this.scopes.get(agent)
    if (scope && this.scopeToolsHash.get(agent) !== hash) {
      if (!agent.status || agent.status === 'idle') {
        this.scopes.delete(agent)
        this.scopeToolsHash.delete(agent)
        await scope.dispose().catch(() => {})
        scope = null
      } else {
        this._scheduleRestoreWhenIdle(agent)
      }
    }
    if (this.closed) throw new Error('ColabReel bridge unloaded')
    if (this.disposedAgents.has(agent)) return
    if (!scope) {
      const sessionId = agent.id ?? agent.session?.header?.id ?? agent.session?.id
      scope = agent.ctx.plugin(studioSession, {
        sessionId,
        tools,
        systemPrompt,
        skills,
        stageContextBySession: this.stageContextBySession,
        pendingTurnInjections: this.pendingTurnInjections,
      })
      this.scopes.set(agent, scope)
      this.scopeToolsHash.set(agent, hash)
    }
    try {
      await scope
    } catch (err) {
      if (this.scopes.get(agent) === scope) {
        this.scopes.delete(agent)
        this.scopeToolsHash.delete(agent)
        await scope.dispose()
      }
      throw err
    }
  }

  async refreshTools() {
    if (this.closed) return
    const { hash } = this._toolsSnapshot()
    const idleAgents = []
    for (const agent of this.scopes.keys()) {
      if (this.scopeToolsHash.get(agent) === hash) continue
      if (!agent.status || agent.status === 'idle') {
        idleAgents.push(agent)
      } else {
        this._scheduleRestoreWhenIdle(agent)
      }
    }
    await Promise.all(idleAgents.map(agent => this.restore(agent).catch(() => {})))
  }

  async resolve(controller, sessionId, requestedPreset) {
    const presets = getService(this.ctx, 'agentPresets')
    const requested = typeof requestedPreset === 'string' ? requestedPreset.trim() : ''
    let preset = requested && requested !== LEGACY_PRESET ? requested : undefined
    if (!preset && presets?.defaultId === LEGACY_PRESET) preset = hostDefaultPreset(this.ctx)
    let found = await controller.resolveAgent(sessionId)
    let state = 'reused'
    if (found.error?.code === 'session/not-found') {
      let created
      try {
        created = await this.creating.run(sessionId, () => controller.create({
          sessionId, ...(preset ? { agentPreset: preset } : {}),
        }))
      } catch (err) {
        return { error: { code: err?.code || 'internal_error', message: String(err?.message || err) } }
      }
      if (created?.error) return created
      if (created.sessionId !== sessionId) throw new Error('DSH could not claim the requested bridge session')
      found = await controller.resolveAgent(sessionId)
      state = 'new'
    } else if (found.error?.code === 'gateway/internal' && LEGACY_STUDIO_ID.test(sessionId)
      && await this.inspectSessionRecord(sessionId, session => this.isLegacyStudioSession(session)).catch(() => false)) {
      // A retired preset can prevent the ordinary controller from even loading its transcript.
      const handle = await getService(this.ctx, 'agents').resume({
        resumeSessionId: sessionId,
        agentOptions: getService(this.ctx, 'agentDefaultModel').currentSelection(),
        setup: async (agentCtx, agent) => {
          if (!this.isLegacyStudioSession(agent.session)) throw found.error
          const selected = await presets.mount(agentCtx, preset)
          this.remember(agent)
          agent.session.append('agent-preset/selected', { agentPreset: selected.id })
        },
      })
      found = { agent: handle.agent }
    }
    if (found.error) return found
    const { agent } = found
    if (agent.status !== 'idle') return { error: { code: 'busy', message: 'Session is busy' } }
    if (this.isLegacyStudioSession(agent.session)) {
      // A hot plugin update can leave an already-live agent on the old composition.
      const selected = await presets.recompose(agent.ctx, preset ?? hostDefaultPreset(this.ctx))
      this.remember(agent)
      agent.session.append('agent-preset/selected', { agentPreset: selected.id })
    }
    if (!this.owns(agent.session.header)) {
      return { error: { code: 'invalid_argument', message: 'This DSH conversation was opened outside the ColabReel bridge' } }
    }
    await this.restore(agent)
    // Sending from Studio resumes this conversation even if it was archived in DSH.
    const workspace = getService(this.ctx, 'workspaceRegistry')
    if (workspace?.archivedSessionIds?.includes(sessionId)) {
      try {
        await workspace.unarchiveSession(sessionId)
      } catch (err) {
        if (!workspace.archivedSessionIds.includes(sessionId)) throw err
      }
      if (workspace.archivedSessionIds.includes(sessionId)) {
        return { error: { code: 'session_archived', message: 'This DSH session is still archived' } }
      }
    }
    return { agent, state }
  }

  async claimForked(controller, sessionId) {
    if (!SESSION_ID.test(sessionId)) {
      return { error: { code: 'invalid_argument', message: 'Invalid forked session id' } }
    }
    let agent = getService(this.ctx, 'agents')?.get?.(sessionId) ?? null
    if (!agent && typeof controller?.resolveAgent === 'function') {
      try {
        const found = await controller.resolveAgent(sessionId)
        if (found?.error) return { error: found.error }
        agent = found?.agent ?? found ?? null
      } catch (err) {
        return { error: { code: err?.code || 'internal_error', message: String(err?.message || err) } }
      }
    }
    if (!agent?.session?.header || agent.session.header.id !== sessionId) {
      return { error: { code: 'internal_error', message: 'Forked DSH session could not be resolved' } }
    }
    this.remember(agent)
    try {
      await this.restore(agent)
    } catch (err) {
      this.forget(sessionId)
      return { error: { code: err?.code || 'internal_error', message: String(err?.message || err) } }
    }
    return { agent }
  }

  async canManage(sessionId) {
    const live = getService(this.ctx, 'agents')?.get(sessionId)?.session
    const allowed = session => this.owns(session.header) || this.isLegacyStudioSession(session)
    if (live) return allowed(live)
    try {
      return await this.inspectSessionRecord(sessionId, allowed)
    } catch (err) {
      if (err.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return false
      throw err
    }
  }

  async canObserve(sessionId, obs) {
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return false
    if (obs?.header?.id === sessionId && this.owns(obs.header)) return true
    if (LEGACY_STUDIO_ID.test(sessionId)) {
      return this.canManage(sessionId)
    }
    return false
  }

  async canForget(sessionId) {
    return this.canManage(sessionId)
  }

  forget(sessionId) {
    if (!SESSION_ID.test(sessionId)) return
    rmSync(this.markerPath(sessionId), { force: true })
    clearTurnEpoch(sessionId)
    this._clearSessionEphemera(sessionId)
    const toClean = new Set(this.ownedAgentsById.get(sessionId) || [])
    const live = getService(this.ctx, 'agents')?.get?.(sessionId)
    if (live) toClean.add(live)
    for (const [agent] of this.scopes.entries()) {
      const sid = agent?.id ?? agent?.session?.header?.id ?? agent?.session?.id
      if (sid === sessionId) toClean.add(agent)
    }
    this.ownedAgentsById.delete(sessionId)
    for (const agent of toClean) {
      this.ownedAgents.delete(agent)
      this.deferredIdleRestores.delete(agent)
      this.pendingRestores.delete(agent)
      const scope = this.scopes.get(agent)
      this.scopes.delete(agent)
      this.scopeToolsHash.delete(agent)
      if (scope && typeof scope.dispose === 'function') {
        void Promise.resolve(scope.dispose()).catch(() => {})
      }
    }
  }

  async dispose() {
    this.closed = true
    this.offCreated()
    this.offDisposed()
    this.ownedAgents = new WeakSet()
    this.deferredIdleRestores = new WeakSet()
    this.ownedAgentsById.clear()
    this.stageContextBySession.clear()
    this.pendingTurnInjections.clear()
    const inflight = [...this.pendingRestores.values()]
    this.pendingRestores.clear()
    await Promise.allSettled(inflight)
    const scopes = [...this.scopes.values()]
    this.scopes.clear()
    this.scopeToolsHash.clear()
    await Promise.all(scopes.map(scope => scope.dispose()))
  }
}
