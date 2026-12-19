// Core DSH host RPC handlers exposed over the reverse WebSocket bridge.
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectCommands, collectSkills, resolveStudioSkills } from './commands.mjs'
import { BridgeSessions, hostDefaultPreset } from './bridge-sessions.mjs'
import { clearTurnEpoch, getBridgeBus, getRootContext, getService, PLUGIN_VERSION } from './shared.mjs'
import { chatImages, encodedPromptImages } from './images.mjs'
import { createQuestionBridge } from './questions.mjs'
import {
  buildDshProvenance,
  createSessionObserver,
  createTurnEventTranslator,
  extractTextContent,
  projectEventsToTurns,
} from './session-observer.mjs'

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000
const DEFAULT_ABORT_GRACE_MS = 2500

/** Valid DSH AgentCancelCause for the bridge's own turn deadline (kinds: user|parent|hook|disposed). */
export const TURN_TIMEOUT_CANCEL = Object.freeze({ kind: 'hook', reason: 'colabreel-turn-timeout' })
export { PLUGIN_VERSION }

export function detectHostInfo(ctx) {
  const pc = getService(ctx, 'profileContext')
  const rawProfile = String(pc?.name || process.env.DSH_PROFILE || '').toLowerCase()
  const hostProfile = rawProfile === 'desktop' ? 'desktop' : (rawProfile === 'web' ? 'web' : (rawProfile || 'web'))
  let hostVersion = ''
  if (pc?.installAnchor && existsSync(pc.installAnchor)) {
    try {
      hostVersion = String(JSON.parse(readFileSync(pc.installAnchor, 'utf8')).version || '')
    } catch { /* ignore */ }
  }
  let webUrl = null
  if (hostProfile === 'web') {
    const ws = getService(ctx, 'webServer')
    const conn = getService(ctx, 'connection')
    const webApp = getService(ctx, 'webApp')
    let rawUrl = null
    if (typeof webApp?.getAdvertisedUrl === 'function') {
      try { rawUrl = webApp.getAdvertisedUrl() } catch { /* ignore */ }
    }
    if (!rawUrl && ws) {
      if (typeof ws.getOrigin === 'function') {
        try { rawUrl = ws.getOrigin() } catch { /* ignore */ }
      }
      if (!rawUrl && ws.port) {
        rawUrl = `${ws.protocol || 'http:'}//127.0.0.1:${ws.port}`
      }
    }
    if (rawUrl) {
      const entries = []
      const emitter = typeof ctx?.emit === 'function' ? ctx : getRootContext(ctx)
      if (typeof emitter?.emit === 'function') {
        const fire = (...args) => {
          const out = emitter.emit(...args)
          if (out && typeof out.catch === 'function') out.catch(() => {})
        }
        try {
          if (ws) fire(ws, 'webserver/entry-url', rawUrl, entries)
          if (entries.length === 0) fire('webserver/entry-url', rawUrl, entries)
        } catch { /* ignore */ }
      }
      const entry = entries.find((item) => item?.open && typeof item.url === 'string')
        ?? entries.find((item) => typeof item?.url === 'string')
      webUrl = entry?.url ?? (typeof conn?.authenticatedUrl === 'function' ? conn.authenticatedUrl(rawUrl) : rawUrl)
    }
  }
  return { hostProfile, hostVersion, pluginVersion: PLUGIN_VERSION, webUrl }
}

export function createHandlers(ctx, config = {}) {
  const skillsDir = config.skillsDir || join(PACKAGE_DIR, 'skills')
  const heartbeatIntervalMs = typeof config.heartbeatIntervalMs === 'number' && Number.isFinite(config.heartbeatIntervalMs)
    ? config.heartbeatIntervalMs
    : DEFAULT_HEARTBEAT_INTERVAL_MS
  const abortGraceMs = typeof config.abortGraceMs === 'number' && Number.isFinite(config.abortGraceMs) && config.abortGraceMs >= 0
    ? config.abortGraceMs
    : DEFAULT_ABORT_GRACE_MS
  const sessions = new BridgeSessions(ctx, skillsDir)
  const activeTurnAborts = new Map()
  const activeBridgeTurns = new Map()
  const activeBridgeCommands = new Map()
  const startingOrRunning = new Set()
  const questions = createQuestionBridge(ctx)
  const deferredModelBySession = new Map()
  const hostTurnSinks = new Set()
  let activeLlmCount = 0

  function addHostTurnSink(emit, { isConnected = () => true, forget = null } = {}) {
    if (typeof emit !== 'function') return () => {}
    const entry = { emit, isConnected, forget }
    hostTurnSinks.add(entry)
    return () => {
      hostTurnSinks.delete(entry)
    }
  }

  if (typeof config.onHostTurn === 'function') {
    addHostTurnSink(config.onHostTurn, {
      isConnected: () => (typeof config.isBridgeConnected === 'function'
        ? Boolean(config.isBridgeConnected())
        : config.bridgeConnected !== false),
    })
  }

  const isBridgeConnected = () => {
    for (const sink of hostTurnSinks) {
      if (sink.isConnected?.()) return true
    }
    return getBridgeBus().isConnected()
  }

  const emitHostTurn = (sessionId, turnId, seq, event) => {
    for (const sink of hostTurnSinks) {
      sink.emit(sessionId, turnId, seq, event)
    }
  }

  const abortHostTurnQuestions = (sessionId, turnId = null) =>
    questions.abortTurn(sessionId, turnId)

  const forgetHostTurn = (sessionId, turnId = null) => {
    questions.abortTurn(sessionId, turnId)
    for (const sink of hostTurnSinks) {
      sink.forget?.(sessionId, turnId)
    }
  }

  const observer = createSessionObserver(ctx, {
    sessions,
    questions,
    activeTurnAborts,
    activeBridgeTurns,
    activeBridgeCommands,
    heartbeatIntervalMs,
    isBridgeConnected,
    emitHostTurn,
    onDropObservedTurn: forgetHostTurn,
  })

  const offAgentDisposed = ctx.on('agent/disposed', ({ agent }) => {
    const sid = agent?.id ?? agent?.session?.header?.id
    if (sid) {
      deferredModelBySession.delete(sid)
      clearTurnEpoch(sid)
      observer.forgetSession(sid)
      forgetHostTurn(sid)
    }
  })

  async function buildStatus() {
    const sc = getService(ctx, 'sessionController')
    const mc = getService(ctx, 'modelController')
    const dm = getService(ctx, 'agentDefaultModel')
    const ap = getService(ctx, 'agentPresets')
    const pm = getService(ctx, 'pluginManager')
    const llm = getService(ctx, 'llm')
    const agents = getService(ctx, 'agents')

    const emptyCatalog = { default: null, routableProviders: [], groups: [], failures: [] }
    const catalog = typeof mc?.catalog === 'function'
      ? await mc.catalog().catch(() => emptyCatalog)
      : (typeof sc?.modelCatalog === 'function'
        ? await sc.modelCatalog().catch(() => emptyCatalog)
        : emptyCatalog)
    const defaultModel = dm?.currentSelection?.() ?? catalog?.default ?? null
    const routableSet = new Set(Array.isArray(catalog?.routableProviders) ? catalog.routableProviders : [])

    let routable = !!(defaultModel?.provider && defaultModel?.model && routableSet.has(defaultModel.provider))
    if (routable && llm) {
      try {
        await llm.resolveCallConfig({ provider: defaultModel.provider, model: defaultModel.model })
      } catch {
        routable = false
      }
    }

    const presets = ap ? await ap.list().catch(() => []) : []
    const rawBundles = pm ? await pm.listBundles().catch(() => []) : []
    const plugins = []
    for (const bundle of Array.isArray(rawBundles) ? rawBundles : []) {
      const bundleName = String(bundle?.name || '')
      if (!bundleName) continue
      if (bundleName.startsWith('@deepseek-ai/dsh-') && !bundle.installed) continue
      const descObj = bundle.meta?.description ?? bundle.description
      const desc = typeof descObj === 'string' ? descObj : (descObj?.zh || descObj?.en || '')
      const titleObj = bundle.meta?.title
      const title = typeof titleObj === 'string' ? titleObj : (titleObj?.zh || titleObj?.en || bundleName)
      plugins.push({
        name: bundleName,
        title,
        version: String(bundle.version || ''),
        description: String(desc || ''),
        enabled: bundle.enabled !== false,
        installed: !!bundle.installed,
        official: !!bundle.official,
        removable: !!bundle.removable,
      })
    }

    const agentList = agents ? agents.list() : []
    const busy = activeTurnAborts.size > 0 || activeLlmCount > 0 || agentList.some((a) => a.status !== 'idle')
    const skills = await collectSkills(ctx, skillsDir)
    const commands = collectCommands(ctx, skills)
    const { hostProfile, hostVersion, pluginVersion, webUrl } = detectHostInfo(ctx)

    return {
      connected: true,
      prompt_chat: true,
      session_fork: typeof sc?.fork === 'function',
      ready: !!(sc && llm && dm),
      pid: process.pid,
      host_profile: hostProfile,
      host_version: hostVersion,
      plugin_version: pluginVersion,
      web_url: webUrl,
      preset: hostDefaultPreset(ctx) || '',
      busy,
      default_model: defaultModel,
      routable,
      groups: catalog?.groups ?? [],
      routable_providers: [...routableSet],
      presets,
      plugins,
      skills,
      commands,
    }
  }

  async function selectModel(body = {}) {
    const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    if (!provider || !model) {
      return { ok: false, status: 400, code: 'invalid_argument', error: 'provider and model are required' }
    }
    const llm = getService(ctx, 'llm')
    const dm = getService(ctx, 'agentDefaultModel')
    const agents = getService(ctx, 'agents')
    if (!llm || !dm) {
      return { ok: false, status: 503, code: 'internal_error', error: 'dsh model service unavailable' }
    }
    try {
      await llm.resolveCallConfig({ provider, model })
    } catch (err) {
      return { ok: false, status: 400, code: 'model_unconfigured', error: String(err?.message || err) }
    }
    const effort = body.reasoningEffort ?? body.reasoning_effort
    const selection = {
      provider,
      model,
      ...(typeof effort === 'string' && effort ? { reasoningEffort: effort } : {}),
    }
    await dm.saveSelection(selection)
    if (agents) {
      for (const agent of agents.list()) {
        const agentSid = agent.sessionId ?? agent.id ?? agent.session?.id
        if (agent.status === 'idle') {
          if (agentSid) deferredModelBySession.delete(agentSid)
          try { agent.model.select(selection) } catch { /* ignore */ }
        } else if (agentSid) {
          deferredModelBySession.set(agentSid, selection)
          agent.whenIdle?.().then(() => {
            if (deferredModelBySession.get(agentSid) !== selection || agent.status !== 'idle') return
            deferredModelBySession.delete(agentSid)
            try { agent.model.select(selection) } catch { /* ignore */ }
          }).catch(() => {})
        }
      }
    }
    return { ok: true, status: 200, data: await buildStatus() }
  }

  async function stopTurn(body = {}) {
    const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : ''
    if (!sessionId) return { ok: true, status: 409, data: { state: 'unconfirmed' } }
    const agents = getService(ctx, 'agents')
    let agent = agents?.get?.(sessionId) ?? null
    if (!agent) {
      const sc = getService(ctx, 'sessionController')
      const canResolve = sessions.isOwnedSession(sessionId)
        || sessions.hasMarker(sessionId)
        || await sessions.canManage(sessionId).catch(() => false)
      if (typeof sc?.resolveAgent === 'function' && canResolve) {
        const resolved = await sc.resolveAgent(sessionId).catch(() => null)
        agent = resolved?.agent ?? null
      }
    }
    if (!sessions.isOwnedAgent(agent)) return { ok: true, status: 409, data: { state: 'unconfirmed' } }
    const active = activeTurnAborts.get(sessionId)
    const hadActiveAbort = Boolean(active && !active.signal.aborted)
    if (active) active.abort()

    const wasRunningBeforePause = agent.status === 'running'
    let pausedArmedGoal = false
    const goals = getService(ctx, 'goals')
    const goal = goals?.get?.(agent)
    if (goal?.phase === 'active' && goal?.activation === 'armed' && typeof goals?.pause === 'function') {
      try {
        await goals.pause(agent, { id: goal.id, revision: goal.revision })
        pausedArmedGoal = true
      } catch { /* ignore concurrent goal transition */ }
    }

    const wasRunning = wasRunningBeforePause || agent.status === 'running'
    if (agent.status === 'running') {
      agent.cancel({ kind: 'user' })
    }
    if (wasRunning || hadActiveAbort || pausedArmedGoal) {
      return { ok: true, status: 204, data: { state: 'cancelled' } }
    }
    if (!agent.status || agent.status === 'idle') {
      return { ok: true, status: 200, data: { state: 'idle' } }
    }
    return { ok: true, status: 409, data: { state: 'unconfirmed' } }
  }

  async function forkSession(body = {}) {
    const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : ''
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
      return { ok: false, status: 400, code: 'invalid_argument', error: 'A valid session_id is required' }
    }
    let atSeq
    if (body.at_seq !== undefined && body.at_seq !== null) {
      if (!Number.isSafeInteger(body.at_seq) || body.at_seq < 0) {
        return { ok: false, status: 400, code: 'invalid_argument', error: 'at_seq must be a non-negative safe integer' }
      }
      atSeq = body.at_seq
    }
    const sc = getService(ctx, 'sessionController')
    if (!sc) {
      return { ok: false, status: 503, code: 'internal_error', error: 'dsh sessionController unavailable' }
    }
    if (typeof sc.fork !== 'function') {
      return { ok: false, status: 501, code: 'unsupported', error: 'dsh session fork unavailable' }
    }
    if (startingOrRunning.has(sessionId)) {
      return { ok: false, status: 409, code: 'busy', error: 'Session is busy' }
    }
    startingOrRunning.add(sessionId)
    try {
      const live = getService(ctx, 'agents')?.get?.(sessionId)
      if ((live && live.status !== 'idle') || activeTurnAborts.has(sessionId)) {
        return { ok: false, status: 409, code: 'busy', error: 'Session is busy' }
      }
      if (!await sessions.canManage(sessionId)) {
        return { ok: false, status: 403, code: 'invalid_argument', error: 'This DSH conversation was opened outside the ColabReel bridge' }
      }
      let res
      try {
        res = await sc.fork({
          sessionId,
          ...(atSeq === undefined ? {} : { atSeq }),
        })
      } catch (err) {
        res = { error: { code: err?.code || 'internal_error', message: String(err?.message || err) } }
      }
      if (res?.error) {
        const rawCode = String(res.error.code || 'internal_error')
        const message = String(res.error.message || rawCode)
        if (rawCode === 'session/not-found') return { ok: false, status: 404, code: 'not_found', error: message }
        if (rawCode === 'session/fork-unavailable' || rawCode === 'session/migration-required') {
          return { ok: false, status: 409, code: 'fork_unavailable', error: message }
        }
        if (rawCode === 'gateway/bad-request') return { ok: false, status: 400, code: 'invalid_argument', error: message }
        return { ok: false, status: 500, code: 'internal_error', error: message }
      }
      const childId = typeof res?.sessionId === 'string' ? res.sessionId.trim() : ''
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(childId)) {
        return { ok: false, status: 500, code: 'internal_error', error: 'DSH fork did not return a valid sessionId' }
      }
      const claimed = await sessions.claimForked(sc, childId)
      if (claimed.error) {
        return { ok: false, status: 500, code: 'internal_error', error: String(claimed.error.message || claimed.error.code || 'Failed to claim forked session') }
      }
      const childAgent = claimed.agent
      const rawChildCreatedAt = childAgent?.session?.header?.createdAt
      const childCreatedAt = Number.isSafeInteger(rawChildCreatedAt) && rawChildCreatedAt >= 0 ? rawChildCreatedAt : null
      const childSeq = childAgent?.session?.seq
      const lastDshSeq = typeof childSeq === 'number' && Number.isSafeInteger(childSeq) && childSeq >= 0
        ? childSeq - 1
        : null
      return {
        ok: true,
        status: 200,
        data: {
          session_id: childId,
          source_session_id: sessionId,
          dsh_created_at: childCreatedAt,
          last_dsh_seq: lastDshSeq,
        },
      }
    } finally {
      startingOrRunning.delete(sessionId)
    }
  }

  async function forgetSession(body = {}) {
    const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : ''
    if (!sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
      return { ok: true, status: 200, data: { ok: true } }
    }
    if (!await sessions.canForget(sessionId)) return { ok: true, status: 200, data: { ok: true } }
    const acquired = !startingOrRunning.has(sessionId)
    if (acquired) startingOrRunning.add(sessionId)
    let waitTimer = null
    try {
      // Revoke ownership immediately so any `turn/end`, `turn/start`, or `command/*` fired while
      // pausing/cancelling the dying agent cannot resurrect `turnEpochs` or `SessionObserver` state.
      sessions.forget(sessionId)
      const activeAbort = activeTurnAborts.get(sessionId)
      if (activeAbort) activeAbort.abort()
      observer.forgetSession(sessionId)
      forgetHostTurn(sessionId)
      deferredModelBySession.delete(sessionId)
      clearTurnEpoch(sessionId)
      const agents = getService(ctx, 'agents')
      const ss = getService(ctx, 'sessions')
      const sp = getService(ctx, 'sessionPersistence')
      const wr = getService(ctx, 'workspaceRegistry')
      const goals = getService(ctx, 'goals')
      const agent = agents?.get?.(sessionId)
      const goal = agent ? goals?.get?.(agent) : null
      if (goal?.phase === 'active' && goal?.activation === 'armed' && typeof goals?.pause === 'function') {
        await goals.pause(agent, { id: goal.id, revision: goal.revision }).catch(() => {})
      }
      if (agent?.status === 'running') {
        agent.cancel({ kind: 'user' })
        await Promise.race([
          agent.whenIdle().catch(() => {}),
          new Promise((resolve) => {
            waitTimer = setTimeout(resolve, 1500)
            waitTimer.unref?.()
          }),
        ])
        if (waitTimer) { clearTimeout(waitTimer); waitTimer = null }
      }
      // Prefer DSH public APIs first: workspace/session-stop event and agent.scope.dispose().
      const emitter = typeof ctx?.parallel === 'function' ? ctx : getRootContext(ctx)
      if (typeof emitter?.parallel === 'function') {
        await emitter.parallel('workspace/session-stop', { sessionId }).catch(() => {})
      } else {
        await wr?.stopSessionActivity?.(sessionId)
      }
      try { await agent?.scope?.dispose?.() } catch { /* ignore */ }
      // Fallback cleanup for DSH 0.3.0-rc.3 (no public delete-session API yet).
      try {
        const aEntry = agents?.store?.get?.(sessionId)
        if (aEntry) agents.detachEntered?.(aEntry)
      } catch { /* ignore */ }
      try {
        const sEntry = ss?.store?.get?.(sessionId)
        if (sEntry) ss.detachEntered?.(sEntry)
      } catch { /* ignore */ }
      try {
        const writer = sp?.tracker?.writers?.get?.(sessionId)
        if (writer?.close) await writer.close()
      } catch { /* ignore */ }
      try {
        const sqliteWriter = sp?.sqlite?.writers?.get?.(sessionId)
        if (sqliteWriter?.close) await sqliteWriter.close()
      } catch { /* ignore */ }
      try { sp?.coldLogMemo?.delete?.(sessionId) } catch { /* ignore */ }
      const dshHome = getService(ctx, 'profileContext')?.home || process.env.DSH_HOME
      if (dshHome) {
        const sessionsRoot = join(dshHome, 'sessions')
        if (existsSync(sessionsRoot)) {
          let entries = []
          try {
            entries = readdirSync(sessionsRoot, { withFileTypes: true })
          } catch { /* ignore unreadable sessions root */ }
          for (const entry of entries) {
            // Skip files like .DS_Store (prevents ENOTDIR) and DSH SQLite .segments store.
            if (!entry.isDirectory() || entry.name === '.segments') continue
            try {
              rmSync(join(sessionsRoot, entry.name, sessionId), { recursive: true, force: true })
            } catch { /* ignore per-project cleanup errors */ }
          }
        }
        try {
          rmSync(join(dshHome, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`), { force: true })
        } catch { /* ignore */ }
      }
      // DSH keeps archive entries after the transcript is removed. Studio can reuse its scope ID.
      if (wr?.archivedSessionIds?.includes(sessionId)) {
        await wr.unarchiveSession(sessionId).catch(() => {})
      }
      return { ok: true, status: 200, data: { ok: true } }
    } finally {
      if (waitTimer) clearTimeout(waitTimer)
      observer.forgetSession(sessionId)
      forgetHostTurn(sessionId)
      clearTurnEpoch(sessionId)
      if (acquired) startingOrRunning.delete(sessionId)
    }
  }

  async function syncSession(body = {}) {
    const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : ''
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
      return { ok: false, status: 400, code: 'invalid_argument', error: 'A valid session_id is required' }
    }
    let sinceSeq = null
    if (body.since_seq !== undefined && body.since_seq !== null) {
      if (!Number.isSafeInteger(body.since_seq) || body.since_seq < -1) {
        return { ok: false, status: 400, code: 'invalid_argument', error: 'since_seq must be an integer >= -1' }
      }
      sinceSeq = body.since_seq
    }
    let expectedCreatedAt = null
    if (body.expected_created_at !== undefined && body.expected_created_at !== null) {
      if (!Number.isSafeInteger(body.expected_created_at) || body.expected_created_at < 0) {
        return { ok: false, status: 400, code: 'invalid_argument', error: 'expected_created_at must be a non-negative safe integer' }
      }
      expectedCreatedAt = body.expected_created_at
    }
    let maxTurns = 30
    if (body.max_turns !== undefined && body.max_turns !== null) {
      if (typeof body.max_turns !== 'number' || !Number.isFinite(body.max_turns)) {
        return { ok: false, status: 400, code: 'invalid_argument', error: 'max_turns must be a finite number' }
      }
      maxTurns = Math.max(1, Math.min(60, Math.trunc(body.max_turns)))
    }

    const notFoundResponse = () => ({
      ok: true,
      status: 200,
      data: {
        status: 'not_found',
        session_id: sessionId,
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

    const sq = getService(ctx, 'sessionQuery')
    let obs = null
    if (typeof sq?.observeSession === 'function') {
      try {
        obs = await sq.observeSession(sessionId, { projectionMode: 'none' })
      } catch (err) {
        if (err?.code === 'SESSION_QUERY_SESSION_NOT_FOUND' || err?.code === 'session/not-found') {
          return notFoundResponse()
        }
        return { ok: false, status: 500, code: 'internal_error', error: String(err?.message || err) }
      }
    } else {
      const liveSession = getService(ctx, 'agents')?.get?.(sessionId)?.session ?? null
      if (!liveSession) return notFoundResponse()
      const liveEvents = Array.isArray(liveSession.events)
        ? liveSession.events
        : (typeof liveSession.snapshotEvents === 'function' ? liveSession.snapshotEvents() : [])
      const liveSeq = Number.isSafeInteger(liveSession.seq) && liveSession.seq >= 0
        ? liveSession.seq
        : liveEvents.length
      obs = {
        source: 'live',
        header: liveSession.header,
        cursor: liveSeq === 0 ? -1 : liveSeq - 1,
        data: typeof liveSession.readonlyView === 'function'
          ? liveSession.readonlyView()
          : (typeof liveSession.readEvents === 'function' ? liveSession : null),
        events: liveEvents,
      }
    }

    try {
      if (!obs) return notFoundResponse()
      if (!await sessions.canObserve(sessionId, obs)) {
        return {
          ok: false,
          status: 403,
          code: 'invalid_argument',
          error: 'This DSH conversation was opened outside the ColabReel bridge',
        }
      }

      const rawCreatedAt = obs.header?.createdAt
      const dshCreatedAt = Number.isSafeInteger(rawCreatedAt) && rawCreatedAt >= 0 ? rawCreatedAt : null
      const logCursor = Number.isSafeInteger(obs.cursor) && obs.cursor >= -1
        ? obs.cursor
        : (Array.isArray(obs.events) ? obs.events.length - 1 : -1)
      const isLive = obs.source === 'live'
      const isArchived = getService(ctx, 'workspaceRegistry')?.archivedSessionIds?.includes(sessionId) === true

      const epochReset = Boolean(
        (expectedCreatedAt !== null && dshCreatedAt !== expectedCreatedAt)
        || (sinceSeq !== null && sinceSeq > logCursor),
      )

      const baselineCursor = epochReset ? -1 : (sinceSeq ?? -1)
      const fromSeq = baselineCursor + 1

      const hasLiveActivity = Boolean(
        observer.openTurns.has(sessionId)
        || activeBridgeTurns.has(sessionId)
        || activeBridgeCommands.has(sessionId)
        || startingOrRunning.has(sessionId)
        || getService(ctx, 'agents')?.get?.(sessionId)?.status === 'running',
      )

      // O(1) fast path: already caught up on this epoch, zero event reads.
      if (!epochReset && fromSeq > logCursor) {
        return {
          ok: true,
          status: 200,
          data: {
            status: 'up_to_date',
            session_id: sessionId,
            dsh_created_at: dshCreatedAt,
            cursor: logCursor,
            log_cursor: logCursor,
            epoch_reset: false,
            in_progress: hasLiveActivity,
            active_turn_start_seq: null,
            truncated: false,
            skipped_turns: 0,
            turns: [],
          },
        }
      }

      const readBounded = async (startSeq) => {
        if (startSeq > logCursor) return []
        let slice = []
        if (typeof obs.data?.readEvents === 'function') {
          slice = await obs.data.readEvents(startSeq, logCursor + 1)
        } else if (Array.isArray(obs.events)) {
          slice = obs.events.slice(startSeq, logCursor + 1)
        }
        return Array.isArray(slice) ? slice : []
      }

      const events = await readBounded(fromSeq)
      let projected = projectEventsToTurns(events, {
        header: obs.header ?? null,
        isLive,
        isArchived,
        maxTurns,
        baselineCursor,
        logCursor,
      })

      // If fromSeq landed inside a turn or command that started earlier (e.g., `/goal` 0ms race where
      // Round 1 `turn/start` precedes `command/done`), fall back once to `[0, logCursor + 1)` and
      // filter completed spans to `endSeq >= fromSeq` so nothing is dropped or duplicated.
      if (fromSeq > 0 && projected.needsEarlierContext) {
        const fullEvents = await readBounded(0)
        projected = projectEventsToTurns(fullEvents, {
          header: obs.header ?? null,
          isLive,
          isArchived,
          maxTurns,
          baselineCursor,
          logCursor,
          minEndSeq: fromSeq,
        })
      }

      return {
        ok: true,
        status: 200,
        data: {
          status: 'synced',
          session_id: sessionId,
          dsh_created_at: dshCreatedAt,
          cursor: projected.cursor,
          log_cursor: logCursor,
          epoch_reset: epochReset,
          in_progress: Boolean(projected.hasOpenLogUnit || hasLiveActivity),
          active_turn_start_seq: projected.active_turn_start_seq,
          truncated: projected.truncated,
          skipped_turns: projected.skipped_turns,
          turns: projected.turns,
        },
      }
    } finally {
      obs?.[Symbol.dispose]?.()
    }
  }

  async function completeLlm(body = {}, outerSignal = null) {
    activeLlmCount += 1
    try {
      const llm = getService(ctx, 'llm')
      const dm = getService(ctx, 'agentDefaultModel')
      const att = getService(ctx, 'attachments')
      if (!llm || !dm) {
        return { ok: false, status: 503, code: 'internal_error', error: 'dsh llm service unavailable' }
      }
      const selection = dm.currentSelection()
      const provider = (typeof body.provider === 'string' && body.provider.trim()) || selection?.provider || ''
      const model = (typeof body.model === 'string' && body.model.trim()) || selection?.model || ''
      if (!provider || !model) {
        return { ok: false, status: 400, code: 'model_unconfigured', error: '尚未配置可用模型' }
      }
      try {
        await llm.resolveCallConfig({ provider, model })
      } catch (err) {
        return { ok: false, status: 400, code: 'model_unconfigured', error: String(err?.message || err) }
      }

      const inputMessages = Array.isArray(body.messages) ? body.messages : []
      const images = Array.isArray(body.images) ? body.images : []
      let systemPrompt = typeof body.system_prompt === 'string' ? body.system_prompt : ''
      const formatted = []
      for (const msg of inputMessages) {
        if (!msg || typeof msg !== 'object') continue
        if (msg.role === 'system') {
          const text = extractTextContent(msg.content)
          if (text) systemPrompt = systemPrompt ? `${systemPrompt}\n\n${text}` : text
          continue
        }
        if (msg.role !== 'user' && msg.role !== 'assistant') continue
        const parts = []
        if (typeof msg.content === 'string') {
          if (msg.content) parts.push({ type: 'text', text: msg.content })
        } else if (Array.isArray(msg.content)) {
          for (const item of msg.content) {
            if (item?.type === 'text' && item.text) parts.push({ type: 'text', text: String(item.text) })
          }
        }
        formatted.push({ role: msg.role, content: parts })
      }

      if (images.length > 0) {
        if (!att) return { ok: false, status: 503, code: 'internal_error', error: 'attachments service unavailable' }
        let target = [...formatted].reverse().find((m) => m.role === 'user')
        if (!target) {
          target = { role: 'user', content: [] }
          formatted.push(target)
        }
        target.content.push(...await chatImages(att, images))
      }

      if (formatted.length === 0) {
        return { ok: false, status: 400, code: 'invalid_argument', error: 'messages required' }
      }

      const ac = new AbortController()
      const signal = outerSignal ? AbortSignal.any([outerSignal, ac.signal]) : ac.signal
      let text = ''
      let finishReason = 'stop'
      let failure = null
      const stream = llm.stream({
        provider,
        model,
        maxTokens: Number.isInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : 8192,
        ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
        ...(systemPrompt ? { system: systemPrompt } : {}),
        messages: formatted,
        signal,
      })
      for await (const chunk of stream) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
        } else if (chunk?.type === 'finish') {
          finishReason = chunk.reason?.kind ?? finishReason
          if (chunk.reason?.kind === 'error') {
            failure = chunk.reason.failure ?? { message: 'Model stream error' }
          }
        }
      }
      if (failure) {
        return {
          ok: false,
          status: 502,
          code: failure.code === 'MISSING_CREDENTIAL' ? 'model_unconfigured' : 'model_error',
          error: String(failure.message || 'Model call failed'),
        }
      }
      return { ok: true, status: 200, data: { text, model, provider, finish_reason: finishReason } }
    } finally {
      activeLlmCount = Math.max(0, activeLlmCount - 1)
    }
  }

  async function runTurn(body = {}, emitEvent, outerSignal = null) {
    const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : ''
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
      return { ok: false, status: 400, code: 'invalid_argument', error: 'A valid session_id is required' }
    }
    if (startingOrRunning.has(sessionId)) return { ok: false, status: 409, code: 'busy', error: 'Session is busy' }
    startingOrRunning.add(sessionId)
    try {
      return await runSessionTurn(sessionId, body, emitEvent, outerSignal)
    } finally {
      startingOrRunning.delete(sessionId)
    }
  }

  async function runSessionTurn(sessionId, body, emitEvent, outerSignal) {
    const sc = getService(ctx, 'sessionController')
    const llm = getService(ctx, 'llm')
    if (!sc || !llm) {
      return { ok: false, status: 503, code: 'internal_error', error: 'dsh sessionController unavailable' }
    }
    const turnId = typeof body.turn_id === 'string' && body.turn_id.trim() ? body.turn_id.trim() : `turn_${Date.now()}`
    const rawMessage = typeof body.message === 'string' ? body.message : ''
    const cmd = body.command && typeof body.command === 'object' ? body.command : null
    if (!rawMessage.trim() && !cmd?.name) {
      return { ok: false, status: 400, code: 'invalid_argument', error: 'A message or command is required' }
    }
    const interactive = body.interactive_questions === true
    const understandsReasons = typeof body.interactive_questions === 'boolean'
    const isArchived = () => getService(ctx, 'workspaceRegistry')?.archivedSessionIds?.includes(sessionId) === true
    const resolved = await sessions.resolve(sc, sessionId, body.preset)
    if (resolved.error) {
      const { code, message } = resolved.error
      if (code === 'session_archived') return { ok: false, status: 409, code: understandsReasons ? code : 'turn_blocked', error: message }
      if (code === 'busy') return { ok: false, status: 409, code, error: message }
      if (code === 'invalid_argument') return { ok: false, status: 400, code, error: message }
      return { ok: false, status: 500, code: 'internal_error', error: message || code || 'Session unavailable' }
    }
    const { agent, state: sessionState } = resolved
    const rawCreatedAt = agent.session?.header?.createdAt
    const dshCreatedAt = Number.isSafeInteger(rawCreatedAt) && rawCreatedAt >= 0 ? rawCreatedAt : null

    if (typeof body.provider === 'string' && body.provider && typeof body.model === 'string' && body.model) {
      deferredModelBySession.delete(sessionId)
      try {
        await llm.resolveCallConfig({ provider: body.provider, model: body.model })
        agent.model.select({ provider: body.provider, model: body.model })
      } catch (err) {
        return { ok: false, status: 400, code: 'model_unconfigured', error: String(err?.message || err) }
      }
    } else {
      const pending = deferredModelBySession.get(sessionId)
      deferredModelBySession.delete(sessionId)
      const dmSelection = getService(ctx, 'agentDefaultModel')?.currentSelection?.()
      const target = pending ?? (dmSelection?.provider && dmSelection?.model ? dmSelection : null)
      let current = agent.model.current()
      if (target && (
        current?.provider !== target.provider
        || current?.model !== target.model
        || (target.reasoningEffort || '') !== (current?.reasoningEffort || '')
      )) {
        try {
          await llm.resolveCallConfig({ provider: target.provider, model: target.model })
          agent.model.select(target)
          current = agent.model.current()
        } catch (err) {
          return { ok: false, status: 400, code: 'model_unconfigured', error: String(err?.message || err) }
        }
      }
      if (!current?.provider || !current?.model) {
        return { ok: false, status: 400, code: 'model_unconfigured', error: '尚未配置可用模型' }
      }
      try {
        await llm.resolveCallConfig({ provider: current.provider, model: current.model })
      } catch (err) {
        return { ok: false, status: 400, code: 'model_unconfigured', error: String(err?.message || err) }
      }
    }

    const activeModel = agent.model.current()
    emitEvent({
      type: 'session',
      state: sessionState,
      process_id: process.pid,
      model: activeModel?.model || '',
      ...buildDshProvenance({ dshCreatedAt }),
    })

    const ac = new AbortController()
    if (outerSignal?.aborted) return { ok: false, status: 409, code: 'turn_stopped', error: 'Turn was stopped' }
    const onOuterAbort = () => {
      ac.abort()
      if (agent.status === 'running') agent.cancel({ kind: 'user' })
    }
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true })

    // Direct DSH host command execution (e.g. /compact, /goal) when registered on the agent/root commands registry.
    // Track `activeBridgeCommands` (NOT `activeBridgeTurns`) so standalone `command/run`+`command/done` is suppressed
    // in SessionObserver while allowing `goal-round-driver`'s Goal Round 1 `turn/start` to be captured immediately!
    const skillCommand = cmd?.source === 'skill' || cmd?.source?.startsWith('skill:')
    if (cmd?.name && !skillCommand) {
      const cmdSvc = agent?.ctx?.get?.('commands') ?? getService(ctx, 'commands')
      if (cmdSvc?.find?.(agent, cmd.name) && typeof cmdSvc.execute === 'function') {
        const normalizedCmdName = String(cmd.name || '').replace(/^\/+/, '').trim()
        const line = cmd.args ? `/${cmd.name} ${cmd.args}` : `/${cmd.name}`
        const cmdToken = Symbol('bridge-command')
        activeTurnAborts.set(sessionId, ac)
        activeBridgeCommands.set(sessionId, cmdToken)
        let cmdHeartbeat = null
        if (heartbeatIntervalMs > 0) {
          cmdHeartbeat = setInterval(() => {
            if (!ac.signal.aborted) emitEvent({ type: 'heartbeat' })
          }, heartbeatIntervalMs)
          cmdHeartbeat.unref?.()
        }
        const seenCmdRuns = new Map()
        const seenCmdDones = new Map()
        let fallbackCmdId = null
        const offCmdEvents = ctx.on('session/event', (session, ev) => {
          const sid = session?.id ?? session?.header?.id
          if (sid !== sessionId || !ev) return
          const data = ev.data || {}
          const evSeq = Number.isSafeInteger(ev.seq) && ev.seq >= 0 ? ev.seq : null
          if (ev.type === 'command/run') {
            const cid = typeof data.commandId === 'string' && data.commandId ? data.commandId : ''
            const evName = String(data.name || '').replace(/^\/+/, '').trim()
            if (cid) {
              seenCmdRuns.set(cid, { startSeq: evSeq, name: evName })
              if (!fallbackCmdId && evName === normalizedCmdName) fallbackCmdId = cid
            }
          } else if (ev.type === 'command/done') {
            const cid = typeof data.commandId === 'string' && data.commandId ? data.commandId : ''
            if (cid) {
              seenCmdDones.set(cid, { endSeq: evSeq })
              if (!fallbackCmdId && seenCmdRuns.get(cid)?.name === normalizedCmdName) fallbackCmdId = cid
            }
          }
        })
        const resolveCmdMeta = (execRes = null) => {
          const explicitCid = typeof execRes?.commandId === 'string' && execRes.commandId ? execRes.commandId : ''
          let matchedCid = (explicitCid && (seenCmdRuns.has(explicitCid) || seenCmdDones.has(explicitCid)))
            ? explicitCid
            : fallbackCmdId
          if (!matchedCid && seenCmdRuns.size === 1) {
            matchedCid = seenCmdRuns.keys().next().value
          }
          const cmdStartSeq = matchedCid ? (seenCmdRuns.get(matchedCid)?.startSeq ?? null) : null
          const cmdEndSeq = matchedCid ? (seenCmdDones.get(matchedCid)?.endSeq ?? null) : null
          return buildDshProvenance({
            dshCreatedAt,
            dshStartSeq: cmdStartSeq,
            dshEndSeq: cmdEndSeq,
          })
        }
        try {
          const execRes = await cmdSvc.execute(agent, line, [], ac.signal)
          const outcome = execRes?.result ?? execRes
          const cmdMeta = resolveCmdMeta(execRes)
          if (ac.signal.aborted) {
            emitEvent({ type: 'error', code: 'turn_stopped', message: '已停止生成', ...cmdMeta })
          } else if (outcome?.kind === 'error') {
            emitEvent({ type: 'error', code: 'model_error', message: String(outcome.text || '命令执行失败'), ...cmdMeta })
          } else {
            emitEvent({ type: 'done', message: String(outcome?.text || `已执行 /${cmd.name}`), ...cmdMeta })
          }
          return { ok: true, status: 200, data: { settled: true, ...cmdMeta } }
        } catch (err) {
          const cmdMeta = resolveCmdMeta(null)
          if (ac.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
            emitEvent({ type: 'error', code: 'turn_stopped', message: '已停止生成', ...cmdMeta })
          } else {
            emitEvent({ type: 'error', code: 'model_error', message: String(err?.message || err), ...cmdMeta })
          }
          return { ok: true, status: 200, data: { settled: true, ...cmdMeta } }
        } finally {
          offCmdEvents?.()
          if (cmdHeartbeat) clearInterval(cmdHeartbeat)
          if (activeBridgeCommands.get(sessionId) === cmdToken) activeBridgeCommands.delete(sessionId)
          if (activeTurnAborts.get(sessionId) === ac) activeTurnAborts.delete(sessionId)
          outerSignal?.removeEventListener('abort', onOuterAbort)
        }
      }
    }

    let promptText = rawMessage.trim()
      ? rawMessage
      : (cmd?.name ? (cmd.args ? `/${cmd.name} ${cmd.args}` : `/${cmd.name}`) : '')
    if (skillCommand && cmd?.name) {
      promptText = cmd.args ? `请使用技能 ${cmd.name} 处理以下请求：\n${cmd.args}` : `请按技能 ${cmd.name} 执行。`
      const matchedSkill = resolveStudioSkills(skillsDir).find((skill) => skill.name === cmd.name)
      if (matchedSkill) {
        const resDir = matchedSkill.resourceBase?.path ? `\n\n技能资源目录：${matchedSkill.resourceBase.path}` : ''
        promptText = `${matchedSkill.content}${resDir}\n\n${promptText}`
      }
    }
    const prior = sessionState === 'new' ? body.history : body.local_history
    if (Array.isArray(prior) && prior.length > 0) {
      promptText = '本编辑器先前的对话记录：\n' + JSON.stringify(prior) + '\n用户当前请求：\n' + promptText
    }
    if (typeof body.context_note === 'string' && body.context_note.trim()) {
      promptText = `[当前界面上下文] ${body.context_note.trim()}\n\n${promptText}`
    }

    // Prepare prompt image attachments BEFORE claiming activeTurnAborts / questions.bind / activeBridgeTurns
    // so an async `attachments.saveImage` await cannot hijack a concurrent host turn starting in the meantime.
    let imageParts = []
    if (Array.isArray(body.images) && body.images.length > 0) {
      try {
        const att = getService(ctx, 'attachments')
        imageParts = typeof att?.admitPromptContent === 'function'
          ? encodedPromptImages(body.images)
          : await chatImages(att, body.images)
      } catch (err) {
        outerSignal?.removeEventListener('abort', onOuterAbort)
        const baseMeta = buildDshProvenance({ dshCreatedAt })
        const code = ac.signal.aborted
          ? 'turn_stopped'
          : (isArchived() ? (understandsReasons ? 'session_archived' : 'turn_blocked') : 'model_error')
        emitEvent({ type: 'error', code, message: ac.signal.aborted ? '已停止生成' : String(err?.message || err), ...baseMeta })
        return { ok: true, status: 200, data: { settled: true, ...baseMeta } }
      }
    }
    if (ac.signal.aborted) {
      outerSignal?.removeEventListener('abort', onOuterAbort)
      const baseMeta = buildDshProvenance({ dshCreatedAt })
      emitEvent({ type: 'error', code: 'turn_stopped', message: '已停止生成', ...baseMeta })
      return { ok: true, status: 200, data: { settled: true, ...baseMeta } }
    }

    activeTurnAborts.set(sessionId, ac)

    let promptFailed = false
    let promptErrorMessage = ''
    let settled = false
    let sawTurnStart = false
    let turnEnded = false
    let dshStartSeq = null
    let dshEndSeq = null
    let dshTurn = null
    const turnEndGate = Promise.withResolvers()

    const hasIdleTimeout = typeof body.idle_timeout_seconds === 'number'
      && Number.isFinite(body.idle_timeout_seconds)
      && body.idle_timeout_seconds > 0
    const idleTimeoutMs = hasIdleTimeout ? Math.max(50, Math.round(body.idle_timeout_seconds * 1000)) : 0
    const timeoutSeconds = typeof body.timeout_seconds === 'number' && Number.isFinite(body.timeout_seconds) && body.timeout_seconds > 0
      ? body.timeout_seconds
      : (hasIdleTimeout ? Math.max(180, body.idle_timeout_seconds) : 180)

    let timedOut = false
    let hardRemainingMs = Math.max(100, Math.round(timeoutSeconds * 1000))
    let hardDeadlineAt = performance.now() + hardRemainingMs
    let hardTimer = null
    let idleTimer = null
    let heartbeatTimer = null
    let questionWaiting = 0
    let approvalWaiting = 0
    let openToolCalls = 0
    let paused = false

    const expire = () => {
      if (settled) return
      timedOut = true
      ac.abort()
      // DSH only persists AgentCancelCause kinds user|parent|hook|disposed; any other kind is
      // written as turn/end reason:null and makes the whole session unloadable.
      if (agent.status === 'running') agent.cancel(TURN_TIMEOUT_CANCEL)
    }

    const armHardTimer = () => {
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = null }
      if (settled || ac.signal.aborted || paused) return
      hardDeadlineAt = performance.now() + hardRemainingMs
      hardTimer = setTimeout(expire, Math.max(0, hardRemainingMs))
      hardTimer.unref?.()
    }

    const armIdleTimer = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
      if (!hasIdleTimeout || settled || ac.signal.aborted || paused || openToolCalls > 0) return
      idleTimer = setTimeout(expire, idleTimeoutMs)
      idleTimer.unref?.()
    }

    const syncPauseState = () => {
      const nextPaused = questionWaiting > 0 || approvalWaiting > 0
      if (nextPaused === paused) return
      paused = nextPaused
      if (paused) {
        if (hardTimer) { clearTimeout(hardTimer); hardTimer = null }
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
        hardRemainingMs = Math.max(0, hardDeadlineAt - performance.now())
      } else {
        armHardTimer()
        armIdleTimer()
      }
    }

    const touchActivity = () => {
      if (!settled && !ac.signal.aborted) armIdleTimer()
    }

    const clearTurnTimers = () => {
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = null }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
    }

    const translator = createTurnEventTranslator({
      emitEvent,
      onActivity: touchActivity,
      onPauseChange: (count) => {
        approvalWaiting = count
        syncPauseState()
      },
      onToolRunningChange: (count) => {
        openToolCalls = count
        if (count > 0) {
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
        } else {
          armIdleTimer()
        }
      },
    })

    armHardTimer()
    armIdleTimer()
    if (heartbeatIntervalMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (settled || ac.signal.aborted) return
        emitEvent({ type: 'heartbeat' })
      }, heartbeatIntervalMs)
      heartbeatTimer.unref?.()
    }

    let offQuestions = questions.bind(
      agent,
      sessionId,
      turnId,
      emitEvent,
      ac.signal,
      (count) => {
        questionWaiting = count
        syncPauseState()
      },
      { interceptQuestions: interactive },
    )

    const bridgeClaim = {
      turnId,
      claimed: false,
      claimedTurnNumber: null,
      claimedStartSeq: null,
      awaitingOwnTurnStart: false,
      skippedForeignTurns: new Set(),
      preQueue: [],
      pendingClaimDeleteSkip: 0,
    }
    activeBridgeTurns.set(sessionId, bridgeClaim)

    const buildPromptMeta = () => buildDshProvenance({
      dshCreatedAt,
      dshStartSeq: dshStartSeq ?? bridgeClaim.claimedStartSeq,
      dshEndSeq: turnEnded ? dshEndSeq : null,
      dshTurn: dshTurn ?? bridgeClaim.claimedTurnNumber,
    })

    let offAssistantStream, offEvent, offAgentError, offQuestionGuard
    const detachPromptTurn = () => {
      if (activeBridgeTurns.get(sessionId) === bridgeClaim) {
        activeBridgeTurns.delete(sessionId)
      }
      if (activeTurnAborts.get(sessionId) === ac) {
        activeTurnAborts.delete(sessionId)
      }
      offQuestions?.()
      offQuestions = null
      translator.flushPendingApprovals()
      offQuestionGuard?.()
      offQuestionGuard = null
      offAgentError?.()
      offAgentError = null
      offEvent?.()
      offEvent = null
      offAssistantStream?.()
      offAssistantStream = null
    }

    const isForeignEventAhead = (turnNum) => {
      if (observer.openTurns.has(sessionId)) return true
      if (typeof turnNum === 'number' && bridgeClaim.skippedForeignTurns.has(turnNum)) return true
      if (bridgeClaim.awaitingOwnTurnStart && !bridgeClaim.claimed) return true
      if (
        bridgeClaim.claimedTurnNumber !== null
        && typeof turnNum === 'number'
        && turnNum !== bridgeClaim.claimedTurnNumber
      ) {
        return true
      }
      return false
    }

    const onAssistantStream = (payload) => {
      const streamAgent = payload?.agent
      const frame = payload?.frame
      if (settled || turnEnded || streamAgent?.id !== sessionId || !frame) return
      if (isForeignEventAhead(frame.turn)) return
      translator.handleAssistantStream(frame)
    }

    const onSessionEvent = (session, ev) => {
      const sid = session?.id ?? session?.header?.id
      if (settled || turnEnded || sid !== sessionId || !ev) return
      const kind = ev.type
      const data = ev.data || {}
      const evSeq = Number.isSafeInteger(ev.seq) && ev.seq >= 0 ? ev.seq : null
      if (kind === 'agent/inbox/spliced') return
      if (kind === 'turn/start') {
        if (!bridgeClaim.claimed) return
        sawTurnStart = true
        if (!ac.signal.aborted) activeTurnAborts.set(sessionId, ac)
        if (bridgeClaim.claimedTurnNumber === null && typeof data.turn === 'number') {
          bridgeClaim.claimedTurnNumber = data.turn
        }
        if (bridgeClaim.claimedStartSeq === null && evSeq !== null) {
          bridgeClaim.claimedStartSeq = evSeq
        }
        if (dshStartSeq === null && bridgeClaim.claimedStartSeq !== null) {
          dshStartSeq = bridgeClaim.claimedStartSeq
        }
        if (dshTurn === null && bridgeClaim.claimedTurnNumber !== null) {
          dshTurn = bridgeClaim.claimedTurnNumber
        }
        touchActivity()
        return
      }
      if (isForeignEventAhead(data.turn)) return
      translator.handleSessionEvent(ev)
      if (kind === 'turn/end') {
        turnEnded = true
        if (evSeq !== null) dshEndSeq = evSeq
        if (dshTurn === null && typeof data.turn === 'number') dshTurn = data.turn
        // Release activeBridgeTurns, question bindings, and per-turn listeners synchronously inside
        // turn/end so any back-to-back Turn N+1 is captured cleanly by SessionObserver!
        detachPromptTurn()
        turnEndGate.resolve()
      }
    }

    const onAgentError = (payload) => {
      if (settled || turnEnded || payload?.agent?.id !== sessionId) return
      if (isForeignEventAhead(payload?.turn)) return
      translator.handleAgentError(payload?.error)
    }

    try {
      offAssistantStream = ctx.on('agent/assistant-stream', onAssistantStream)
      offEvent = ctx.on('session/event', onSessionEvent)
      offAgentError = ctx.on('agent/error', onAgentError)
      if (!interactive) offQuestionGuard = agent.ctx.get?.('tools')?.guard?.(exec =>
        exec.agent === agent && exec.name === 'ask_user_question'
          ? '请直接在本轮最终回复中写出要问用户的问题，等待工作台用户发下一条消息。'
          : undefined)
      const promptRes = await sc.prompt({
        sessionId,
        requestId: turnId,
        mode: 'queue',
        content: [{ type: 'text', text: promptText }, ...imageParts],
      }, ac.signal)
      if (promptRes?.error) {
        promptFailed = true
        promptErrorMessage = String(promptRes.error.message || promptRes.error.code || 'prompt failed')
      } else if (!turnEnded) {
        let graceTimer, onAbort
        const waitIdleFallback = async () => {
          await agent.whenIdle()
          if (sawTurnStart && !turnEnded) {
            await turnEndGate.promise
          }
        }
        try {
          await Promise.race([
            turnEndGate.promise,
            waitIdleFallback(),
            new Promise((resolve) => {
              onAbort = () => {
                graceTimer = setTimeout(resolve, abortGraceMs)
                graceTimer.unref?.()
              }
              if (ac.signal.aborted) onAbort()
              else ac.signal.addEventListener('abort', onAbort, { once: true })
            }),
          ])
        } finally {
          if (onAbort) ac.signal.removeEventListener('abort', onAbort)
          clearTimeout(graceTimer)
        }
      }
      clearTurnTimers()
      // Flush any open question_resolved / host_approval before emitting terminal done/error
      // so the graceTimer exit path never drops question_resolved.
      detachPromptTurn()
      settled = true
      const state = translator.getState()
      const failed = promptFailed || state.failed
      const errorMessage = promptErrorMessage || state.errorMessage
      const turnEndReason = state.turnEndReason
      const promptMeta = buildPromptMeta()
      if (timedOut || (turnEndReason === 'aborted' && state.turnEndCancelKind === 'hook' && state.turnEndCancelReason === 'colabreel-turn-timeout')) {
        emitEvent({ type: 'error', code: 'turn_timeout', message: '本轮对话超时，已自动停止', ...promptMeta })
      } else if (ac.signal.aborted || turnEndReason === 'aborted' || turnEndReason === 'cancelled' || turnEndReason === 'forked') {
        emitEvent({ type: 'error', code: 'turn_stopped', message: '已停止生成', ...promptMeta })
      } else if (turnEndReason === 'interrupted') {
        emitEvent({ type: 'error', code: 'host_disconnected', message: '宿主连接中断，本轮未完成', ...promptMeta })
      } else if (turnEndReason === 'blocked' || (failed && isArchived())) {
        const code = understandsReasons ? (isArchived() ? 'session_archived' : 'session_blocked') : 'turn_blocked'
        emitEvent({ type: 'error', code, message: 'DSH 阻止了这轮对话', ...promptMeta })
      } else if (failed || turnEndReason === 'error') {
        emitEvent({ type: 'error', code: 'model_error', message: errorMessage || '助手未完成', ...promptMeta })
      } else {
        emitEvent({ type: 'done', message: state.answer, ...promptMeta })
      }
    } catch (err) {
      clearTurnTimers()
      detachPromptTurn()
      settled = true
      const state = translator.getState()
      const turnEndReason = state.turnEndReason
      const promptMeta = buildPromptMeta()
      const code = timedOut
        ? 'turn_timeout'
        : ((ac.signal.aborted || turnEndReason === 'aborted' || turnEndReason === 'cancelled' || turnEndReason === 'forked')
          ? 'turn_stopped'
          : (isArchived() ? (understandsReasons ? 'session_archived' : 'turn_blocked') : 'model_error'))
      emitEvent({ type: 'error', code, message: String(err?.message || err), ...promptMeta })
    } finally {
      clearTurnTimers()
      settled = true
      detachPromptTurn()
      ac.abort()
      translator.dispose()
      outerSignal?.removeEventListener('abort', onOuterAbort)
    }
    return { ok: true, status: 200, data: { settled: true, ...buildPromptMeta() } }
  }

  async function dispose() {
    observer.dispose()
    offAgentDisposed?.()
    for (const ac of activeTurnAborts.values()) ac.abort()
    activeTurnAborts.clear()
    activeBridgeTurns.clear()
    activeBridgeCommands.clear()
    hostTurnSinks.clear()
    deferredModelBySession.clear()
    questions.dispose()
    await sessions.dispose()
  }

  return {
    sessions,
    observer,
    addHostTurnSink,
    abortHostTurnQuestions,
    buildStatus,
    selectModel,
    stopTurn,
    forkSession,
    forgetSession,
    syncSession,
    completeLlm,
    runTurn,
    answerQuestion: body => questions.answer(body),
    dispose,
  }
}
