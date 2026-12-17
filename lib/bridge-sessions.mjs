// A DSH preset is the host's choice. Bridge provenance belongs to the individual session.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { bundledSkills } from './commands.mjs'
import { getBridgeBus, getService } from './shared.mjs'
import { apply as registerStudioTools } from './tools.mjs'

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const LEGACY_PRESET = 'colabreel'
// Older Studio versions minted these IDs but did not record a separate origin marker.
const LEGACY_STUDIO_ID = /^(?:wr_[A-Za-z0-9_-]{4,48}|(?:as_|cr_|once-)[a-f0-9]{32})$/

const studioContext = `这段会话由 ColabReel 工作台发起。工作台可能在远端，DSH 所在机器的文件、环境变量和本地端口不能代表工作台的状态。需要工作台数据时先用 studio_read_context，再按需用已配对的 studio_* 工具。不要在宿主查找仓库或直接请求工作台后端。
节点参数见 studio_list_nodes。用 operations 编辑（最多 64 项，单图最多 32 步），add_step 需新 step_id 和 step_type，改已有节点用 update_step，name/enabled/pause_after/position 放操作顶层，节点专属参数放 config。remove_step 会自动清理下游引用；keyframe_from 支持 image_gen 与 asset_input；clips_from 支持多源列表；video_gen/h3_prompt/image_gen 支持 scene_index 单镜执行，video_gen 支持 model、ref2va 续接与 auto_chain 自动抽末帧。用 set_variable 定义变量并用 {{vars.变量名}} 引用，编辑后用 studio_validate_workflow 检查。
改写提示词先给候选稿。用户明确采用或要求直接修改镜头时才写回。用户要求运行时调用 studio_request_run，生成任务由用户在工作台确认（若 studio_read_context 显示 agent_settings.auto_confirm 为 true，可传 auto_confirm=true 直接执行）。
studio_generation 的 submit_image/submit_video 支持 retry_once 与 auto_confirm，已取消的 idempotency_key 可直接重提。查看分页、阻塞等待（watch + wait_until/timeout_ms）或重试失败/已取消操作用 studio_jobs。从工作台发起的回合需要补充信息时，在聊天回复中直接提问。简短说明工具实际返回的结果，候选稿和生成参数由卡片展示。`

const studioSession = {
  name: 'colabreel-session',
  inject: ['tools', 'systemPrompt', 'skills'],
  apply(ctx, { skillsDir, tools }) {
    registerStudioTools(ctx, { tools })
    ctx.systemPrompt.context({
      name: 'colabreel:studio', order: 100, required: true, interpolate: false, text: studioContext,
    })
    for (const skill of bundledSkills(skillsDir)) ctx.skills.register(skill)
  },
}

export function hostDefaultPreset(ctx) {
  const preset = getService(ctx, 'agentPresets')?.defaultId
  // An older host profile may still have the retired preset saved as its default.
  return preset === LEGACY_PRESET ? 'standard' : preset
}

export class BridgeSessions {
  constructor(ctx, skillsDir) {
    this.ctx = ctx
    this.skillsDir = skillsDir
    const home = getService(ctx, 'profileContext')?.home || process.env.DSH_HOME || join(homedir(), '.dsh')
    this.directory = join(home, 'colabreel-sessions')
    this.creating = new AsyncLocalStorage()
    this.scopes = new Map()
    this.scopeToolsHash = new Map()
    this.pendingRestores = new Map()
    this.disposedAgents = new WeakSet()
    this.closed = false

    this.offCreated = ctx.on('agent/created', ({ agent, source }) => {
      if (source === 'startup' && this.creating.getStore() === agent.id) this.remember(agent)
      return this.restore(agent)
    })
    this.offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      this.disposedAgents.add(agent)
      const scope = this.scopes.get(agent)
      this.scopes.delete(agent)
      this.scopeToolsHash.delete(agent)
      this.pendingRestores.delete(agent)
      return scope?.dispose()
    })
  }

  _toolsSnapshot() {
    const tools = getBridgeBus().getTools()
    const hash = tools ? createHash('sha256').update(JSON.stringify(tools)).digest('hex') : 'fallback'
    return { tools, hash }
  }

  markerPath(id) {
    return join(this.directory, createHash('sha256').update(id).digest('hex'))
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
  }

  async restore(agent) {
    if (this.closed) throw new Error('ColabReel bridge unloaded')
    if (this.disposedAgents.has(agent) || !this.owns(agent.session?.header)) return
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
    const { tools, hash } = this._toolsSnapshot()
    let scope = this.scopes.get(agent)
    if (scope && this.scopeToolsHash.get(agent) !== hash && (!agent.status || agent.status === 'idle')) {
      this.scopes.delete(agent)
      this.scopeToolsHash.delete(agent)
      await scope.dispose().catch(() => {})
      scope = null
    }
    if (this.closed) throw new Error('ColabReel bridge unloaded')
    if (this.disposedAgents.has(agent)) return
    if (!scope) {
      scope = agent.ctx.plugin(studioSession, { skillsDir: this.skillsDir, tools })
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
    const idleAgents = [...this.scopes.keys()].filter(
      agent => this.scopeToolsHash.get(agent) !== hash && (!agent.status || agent.status === 'idle'),
    )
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

  async canForget(sessionId) {
    return this.canManage(sessionId)
  }

  forget(sessionId) {
    if (SESSION_ID.test(sessionId)) rmSync(this.markerPath(sessionId), { force: true })
  }

  async dispose() {
    this.closed = true
    this.offCreated()
    this.offDisposed()
    const inflight = [...this.pendingRestores.values()]
    this.pendingRestores.clear()
    await Promise.allSettled(inflight)
    const scopes = [...this.scopes.values()]
    this.scopes.clear()
    this.scopeToolsHash.clear()
    await Promise.all(scopes.map(scope => scope.dispose()))
  }
}
