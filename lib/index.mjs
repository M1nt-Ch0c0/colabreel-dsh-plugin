// Root Cordis plugin entry for `colabreel`.
// Connects host DSH (Desktop Electron & dsh-web) to ColabReel over an authenticated reverse WebSocket.
import { ColabReelBridgeClient } from './bridge-client.mjs'
import { normalizeBackendUrl, resolveBridgeConfig, writeStoredConfig } from './config.mjs'
import { createHandlers } from './handlers.mjs'
import { getBridgeBus, getService, getSessionTurnEpochs } from './shared.mjs'

export const name = 'colabreel-bridge'

const MAX_HTTP_BODY = 64 * 1024

function sendJson(res, status, data) {
  const payload = Buffer.from(JSON.stringify(data), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.length),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

function isJsonContentType(req) {
  const raw = req.headers?.['content-type']
  if (typeof raw !== 'string') return false
  return /^application\/json(?:\s*;.*)?$/i.test(raw.trim())
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (part) => {
      total += part.length
      if (total > MAX_HTTP_BODY) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(part)
    })
    req.on('error', reject)
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        const value = JSON.parse(raw)
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          return reject(Object.assign(new Error('JSON object required'), { status: 400 }))
        }
        resolve(value)
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }))
      }
    })
  })
}

function isLoopbackAddress(addr) {
  const value = typeof addr === 'string' ? addr.trim() : ''
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1'
}

function isLoopbackHostname(hostname) {
  const value = typeof hostname === 'string' ? hostname.trim().toLowerCase() : ''
  return value === 'localhost' || value === '127.0.0.1' || value === '::1' || value === '[::1]'
}

function isLoopbackOrWildcardHostname(hostname) {
  const value = typeof hostname === 'string' ? hostname.trim().toLowerCase() : ''
  return isLoopbackHostname(value) || value === '0.0.0.0' || value === '::' || value === '[::]'
}

function effectivePort(url) {
  if (url.port) return url.port
  return url.protocol === 'https:' ? '443' : '80'
}

function isAppOrigin(origin) {
  if (typeof origin !== 'string') return false
  const trimmed = origin.trim()
  if (!trimmed || trimmed.toLowerCase() === 'null') return false
  try {
    return new URL(trimmed).protocol === 'app:'
  } catch {
    return false
  }
}

function isAllowedLoopbackHostHeader(host, serverUrl) {
  if (typeof host !== 'string' || !host.trim()) return true
  const trimmed = host.trim()
  if (/[/?#@\s]/.test(trimmed)) return false
  let parsed
  try {
    parsed = new URL(`${serverUrl?.protocol || 'http:'}//${trimmed}`)
  } catch {
    return false
  }
  if (!isLoopbackHostname(parsed.hostname)) return false
  if (serverUrl && effectivePort(parsed) !== effectivePort(serverUrl)) return false
  return true
}

function expectedServerUrl(ctx) {
  const ws = getService(ctx, 'webServer')
  if (!ws) return null
  let raw = null
  if (typeof ws.getOrigin === 'function') {
    try { raw = ws.getOrigin() } catch { /* ignore */ }
  }
  if (!raw && ws.port) {
    raw = `${ws.protocol || 'http:'}//127.0.0.1:${ws.port}`
  }
  if (!raw) return null
  try { return new URL(raw) } catch { return null }
}

function isAllowedOrigin(origin, { serverUrl, host, loopback, admittedByConnection }) {
  if (typeof origin !== 'string') return false
  const trimmed = origin.trim()
  if (!trimmed || trimmed.toLowerCase() === 'null') return false
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol === 'app:') {
    return loopback || admittedByConnection
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  // Authenticated reverse-proxy requests (e.g. `dsh web --public-url https://...`) match their Host header.
  if (admittedByConnection && host && parsed.host.toLowerCase() === host.toLowerCase()) {
    return true
  }
  if (serverUrl) {
    if (parsed.protocol !== serverUrl.protocol || effectivePort(parsed) !== effectivePort(serverUrl)) return false
    if (parsed.host.toLowerCase() === serverUrl.host.toLowerCase()) return true
    if (isLoopbackHostname(parsed.hostname) && isLoopbackOrWildcardHostname(serverUrl.hostname)) return true
    return false
  }
  // Without an authoritative webServer origin, never trust arbitrary non-loopback hosts on fallback.
  if (!admittedByConnection && !isLoopbackHostname(parsed.hostname)) return false
  if (host) return parsed.host.toLowerCase() === host.toLowerCase()
  return isLoopbackHostname(parsed.hostname)
}

function allowOwnerOrLoopback(ctx, req, res, peer) {
  if (peer !== undefined) {
    if (peer?.principal?.kind !== 'owner') {
      sendJson(res, 403, { ok: false, error: 'Host owner access required.' })
      return false
    }
    return true
  }
  const conn = getService(ctx, 'connection')
  let admittedByConnection = false
  if (conn && typeof conn.admit === 'function') {
    try {
      const admission = conn.admit(req)
      if (!admission || typeof admission !== 'object' || 'rejection' in admission || admission.peer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { ok: false, error: 'Host owner access required.' })
        return false
      }
      admittedByConnection = true
    } catch {
      sendJson(res, 503, { ok: false, error: 'Host owner authentication unavailable.' })
      return false
    }
  }
  const loopback = isLoopbackAddress(req.socket?.remoteAddress)
  if (!admittedByConnection && !loopback) {
    sendJson(res, 403, { ok: false, error: 'Host owner access required.' })
    return false
  }
  const origin = req.headers?.origin
  const appOriginAllowed = (loopback || admittedByConnection) && isAppOrigin(origin)
  const fetchSite = typeof req.headers?.['sec-fetch-site'] === 'string'
    ? req.headers['sec-fetch-site'].trim().toLowerCase()
    : ''
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none' && !appOriginAllowed) {
    sendJson(res, 403, { ok: false, error: 'Cross-origin request rejected.' })
    return false
  }
  const method = String(req.method || 'GET').toUpperCase()
  const isMutating = method !== 'GET' && method !== 'HEAD'
  const host = typeof req.headers?.host === 'string' ? req.headers.host.trim() : ''
  const serverUrl = expectedServerUrl(ctx)
  if (!admittedByConnection && host && !isAllowedLoopbackHostHeader(host, serverUrl)) {
    sendJson(res, 403, { ok: false, error: 'Invalid Host header.' })
    return false
  }
  if (origin !== undefined) {
    if (!isAllowedOrigin(origin, { serverUrl, host, loopback, admittedByConnection })) {
      sendJson(res, 403, { ok: false, error: 'Cross-origin request rejected.' })
      return false
    }
  } else if (!admittedByConnection && isMutating) {
    sendJson(res, 403, { ok: false, error: 'Origin header required.' })
    return false
  }
  return true
}

export async function apply(ctx, config = {}) {
  const handlers = createHandlers(ctx, config)
  const bus = getBridgeBus()
  const turnEpochs = getSessionTurnEpochs()
  const dshHome = getService(ctx, 'profileContext')?.home || process.env.DSH_HOME
  const client = new ColabReelBridgeClient(handlers, {
    pluginConfig: config,
    dshHome,
    WebSocketImpl: config.WebSocketImpl ?? globalThis.WebSocket,
  })

  const offTurnEpoch = ctx.on('session/event', (session, ev) => {
    const sid = session?.id ?? session?.header?.id
    if (ev?.type === 'turn/end' && sid && handlers.sessions.isOwnedSession(session)) {
      turnEpochs.set(sid, (turnEpochs.get(sid) || 0) + 1)
    }
  })

  // Optional HTTP routes on DSH webServer (available on Desktop & Web profiles; absent cleanly on pure TUI).
  let unregisterRoutes = null
  const registerWebRoutes = (webServer) => {
    if (!webServer || typeof webServer.register !== 'function' || unregisterRoutes) return
    const regs = [
      webServer.register({
        kind: 'exact',
        path: '/colabreel/api/status',
        handler: async (req, res, peer) => {
          if (!allowOwnerOrLoopback(ctx, req, res, peer)) return
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' })
          const hostStatus = await handlers.buildStatus().catch(() => null)
          sendJson(res, 200, {
            ok: true,
            bridge: client.snapshot(),
            host: hostStatus ? {
              profile: hostStatus.host_profile,
              version: hostStatus.host_version,
              pluginVersion: hostStatus.plugin_version,
              defaultModel: hostStatus.default_model,
              routable: hostStatus.routable,
            } : null,
          })
        },
      }),
      webServer.register({
        kind: 'exact',
        path: '/colabreel/api/config',
        handler: async (req, res, peer) => {
          if (!allowOwnerOrLoopback(ctx, req, res, peer)) return
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
          if (!isJsonContentType(req)) return sendJson(res, 415, { ok: false, error: 'Content-Type: application/json required.' })
          try {
            const body = await readJsonBody(req)
            const current = resolveBridgeConfig(config, dshHome)
            const nextUrl = normalizeBackendUrl(body.backendUrl ?? '')
            const providedToken = typeof body.bridgeToken === 'string' ? body.bridgeToken.trim() : ''
            if (!providedToken && nextUrl && nextUrl !== current.backendUrl) {
              return sendJson(res, 400, { ok: false, error: '修改后端地址时必须提供新的配对码' })
            }
            const nextToken = providedToken || (nextUrl && nextUrl === current.backendUrl ? current.bridgeToken : '')
            const saved = writeStoredConfig({
              backendUrl: nextUrl,
              bridgeToken: nextToken,
            }, dshHome)
            const snap = client.reloadConfig({ ...saved, persisted: true })
            sendJson(res, 200, { ok: true, bridge: snap })
          } catch (err) {
            sendJson(res, Number.isInteger(err?.status) ? err.status : 400, {
              ok: false,
              error: String(err?.message || err),
            })
          }
        },
      }),
      webServer.register({
        kind: 'exact',
        path: '/colabreel/api/test',
        handler: async (req, res, peer) => {
          if (!allowOwnerOrLoopback(ctx, req, res, peer)) return
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
          if (!isJsonContentType(req)) return sendJson(res, 415, { ok: false, error: 'Content-Type: application/json required.' })
          try {
            const body = await readJsonBody(req)
            const result = await client.testConnection({
              backendUrl: body.backendUrl,
              bridgeToken: body.bridgeToken,
            })
            sendJson(res, result.ok ? 200 : 400, result)
          } catch (err) {
            sendJson(res, Number.isInteger(err?.status) ? err.status : 400, {
              ok: false,
              error: String(err?.message || err),
            })
          }
        },
      }),
    ]
    unregisterRoutes = () => {
      for (const disposer of regs) {
        try { disposer?.() } catch { /* ignore */ }
      }
      unregisterRoutes = null
    }
  }

  ctx.inject(['webServer'], (subCtx) => {
    registerWebRoutes(subCtx.webServer)
    subCtx.effect(() => () => unregisterRoutes?.())
  })
  const existingWs = getService(ctx, 'webServer')
  if (existingWs) registerWebRoutes(existingWs)

  let statusUpdateTimer = null
  const clearStatusTimer = () => {
    if (statusUpdateTimer) {
      clearTimeout(statusUpdateTimer)
      statusUpdateTimer = null
    }
  }
  const scheduleStatusUpdate = () => {
    if (statusUpdateTimer) return
    statusUpdateTimer = setTimeout(() => {
      statusUpdateTimer = null
      void client.sendStatusUpdate()
    }, 50)
    statusUpdateTimer.unref?.()
  }

  ctx.inject(['sessionController', 'llm'], (subCtx) => {
    void client.sendStatusUpdate()
    const offs = [
      subCtx.on('agentDefaultModel/changed', scheduleStatusUpdate),
      subCtx.on('llm/adapters-updated', scheduleStatusUpdate),
      subCtx.on('llm/models-updated', scheduleStatusUpdate),
      subCtx.on('settings/document-updated', (ns) => {
        if (!ns || /(?:model|llm|provider|deepseek)/i.test(String(ns))) scheduleStatusUpdate()
      }),
    ]
    subCtx.effect(() => () => {
      clearStatusTimer()
      for (const off of offs) off?.()
    })
  })
  ctx.inject(['modelController'], () => {
    scheduleStatusUpdate()
  })

  ctx.effect(() => async () => {
    clearStatusTimer()
    offTurnEpoch()
    unregisterRoutes?.()
    client.dispose()
    await handlers.dispose()
  })
  await Promise.all((getService(ctx, 'agents')?.list() ?? []).map(agent => handlers.sessions.restore(agent)))
  // A market hot mount can still own the socket while the profile loads this plugin again.
  const syncRemoteBundle = () => {
    if (bus.setRemoteBundle({
      tools: client.remoteTools,
      systemPrompt: client.remoteSystemPrompt,
      skills: client.remoteSkills,
    })) {
      void handlers.sessions.refreshTools()
    }
  }
  const syncActiveClient = () => {
    if (client.connected) {
      bus.activeClient = client
      syncRemoteBundle()
    } else if (bus.activeClient === client) {
      bus.activeClient = null
    }
  }
  client.onConfigSync = () => {
    syncRemoteBundle()
  }
  client.onStateChange = syncActiveClient
  syncActiveClient() // The config route can pair the client during session restoration.
  client.start()
}

export { ColabReelBridgeClient, createHandlers }
