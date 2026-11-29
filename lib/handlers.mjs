// Core DSH host RPC handlers exposed over the reverse WebSocket bridge.
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectCommands, collectSkills } from './commands.mjs'
import { getSessionTurnEpochs } from './shared.mjs'

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')

function readPackageVersion(pkgDir) {
  try {
    return String(JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version || '1.0.0')
  } catch {
    return '1.0.0'
  }
}

export const PLUGIN_VERSION = readPackageVersion(PACKAGE_DIR)

function detectImageMediaType(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return null
}

function extractTextContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part) => part?.type === 'text').map((part) => String(part.text || '')).join('')
}

function extractCacheUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const hit = usage.cacheReadTokens ?? usage.cacheRead ?? usage.promptCacheHitTokens ?? usage.prompt_cache_hit_tokens
    ?? usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens
  if (typeof hit !== 'number') return null
  const explicitMiss = usage.promptCacheMissTokens ?? usage.prompt_cache_miss_tokens ?? usage.uncachedInputTokens
  if (typeof explicitMiss === 'number') return { hit, miss: explicitMiss }
  if (typeof usage.cacheReadTokens === 'number' && typeof usage.inputTokens === 'number') {
    return { hit, miss: usage.inputTokens }
  }
  if (typeof usage.cacheRead === 'number' && typeof usage.input === 'number') {
    return { hit, miss: usage.input }
  }
  const prompt = usage.promptTokens ?? usage.prompt_tokens
  if (typeof prompt === 'number') return { hit, miss: Math.max(0, prompt - hit) }
  return { hit, miss: typeof usage.cacheWrite === 'number' ? usage.cacheWrite : 0 }
}

export function detectHostInfo(ctx) {
  const pc = ctx.root.get('profileContext')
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
    const ws = ctx.root.get('webServer')
    const conn = ctx.root.get('connection')
    if (ws?.port) {
      const rawUrl = `${ws.protocol || 'http:'}//127.0.0.1:${ws.port}`
      webUrl = typeof conn?.authenticatedUrl === 'function' ? conn.authenticatedUrl(rawUrl) : rawUrl
    }
  }
  return { hostProfile, hostVersion, pluginVersion: PLUGIN_VERSION, webUrl }
}

export function createHandlers(ctx, config = {}) {
  const skillsDir = config.skillsDir || join(PACKAGE_DIR, 'skills')
  const activeTurnAborts = new Set()
  const deferredModelBySession = new Map()
  const sessionTurnEpochs = getSessionTurnEpochs()
  let activeLlmCount = 0

  async function buildStatus() {
    const sc = ctx.root.get('sessionController')
    const dm = ctx.root.get('agentDefaultModel')
    const ap = ctx.root.get('agentPresets')
    const pm = ctx.root.get('pluginManager')
    const llm = ctx.root.get('llm')
    const agents = ctx.root.get('agents')

    const catalog = sc
      ? await sc.modelCatalog().catch(() => ({ default: null, routableProviders: [], groups: [], failures: [] }))
      : { default: null, routableProviders: [], groups: [], failures: [] }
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
      ready: !!(sc && llm && dm),
      pid: process.pid,
      host_profile: hostProfile,
      host_version: hostVersion,
      plugin_version: pluginVersion,
      web_url: webUrl,
      preset: 'colabreel',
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
    const llm = ctx.root.get('llm')
    const dm = ctx.root.get('agentDefaultModel')
    const agents = ctx.root.get('agents')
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
    const agents = ctx.root.get('agents')
    const agent = sessionId && agents ? agents.get(sessionId) : null
    if (!agent) return { ok: true, status: 409, data: { state: 'unconfirmed' } }
    if (agent.status === 'idle') return { ok: true, status: 200, data: { state: 'idle' } }
    if (agent.status === 'running') {
      agent.cancel({ kind: 'user' })
      return { ok: true, status: 204, data: { state: 'cancelled' } }
    }
    return { ok: true, status: 409, data: { state: 'unconfirmed' } }
  }

  async function forgetSession(body = {}) {
    const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : ''
    if (!sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
      return { ok: true, status: 200, data: { ok: true } }
    }
    deferredModelBySession.delete(sessionId)
    sessionTurnEpochs.delete(sessionId)
    const agents = ctx.root.get('agents')
    const ss = ctx.root.get('sessions')
    const sp = ctx.root.get('sessionPersistence')
    const sq = ctx.root.get('sessionQuery')
    const wr = ctx.root.get('workspaceRegistry')
    const agent = agents?.get?.(sessionId)
    if (agent?.status === 'running') {
      agent.cancel({ kind: 'user' })
      await Promise.race([agent.whenIdle().catch(() => {}), new Promise((r) => setTimeout(r, 1500))])
    }
    const aEntry = agents?.store?.get?.(sessionId)
    const sEntry = ss?.store?.get?.(sessionId)
    if (aEntry) agents.detachEntered?.(aEntry)
    if (sEntry) ss.detachEntered?.(sEntry)
    const handles = new Set()
    const wh = sp?.tracker?.writers?.get?.(sessionId)
    const ph = sp?.tracker?.pending?.get?.(sessionId)
    if (wh) handles.add(wh)
    if (ph) handles.add(ph)
    for (const h of handles) {
      await sp?.releaseHandle?.(h)?.catch?.(() => {})
    }
    await sp?.tracker?.release?.(sessionId)?.catch?.(() => {})
    sp?.coldLogMemo?.delete?.(sessionId)
    const dshHome = process.env.DSH_HOME
    if (dshHome) {
      const sessionsRoot = join(dshHome, 'sessions')
      if (existsSync(sessionsRoot)) {
        for (const proj of readdirSync(sessionsRoot)) {
          rmSync(join(sessionsRoot, proj, sessionId), { recursive: true, force: true })
        }
      }
      rmSync(join(dshHome, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`), { force: true })
    }
    await sq?._deleteSession?.(sessionId)?.catch?.(() => {})
    wr?.stopSessionActivity?.(sessionId)
    return { ok: true, status: 200, data: { ok: true } }
  }

  async function completeLlm(body = {}, outerSignal = null) {
    activeLlmCount += 1
    try {
      const llm = ctx.root.get('llm')
      const dm = ctx.root.get('agentDefaultModel')
      const att = ctx.root.get('attachments')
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
        for (const img of images) {
          const b64 = typeof img?.data_b64 === 'string' ? img.data_b64 : ''
          if (!b64) continue
          const buf = Buffer.from(b64, 'base64')
          const mediaType = detectImageMediaType(buf)
          if (!mediaType) continue
          const saved = await att.saveImage({ data: buf, mediaType })
          if (img.label) target.content.push({ type: 'text', text: `${img.label}:` })
          target.content.push({ type: 'image', attachment: saved })
        }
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
        ...(systemPrompt ? { systemPrompt } : {}),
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
    const sc = ctx.root.get('sessionController')
    const llm = ctx.root.get('llm')
    if (!sc || !llm) {
      return { ok: false, status: 503, code: 'internal_error', error: 'dsh sessionController unavailable' }
    }
    const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : ''
    const turnId = typeof body.turn_id === 'string' && body.turn_id.trim() ? body.turn_id.trim() : `turn_${Date.now()}`
    const rawMessage = typeof body.message === 'string' ? body.message : ''
    const cmd = body.command && typeof body.command === 'object' ? body.command : null
    if (!sessionId || (!rawMessage.trim() && !cmd?.name)) {
      return { ok: false, status: 400, code: 'invalid_argument', error: 'session_id and message required' }
    }

    let resolved = await sc.resolveAgent(sessionId)
    let sessionState = 'reused'
    if (resolved?.error) {
      if (resolved.error.code !== 'session/not-found') {
        return {
          ok: false,
          status: 500,
          code: 'internal_error',
          error: String(resolved.error.message || resolved.error.code || 'resolveAgent failed'),
        }
      }
      sessionState = 'new'
      const created = await sc.create({
        sessionId,
        agentPreset: typeof body.preset === 'string' && body.preset ? body.preset : 'colabreel',
      })
      if (created?.error) {
        return {
          ok: false,
          status: 500,
          code: 'internal_error',
          error: String(created.error.message || created.error.code || 'create session failed'),
        }
      }
      resolved = await sc.resolveAgent(sessionId)
      if (resolved?.error) {
        return {
          ok: false,
          status: 500,
          code: 'internal_error',
          error: String(resolved.error.message || resolved.error.code || 'resolveAgent after create failed'),
        }
      }
    }

    const agent = resolved?.agent ?? ctx.root.get('agents')?.get(sessionId)
    if (!agent) {
      return { ok: false, status: 500, code: 'internal_error', error: 'Agent instance unavailable' }
    }
    if (agent.status !== 'idle') {
      return { ok: false, status: 409, code: 'busy', error: 'Session is busy' }
    }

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
      const dmSelection = ctx.root.get('agentDefaultModel')?.currentSelection?.()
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
    activeTurnAborts.add(ac)
    const onOuterAbort = () => {
      ac.abort()
      if (agent.status === 'running') agent.cancel({ kind: 'user' })
    }
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true })

    // Direct DSH host command execution (e.g. /compact) when registered on the agent/root commands registry.
    if (cmd?.name && cmd.source !== 'skill') {
      const cmdSvc = agent?.ctx?.get?.('commands') ?? ctx.root.get('commands')
      if (cmdSvc?.find?.(agent, cmd.name) && typeof cmdSvc.execute === 'function') {
        const line = cmd.args ? `/${cmd.name} ${cmd.args}` : `/${cmd.name}`
        try {
          const execRes = await cmdSvc.execute(agent, line, [], ac.signal)
          if (execRes?.kind === 'error') {
            emitEvent({ type: 'error', code: 'model_error', message: String(execRes.text || '命令执行失败') })
          } else {
            emitEvent({ type: 'done', message: String(execRes?.text || `已执行 /${cmd.name}`) })
          }
          return { ok: true, status: 200, data: { settled: true } }
        } catch (err) {
          emitEvent({ type: 'error', code: 'model_error', message: String(err?.message || err) })
          return { ok: true, status: 200, data: { settled: true } }
        } finally {
          activeTurnAborts.delete(ac)
          outerSignal?.removeEventListener('abort', onOuterAbort)
        }
      }
    }

    let promptText = rawMessage.trim()
      ? rawMessage
      : (cmd?.name ? (cmd.args ? `/${cmd.name} ${cmd.args}` : `/${cmd.name}`) : '')
    if (cmd?.source === 'skill' && cmd?.name) {
      promptText = cmd.args ? `请使用技能 ${cmd.name} 处理以下请求：\n${cmd.args}` : `请按技能 ${cmd.name} 执行。`
    }
    if (sessionState === 'new' && Array.isArray(body.history) && body.history.length > 0) {
      promptText = '本编辑器先前的对话记录：\n' + JSON.stringify(body.history) + '\n用户当前请求：\n' + promptText
    }
    if (typeof body.context_note === 'string' && body.context_note.trim()) {
      promptText = `[当前界面上下文] ${body.context_note.trim()}\n\n${promptText}`
    }

    let answer = ''
    let failed = false
    let errorMessage = ''
    let turnEndReason = ''
    let settled = false
    const pendingCalls = new Map()
    const timeoutSeconds = typeof body.timeout_seconds === 'number' && Number.isFinite(body.timeout_seconds) && body.timeout_seconds > 0
      ? body.timeout_seconds
      : 180
    let timedOut = false
    const deadlineTimer = setTimeout(() => {
      if (settled) return
      timedOut = true
      ac.abort()
      if (agent.status === 'running') agent.cancel({ kind: 'timeout' })
    }, Math.max(100, Math.round(timeoutSeconds * 1000)))
    deadlineTimer.unref?.()

    const onSessionEvent = (session, ev) => {
      if (settled || session?.id !== sessionId || !ev) return
      const kind = ev.type
      const data = ev.data || {}
      if (kind === 'agent/error' || kind === 'session/error' || kind === 'turn/error') {
        failed = true
        errorMessage = String(data?.message || data?.error?.message || 'model_error')
      } else if (kind === 'turn/end') {
        turnEndReason = String(data?.reason?.kind || '')
        if (turnEndReason === 'error' && !errorMessage) {
          errorMessage = String(data?.reason?.message || data?.reason?.error?.message || 'model_error')
        }
      } else if (kind === 'assistant/message') {
        const message = data.message || {}
        answer = extractTextContent(message.content)
        const usage = extractCacheUsage(message.usage || data.usage)
        if (usage) emitEvent({ type: 'usage', hit: usage.hit, miss: usage.miss })
      } else if (kind === 'tool/call') {
        const callId = data.callId
        const toolName = data.name
        if (typeof toolName === 'string' && typeof callId === 'string') {
          let args = data.args ?? data.arguments
          if (typeof args === 'string') {
            try { args = JSON.parse(args) } catch { args = null }
          }
          pendingCalls.set(callId, { name: toolName, args })
          emitEvent({ type: 'tool_call', name: toolName, call_id: callId, args })
        }
      } else if (kind === 'tool/result') {
        const msg = data.message || {}
        const callId = msg.toolCallId
        const tracked = pendingCalls.get(callId)
        if (tracked) {
          pendingCalls.delete(callId)
          emitEvent({
            type: 'tool_result',
            name: tracked.name,
            args: tracked.args,
            call_id: callId,
            ok: !msg.isError,
          })
        }
      }
    }

    let offEvent
    try {
      offEvent = ctx.on('session/event', onSessionEvent)
      const promptRes = await sc.prompt({
        sessionId,
        requestId: turnId,
        mode: 'queue',
        content: [{ type: 'text', text: promptText }],
      }, ac.signal)
      if (promptRes?.error) {
        failed = true
        errorMessage = String(promptRes.error.message || promptRes.error.code || 'prompt failed')
      } else {
        let graceTimer = null
        await Promise.race([
          agent.whenIdle(),
          new Promise((resolve) => {
            const arm = () => {
              if (timedOut && !graceTimer) {
                graceTimer = setTimeout(resolve, 2500)
                graceTimer.unref?.()
              }
            }
            if (timedOut) arm()
            else ac.signal.addEventListener('abort', arm, { once: true })
          }),
        ])
        if (graceTimer) clearTimeout(graceTimer)
      }
      settled = true
      if (timedOut) {
        emitEvent({ type: 'error', code: 'turn_timeout', message: '本轮对话超时，已自动停止' })
      } else if (ac.signal.aborted || turnEndReason === 'cancelled') {
        emitEvent({ type: 'error', code: 'turn_stopped', message: '已停止生成' })
      } else if (failed || turnEndReason === 'error') {
        emitEvent({ type: 'error', code: 'model_error', message: errorMessage || '助手未完成' })
      } else {
        emitEvent({ type: 'done', message: answer })
      }
    } catch (err) {
      settled = true
      const code = timedOut
        ? 'turn_timeout'
        : ((ac.signal.aborted || turnEndReason === 'cancelled') ? 'turn_stopped' : 'model_error')
      emitEvent({ type: 'error', code, message: String(err?.message || err) })
    } finally {
      clearTimeout(deadlineTimer)
      settled = true
      activeTurnAborts.delete(ac)
      outerSignal?.removeEventListener('abort', onOuterAbort)
      offEvent?.()
    }
    return { ok: true, status: 200, data: { settled: true } }
  }

  function dispose() {
    for (const ac of activeTurnAborts) ac.abort()
    activeTurnAborts.clear()
  }

  return {
    buildStatus,
    selectModel,
    stopTurn,
    forgetSession,
    completeLlm,
    runTurn,
    dispose,
  }
}
