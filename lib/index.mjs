// Root Cordis plugin entry for `colabreel`.
// Connects host DSH (Desktop Electron & dsh-web) to ColabReel over an authenticated reverse WebSocket.
import { ColabReelBridgeClient } from './bridge-client.mjs'
import { resolveBridgeConfig, writeStoredConfig } from './config.mjs'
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

function allowOwnerOrLoopback(ctx, req, res, peer) {
  if (peer !== undefined) {
    if (peer?.principal?.kind !== 'owner') {
      sendJson(res, 403, { ok: false, error: 'Host owner access required.' })
      return false
    }
    return true
  }
  const conn = getService(ctx, 'connection')
  if (conn && typeof conn.admit === 'function') {
    try {
      const admission = conn.admit(req)
      if (!admission || typeof admission !== 'object' || 'rejection' in admission || admission.peer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { ok: false, error: 'Host owner access required.' })
        return false
      }
    } catch {
      sendJson(res, 503, { ok: false, error: 'Host owner authentication unavailable.' })
      return false
    }
  }
  const remote = req.socket?.remoteAddress ? String(req.socket.remoteAddress) : ''
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  const host = typeof req.headers.host === 'string' ? req.headers.host : ''
  const hostLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)
  const origin = req.headers.origin
  if (!loopback) {
    if (hostLocal && (!origin || origin === 'null' || /^app:/i.test(origin))) return true
    if (typeof origin !== 'string' || !origin) {
      sendJson(res, 403, { ok: false, error: 'Cross-origin request rejected.' })
      return false
    }
    try {
      if (new URL(origin).host !== host) {
        sendJson(res, 403, { ok: false, error: 'Cross-origin request rejected.' })
        return false
      }
    } catch {
      sendJson(res, 403, { ok: false, error: 'Cross-origin request rejected.' })
      return false
    }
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
    if (ev?.type === 'turn/end' && handlers.sessions.scopes.has(getService(ctx, 'agents')?.get(session.id))) {
      turnEpochs.set(session.id, (turnEpochs.get(session.id) || 0) + 1)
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
          try {
            const body = await readJsonBody(req)
            const current = resolveBridgeConfig(config, dshHome)
            const nextToken = typeof body.bridgeToken === 'string' && body.bridgeToken.trim()
              ? body.bridgeToken.trim()
              : current.bridgeToken
            const saved = writeStoredConfig({
              backendUrl: body.backendUrl ?? '',
              bridgeToken: nextToken,
            }, dshHome)
            const snap = client.reloadConfig(saved)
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
  const syncActiveClient = () => {
    if (client.connected) {
      bus.activeClient = client
      if (client.remoteTools && bus.setRemoteTools(client.remoteTools)) {
        void handlers.sessions.refreshTools()
      }
    } else if (bus.activeClient === client) {
      bus.activeClient = null
    }
  }
  client.onToolsSync = (tools) => {
    if (bus.setRemoteTools(tools)) {
      void handlers.sessions.refreshTools()
    }
  }
  client.onStateChange = syncActiveClient
  syncActiveClient() // The config route can pair the client during session restoration.
  client.start()
}

export { ColabReelBridgeClient, createHandlers }
