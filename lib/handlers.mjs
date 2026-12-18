// Core DSH host RPC handlers exposed over the reverse WebSocket bridge.
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectCommands, collectSkills, resolveStudioSkills } from './commands.mjs'
import { BridgeSessions, hostDefaultPreset } from './bridge-sessions.mjs'
import { clearTurnEpoch, getRootContext, getService, PLUGIN_VERSION } from './shared.mjs'
import { chatImages, encodedPromptImages } from './images.mjs'
import { createQuestionBridge } from './questions.mjs'

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000
const DEFAULT_ABORT_GRACE_MS = 2500

/** Valid DSH AgentCancelCause for the bridge's own turn deadline (kinds: user|parent|hook|disposed). */
export const TURN_TIMEOUT_CANCEL = Object.freeze({ kind: 'hook', reason: 'colabreel-turn-timeout' })
export { PLUGIN_VERSION }

function extractTextContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part) => part?.type === 'text').map((part) => String(part.text || '')).join('')
}

function extractReasoningBlocks(content) {
  if (!Array.isArray(content)) return []
  const blocks = []
  for (let i = 0; i < content.length; i += 1) {
    const part = content[i]
    if (!part || typeof part !== 'object') continue
    if (part.type === 'reasoning' || part.type === 'thinking') {
      const text = typeof part.text === 'string'
        ? part.text
        : (typeof part.thinking === 'string' ? part.thinking : '')
      if (text) blocks.push({ index: i, text })
    }
  }
  return blocks
}

function summarizeToolOutput(rawText) {
  const trimmed = String(rawText || '').trim()
  if (!trimmed) return ''
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const key of ['summary', 'message', 'status']) {
        if (typeof parsed[key] === 'string' && parsed[key].trim()) {
          return parsed[key].trim().slice(0, 240)
        }
      }
    }
  } catch { /* non-JSON output */ }
  return trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed
}

function extractCacheUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  // Canonical DSH 0.3.0 TokenUsage: cacheReadTokens and inputTokens are mutually exclusive.
  if (typeof usage.cacheReadTokens === 'number') {
    const miss = typeof usage.inputTokens === 'number'
      ? usage.inputTokens
      : (typeof usage.cacheWriteTokens === 'number' ? usage.cacheWriteTokens : 0)
    return { hit: usage.cacheReadTokens, miss }
  }
  const hit = usage.cacheRead ?? usage.promptCacheHitTokens ?? usage.prompt_cache_hit_tokens
    ?? usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens
  if (typeof hit !== 'number') return null
  const explicitMiss = usage.promptCacheMissTokens ?? usage.prompt_cache_miss_tokens ?? usage.uncachedInputTokens
  if (typeof explicitMiss === 'number') return { hit, miss: explicitMiss }
  if (typeof usage.cacheRead === 'number' && typeof usage.input === 'number') {
    return { hit, miss: usage.input }
  }
  const prompt = usage.promptTokens ?? usage.prompt_tokens
  if (typeof prompt === 'number') return { hit, miss: Math.max(0, prompt - hit) }
  return { hit, miss: typeof usage.cacheWrite === 'number' ? usage.cacheWrite : 0 }
}

function latestStreamAttempt(streamAttempts) {
  let latest = null
  for (const item of streamAttempts.values()) latest = item
  return latest
}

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
  const startingOrRunning = new Set()
  const questions = createQuestionBridge(ctx)
  const deferredModelBySession = new Map()
  let activeLlmCount = 0

  const offAgentDisposed = ctx.on('agent/disposed', ({ agent }) => {
    const sid = agent?.id ?? agent?.session?.header?.id
    if (sid) {
      deferredModelBySession.delete(sid)
      clearTurnEpoch(sid)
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
    const sessionId = typeof body.session_id === 'string' ? body.session_id : ''
    const agents = getService(ctx, 'agents')
    const agent = sessionId && agents ? agents.get(sessionId) : null
    if (!sessions.scopes.has(agent)) return { ok: true, status: 409, data: { state: 'unconfirmed' } }
    const active = activeTurnAborts.get(sessionId)
    if (active) active.abort()
    if (agent.status === 'idle') return { ok: true, status: 200, data: { state: 'idle' } }
    if (agent.status === 'running') {
      agent.cancel({ kind: 'user' })
      return { ok: true, status: 204, data: { state: 'cancelled' } }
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
      if (live && live.status !== 'idle') {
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
      return { ok: true, status: 200, data: { session_id: childId, source_session_id: sessionId } }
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
      const activeAbort = activeTurnAborts.get(sessionId)
      if (activeAbort) activeAbort.abort()
      deferredModelBySession.delete(sessionId)
      clearTurnEpoch(sessionId)
      const agents = getService(ctx, 'agents')
      const ss = getService(ctx, 'sessions')
      const sp = getService(ctx, 'sessionPersistence')
      const wr = getService(ctx, 'workspaceRegistry')
      const agent = agents?.get?.(sessionId)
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
      sessions.forget(sessionId)
      return { ok: true, status: 200, data: { ok: true } }
    } finally {
      if (waitTimer) clearTimeout(waitTimer)
      if (acquired) startingOrRunning.delete(sessionId)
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
    emitEvent({ type: 'session', state: sessionState, process_id: process.pid, model: activeModel?.model || '' })

    const ac = new AbortController()
    if (outerSignal?.aborted) return { ok: false, status: 409, code: 'turn_stopped', error: 'Turn was stopped' }
    activeTurnAborts.set(sessionId, ac)
    const onOuterAbort = () => {
      ac.abort()
      if (agent.status === 'running') agent.cancel({ kind: 'user' })
    }
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true })

    // Direct DSH host command execution (e.g. /compact) when registered on the agent/root commands registry.
    const skillCommand = cmd?.source === 'skill' || cmd?.source?.startsWith('skill:')
    if (cmd?.name && !skillCommand) {
      const cmdSvc = agent?.ctx?.get?.('commands') ?? getService(ctx, 'commands')
      if (cmdSvc?.find?.(agent, cmd.name) && typeof cmdSvc.execute === 'function') {
        const line = cmd.args ? `/${cmd.name} ${cmd.args}` : `/${cmd.name}`
        let cmdHeartbeat = null
        if (heartbeatIntervalMs > 0) {
          cmdHeartbeat = setInterval(() => {
            if (!ac.signal.aborted) emitEvent({ type: 'heartbeat' })
          }, heartbeatIntervalMs)
          cmdHeartbeat.unref?.()
        }
        try {
          const execRes = await cmdSvc.execute(agent, line, [], ac.signal)
          const outcome = execRes?.result ?? execRes
          if (ac.signal.aborted) {
            emitEvent({ type: 'error', code: 'turn_stopped', message: '已停止生成' })
          } else if (outcome?.kind === 'error') {
            emitEvent({ type: 'error', code: 'model_error', message: String(outcome.text || '命令执行失败') })
          } else {
            emitEvent({ type: 'done', message: String(outcome?.text || `已执行 /${cmd.name}`) })
          }
          return { ok: true, status: 200, data: { settled: true } }
        } catch (err) {
          if (ac.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
            emitEvent({ type: 'error', code: 'turn_stopped', message: '已停止生成' })
          } else {
            emitEvent({ type: 'error', code: 'model_error', message: String(err?.message || err) })
          }
          return { ok: true, status: 200, data: { settled: true } }
        } finally {
          if (cmdHeartbeat) clearInterval(cmdHeartbeat)
          activeTurnAborts.delete(sessionId)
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

    let answer = ''
    let pendingAnswer = null
    let failed = false
    let errorMessage = ''
    let turnEndReason = ''
    let settled = false
    let segmentSeq = 0
    const pendingCalls = new Map()
    const pendingApprovals = new Map()
    const streamAttempts = new Map()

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
      if (!hasIdleTimeout || settled || ac.signal.aborted || paused || pendingCalls.size > 0) return
      idleTimer = setTimeout(expire, idleTimeoutMs)
      idleTimer.unref?.()
    }

    const syncPauseState = () => {
      const nextPaused = questionWaiting > 0 || pendingApprovals.size > 0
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

    armHardTimer()
    armIdleTimer()
    if (heartbeatIntervalMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (settled || ac.signal.aborted) return
        emitEvent({ type: 'heartbeat' })
      }, heartbeatIntervalMs)
      heartbeatTimer.unref?.()
    }

    const offQuestions = questions.bind(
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

    const flushPendingApprovals = () => {
      for (const [id, info] of [...pendingApprovals.entries()]) {
        pendingApprovals.delete(id)
        emitEvent({
          type: 'host_approval',
          state: 'resolved',
          kind: info.kind,
          ...(info.summary ? { summary: info.summary } : {}),
        })
      }
      syncPauseState()
    }

    const onAssistantStream = (payload) => {
      const streamAgent = payload?.agent
      const frame = payload?.frame
      if (settled || streamAgent?.id !== sessionId || !frame) return
      touchActivity()
      if (frame.type === 'start') {
        streamAttempts.set(frame.attemptId, {
          attemptId: frame.attemptId,
          turn: frame.turn,
          step: frame.step,
          streamedText: false,
          streamedReasoningIndices: new Set(),
        })
        return
      }
      if (frame.type === 'chunk') {
        const chunk = frame.chunk
        if (!chunk || typeof chunk !== 'object') return
        let attempt = streamAttempts.get(frame.attemptId)
        if (!attempt && frame.attemptId !== undefined) {
          attempt = { attemptId: frame.attemptId, turn: 0, step: 0, streamedText: false, streamedReasoningIndices: new Set() }
          streamAttempts.set(frame.attemptId, attempt)
        }
        const blockIdx = typeof chunk.index === 'number' ? chunk.index : 0
        const blockId = `${frame.attemptId ?? 'stream'}:${blockIdx}`
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) {
          if (attempt) attempt.streamedText = true
          emitEvent({ type: 'text_delta', text: chunk.text, block_id: blockId })
        } else if (
          (chunk.type === 'reasoning-delta' || chunk.type === 'thinking-delta')
          && typeof chunk.text === 'string' && chunk.text
        ) {
          if (attempt) attempt.streamedReasoningIndices.add(blockIdx)
          emitEvent({ type: 'thinking_delta', text: chunk.text, block_id: blockId })
        } else if (chunk.type === 'block-end' && chunk.block && typeof chunk.block === 'object') {
          if ((chunk.block.type === 'reasoning' || chunk.block.type === 'thinking') && !attempt?.streamedReasoningIndices.has(blockIdx)) {
            const rText = typeof chunk.block.text === 'string'
              ? chunk.block.text
              : (typeof chunk.block.thinking === 'string' ? chunk.block.thinking : '')
            if (rText) {
              if (attempt) attempt.streamedReasoningIndices.add(blockIdx)
              emitEvent({ type: 'thinking', text: rText, block_id: blockId })
            }
          }
        }
        return
      }
      if (frame.type === 'end') {
        streamAttempts.delete(frame.attemptId)
      }
    }

    const onSessionEvent = (session, ev) => {
      if (settled || session?.id !== sessionId || !ev) return
      const kind = ev.type
      const data = ev.data || {}
      touchActivity()
      if (kind === 'agent/error' || kind === 'session/error' || kind === 'turn/error') {
        failed = true
        errorMessage = String(data?.message || data?.error?.message || 'model_error')
      } else if (kind === 'turn/end') {
        turnEndReason = String(data?.reason?.kind || '')
        if (turnEndReason === 'error' && !errorMessage) {
          errorMessage = String(data?.reason?.error?.message || data?.reason?.message || 'model_error')
        }
      } else if (kind === 'assistant/message') {
        const message = data.message || {}
        const content = message.content
        const text = extractTextContent(content)
        const reasoningBlocks = extractReasoningBlocks(content)
        const hasToolCalls = Array.isArray(content) && content.some((part) => part?.type === 'tool-call')
        const activeAttempt = latestStreamAttempt(streamAttempts)
        const stepKey = activeAttempt ? String(activeAttempt.attemptId) : `msg:${data.turn ?? 0}:${data.step ?? 0}`

        for (const rb of reasoningBlocks) {
          if (activeAttempt?.streamedReasoningIndices.has(rb.index)) continue
          activeAttempt?.streamedReasoningIndices.add(rb.index)
          emitEvent({ type: 'thinking', text: rb.text, block_id: `${stepKey}:${rb.index}` })
        }
        if (hasToolCalls) {
          if (pendingAnswer) {
            emitEvent({ type: 'assistant_segment', text: pendingAnswer.text, block_id: pendingAnswer.blockId })
            pendingAnswer = null
            answer = ''
          }
          if (text) {
            const textIdx = Array.isArray(content) ? content.findIndex((p) => p?.type === 'text') : 0
            const blockId = `${stepKey}:${textIdx >= 0 ? textIdx : segmentSeq++}`
            emitEvent({ type: 'assistant_segment', text, block_id: blockId })
          }
        } else {
          if (pendingAnswer) {
            emitEvent({ type: 'assistant_segment', text: pendingAnswer.text, block_id: pendingAnswer.blockId })
            pendingAnswer = null
          }
          answer = text
          if (text) {
            const textIdx = Array.isArray(content) ? content.findIndex((p) => p?.type === 'text') : 0
            const blockId = `${stepKey}:${textIdx >= 0 ? textIdx : segmentSeq++}`
            pendingAnswer = { text, blockId }
          }
        }
        const usage = extractCacheUsage(message.usage || data.usage)
        if (usage) emitEvent({ type: 'usage', hit: usage.hit, miss: usage.miss })
      } else if (kind === 'tool/call') {
        if (pendingAnswer) {
          emitEvent({ type: 'assistant_segment', text: pendingAnswer.text, block_id: pendingAnswer.blockId })
          pendingAnswer = null
          answer = ''
        }
        const callId = data.callId
        const toolName = data.name
        if (typeof toolName === 'string' && typeof callId === 'string') {
          let args = data.args ?? data.arguments
          if (typeof args === 'string') {
            try { args = JSON.parse(args) } catch { args = null }
          }
          pendingCalls.set(callId, { name: toolName, args })
          // Suspend idle timeout while an open tool call is executing.
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
          emitEvent({ type: 'tool_call', name: toolName, call_id: callId, args })
        }
      } else if (kind === 'tool/result') {
        const msg = data.message || {}
        const callId = msg.toolCallId
        const tracked = pendingCalls.get(callId)
        if (tracked) {
          pendingCalls.delete(callId)
          armIdleTimer()
          const rawOut = extractTextContent(msg.content)
          const ok = !msg.isError && !data.error
          const errText = !ok
            ? String(data.error?.reason || data.error?.message || data.error?.code || rawOut || '').trim().slice(0, 400)
            : ''
          const summary = ok ? summarizeToolOutput(rawOut) : ''
          emitEvent({
            type: 'tool_result',
            name: tracked.name,
            args: tracked.args,
            call_id: callId,
            ok,
            ...(summary ? { summary } : {}),
            ...(errText ? { error: errText } : {}),
          })
        }
      } else if (kind === 'todo/write') {
        if (Array.isArray(data.todos)) {
          const items = data.todos
            .filter((item) => item && typeof item === 'object' && typeof item.content === 'string')
            .map((item) => ({
              ...(typeof item.id === 'string' && item.id ? { id: item.id } : {}),
              content: item.content,
              status: typeof item.status === 'string' ? item.status : 'pending',
            }))
          emitEvent({ type: 'plan', items })
        }
      } else if (kind === 'approval/asked') {
        const approvalId = typeof data.id === 'string' && data.id ? data.id : randomUUID()
        const summary = String(data.reason || data.toolName || '').trim()
        pendingApprovals.set(approvalId, { kind: 'tool_approval', summary })
        syncPauseState()
        emitEvent({
          type: 'host_approval',
          state: 'waiting',
          kind: 'tool_approval',
          ...(summary ? { summary } : {}),
        })
      } else if (kind === 'approval/decided') {
        const approvalId = typeof data.id === 'string' ? data.id : ''
        const tracked = approvalId ? pendingApprovals.get(approvalId) : null
        if (approvalId) pendingApprovals.delete(approvalId)
        syncPauseState()
        emitEvent({
          type: 'host_approval',
          state: 'resolved',
          kind: tracked?.kind || 'tool_approval',
          ...(tracked?.summary ? { summary: tracked.summary } : {}),
        })
      }
    }

    const onAgentError = (payload) => {
      if (settled || payload?.agent?.id !== sessionId) return
      failed = true
      const err = payload?.error
      errorMessage = String(err?.message || err || 'model_error')
    }

    let offAssistantStream, offEvent, offAgentError, offQuestionGuard
    try {
      offAssistantStream = ctx.on('agent/assistant-stream', onAssistantStream)
      offEvent = ctx.on('session/event', onSessionEvent)
      offAgentError = ctx.on('agent/error', onAgentError)
      if (!interactive) offQuestionGuard = agent.ctx.get?.('tools')?.guard?.(exec =>
        exec.agent === agent && exec.name === 'ask_user_question'
          ? '请直接在本轮最终回复中写出要问用户的问题，等待工作台用户发下一条消息。'
          : undefined)
      const att = getService(ctx, 'attachments')
      const imageParts = Array.isArray(body.images) && body.images.length > 0
        ? (typeof att?.admitPromptContent === 'function'
          ? encodedPromptImages(body.images)
          : await chatImages(att, body.images))
        : []
      const promptRes = await sc.prompt({
        sessionId,
        requestId: turnId,
        mode: 'queue',
        content: [{ type: 'text', text: promptText }, ...imageParts],
      }, ac.signal)
      if (promptRes?.error) {
        failed = true
        errorMessage = String(promptRes.error.message || promptRes.error.code || 'prompt failed')
      } else {
        let graceTimer, onAbort
        try {
          await Promise.race([agent.whenIdle(), new Promise(resolve => {
            onAbort = () => {
              graceTimer = setTimeout(resolve, abortGraceMs)
              graceTimer.unref?.()
            }
            if (ac.signal.aborted) onAbort()
            else ac.signal.addEventListener('abort', onAbort, { once: true })
          })])
        } finally {
          if (onAbort) ac.signal.removeEventListener('abort', onAbort)
          clearTimeout(graceTimer)
        }
      }
      clearTurnTimers()
      // Flush any open question_resolved / host_approval before emitting terminal done/error
      // so the graceTimer exit path never drops question_resolved.
      offQuestions?.()
      flushPendingApprovals()
      settled = true
      if (timedOut) {
        emitEvent({ type: 'error', code: 'turn_timeout', message: '本轮对话超时，已自动停止' })
      } else if (ac.signal.aborted || turnEndReason === 'aborted' || turnEndReason === 'cancelled') {
        emitEvent({ type: 'error', code: 'turn_stopped', message: '已停止生成' })
      } else if (turnEndReason === 'blocked' || (failed && isArchived())) {
        const code = understandsReasons ? (isArchived() ? 'session_archived' : 'session_blocked') : 'turn_blocked'
        emitEvent({ type: 'error', code, message: 'DSH 阻止了这轮对话' })
      } else if (failed || turnEndReason === 'error') {
        emitEvent({ type: 'error', code: 'model_error', message: errorMessage || '助手未完成' })
      } else {
        emitEvent({ type: 'done', message: answer })
      }
    } catch (err) {
      clearTurnTimers()
      offQuestions?.()
      flushPendingApprovals()
      settled = true
      const code = timedOut
        ? 'turn_timeout'
        : ((ac.signal.aborted || turnEndReason === 'aborted' || turnEndReason === 'cancelled')
          ? 'turn_stopped'
          : (isArchived() ? (understandsReasons ? 'session_archived' : 'turn_blocked') : 'model_error'))
      emitEvent({ type: 'error', code, message: String(err?.message || err) })
    } finally {
      clearTurnTimers()
      settled = true
      ac.abort()
      offQuestions?.()
      pendingApprovals.clear()
      streamAttempts.clear()
      activeTurnAborts.delete(sessionId)
      outerSignal?.removeEventListener('abort', onOuterAbort)
      offQuestionGuard?.()
      offAgentError?.()
      offEvent?.()
      offAssistantStream?.()
    }
    return { ok: true, status: 200, data: { settled: true } }
  }

  async function dispose() {
    offAgentDisposed?.()
    for (const ac of activeTurnAborts.values()) ac.abort()
    activeTurnAborts.clear()
    deferredModelBySession.clear()
    questions.dispose()
    await sessions.dispose()
  }

  return {
    sessions,
    buildStatus,
    selectModel,
    stopTurn,
    forkSession,
    forgetSession,
    completeLlm,
    runTurn,
    answerQuestion: body => questions.answer(body),
    dispose,
  }
}
