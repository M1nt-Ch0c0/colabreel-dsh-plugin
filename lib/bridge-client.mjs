// Persistent reverse WebSocket client connecting host DSH -> ColabReel `/api/workflows/agent/dsh/bridge`.
import { randomUUID } from 'node:crypto'
import { buildBridgeWsUrl, normalizeBackendUrl, resolveBridgeConfig } from './config.mjs'
import { PLUGIN_VERSION } from './shared.mjs'

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000]
const HEARTBEAT_MS = 20000
const WATCHDOG_MS = 45000
const HELLO_TIMEOUT_MS = 15000
const RECONNECT_GRACE_MS = 20000
const MAX_BUFFERED_TURN_EVENTS = 256
const MAX_BUFFERED_HOST_TURNS = 32
const DEFAULT_STUDIO_RPC_TIMEOUT_MS = 30_000
const REWRITE_RPC_TIMEOUT_MS = 180_000

export const BRIDGE_CAPABILITIES = Object.freeze({
  reconnect_resume: true,
  idle_heartbeat: true,
  dynamic_system_prompt: true,
  dynamic_skills: true,
  rich_turn_events: true,
  host_turn_stream: true,
  session_sync: true,
})

function parseActiveTurnIds(activeTurns) {
  const ids = new Set()
  if (!Array.isArray(activeTurns)) return ids
  for (const item of activeTurns) {
    if (typeof item === 'string' && item) ids.add(item)
    else if (item && typeof item === 'object' && typeof item.req_id === 'string' && item.req_id) ids.add(item.req_id)
  }
  return ids
}

function parseActiveHostTurnKeys(activeHostTurns) {
  const keys = new Set()
  if (!Array.isArray(activeHostTurns)) return keys
  for (const item of activeHostTurns) {
    if (typeof item === 'string' && item.includes(':')) {
      keys.add(item)
    } else if (
      item && typeof item === 'object'
      && typeof item.session_id === 'string' && item.session_id
      && typeof item.turn_id === 'string' && item.turn_id
    ) {
      keys.add(`${item.session_id}:${item.turn_id}`)
    }
  }
  return keys
}

function truncateWsCloseReason(reason) {
  const text = typeof reason === 'string' ? reason : String(reason || '')
  if (!text) return ''
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= 123) return text
  let end = 123
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return buf.subarray(0, end).toString('utf8')
}

function safeCloseSocket(sock, code, reason) {
  if (!sock || typeof sock.close !== 'function') return
  const safeReason = truncateWsCloseReason(reason)
  try {
    if (safeReason) sock.close(code, safeReason)
    else sock.close(code)
  } catch {
    try { sock.close(code) } catch { /* ignore */ }
  }
}

export class ColabReelBridgeClient {
  constructor(handlers, {
    pluginConfig = {},
    dshHome,
    WebSocketImpl = globalThis.WebSocket,
    onStateChange,
    onToolsSync,
    onConfigSync,
    onDropHostTurn,
    helloTimeoutMs = HELLO_TIMEOUT_MS,
    reconnectGraceMs = RECONNECT_GRACE_MS,
    backoffMs = BACKOFF_MS,
    maxBufferedTurnEvents = MAX_BUFFERED_TURN_EVENTS,
    maxBufferedHostTurns = MAX_BUFFERED_HOST_TURNS,
  } = {}) {
    this.handlers = handlers
    this.helloTimeoutMs = helloTimeoutMs
    this.reconnectGraceMs = Math.max(0, Number(reconnectGraceMs) || 0)
    this.backoffMs = Array.isArray(backoffMs) && backoffMs.length > 0 ? backoffMs : BACKOFF_MS
    this.maxBufferedTurnEvents = Math.max(16, Number(maxBufferedTurnEvents) || MAX_BUFFERED_TURN_EVENTS)
    this.maxBufferedHostTurns = Math.max(4, Number(maxBufferedHostTurns) || MAX_BUFFERED_HOST_TURNS)
    this.helloTimer = null
    this.disconnectGraceTimer = null
    this.pluginConfig = pluginConfig
    this.dshHome = dshHome
    this.WebSocketImpl = WebSocketImpl
    this.onStateChange = onStateChange
    this.onToolsSync = onToolsSync
    this.onConfigSync = onConfigSync
    this.onDropHostTurn = onDropHostTurn
    this.remoteTools = null
    this.remoteSystemPrompt = null
    this.remoteSkills = null
    this.minPluginVersion = null
    this.ws = null
    this.disposed = false
    this.connected = false
    this.state = 'unconfigured' // unconfigured | connecting | connected | auth_error | reconnecting | disconnected
    this.lastError = ''
    this.connectedAt = null
    this.reconnectAttempts = 0
    this.reconnectTimer = null
    this.heartbeatTimer = null
    this.lastPongAt = 0
    this.pendingStudioRpcs = new Map()
    this.activeOps = new Map()
    this.activeHostTurns = new Map()
    this.pendingStatusUpdate = false
    this.config = resolveBridgeConfig(pluginConfig, dshHome)
    this.offHostTurnSink = typeof handlers?.addHostTurnSink === 'function'
      ? handlers.addHostTurnSink(
        (sessionId, turnId, seq, event) => {
          this.sendHostTurnEvent(sessionId, turnId, seq, event)
        },
        {
          isConnected: () => !this.disposed && this.connected,
          forget: (sessionId, turnId) => this.forgetHostTurns(sessionId, turnId),
        },
      )
      : null
  }

  snapshot() {
    return {
      backendUrl: this.config.backendUrl,
      tokenConfigured: !!this.config.bridgeToken,
      wsUrl: this.config.wsUrl,
      configPath: this.config.configPath,
      persisted: this.config.persisted,
      state: this.state,
      connected: this.connected,
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      reconnectAttempts: this.reconnectAttempts,
      minPluginVersion: this.minPluginVersion,
    }
  }

  _setState(nextState, err = '') {
    this.state = nextState
    this.connected = nextState === 'connected'
    if (err !== undefined) this.lastError = err
    this.onStateChange?.(this.snapshot())
  }

  start() {
    if (this.disposed) return
    if (this.ws || this.reconnectTimer) return
    this.config = resolveBridgeConfig(this.pluginConfig, this.getDshHome())
    if (!this.config.wsUrl || !this.config.bridgeToken) {
      this._setState('unconfigured', '')
      return
    }
    this._connectNow()
  }

  getDshHome() {
    return this.dshHome ?? process.env.DSH_HOME
  }

  reloadConfig({ backendUrl, bridgeToken, persisted } = {}) {
    if (backendUrl !== undefined || bridgeToken !== undefined) {
      const cleanUrl = backendUrl ? normalizeBackendUrl(backendUrl) : ''
      const cleanToken = String(bridgeToken || '').trim()
      this.config = {
        ...this.config,
        backendUrl: cleanUrl,
        bridgeToken: cleanToken,
        wsUrl: cleanUrl ? buildBridgeWsUrl(cleanUrl) : '',
        persisted: typeof persisted === 'boolean' ? persisted : true,
      }
    } else {
      this.config = resolveBridgeConfig(this.pluginConfig, this.getDshHome())
    }
    this.reconnectAttempts = 0
    this._clearTimers({ includeGrace: true })
    this._closeSocket(4000, 'reconfigure', { permanent: true })
    if (!this.config.wsUrl || !this.config.bridgeToken) {
      this._setState('unconfigured', '')
      return this.snapshot()
    }
    this._connectNow()
    return this.snapshot()
  }

  async testConnection({ backendUrl, bridgeToken } = {}) {
    const requestedUrl = typeof backendUrl === 'string' && backendUrl.trim()
      ? normalizeBackendUrl(backendUrl)
      : ''
    const cleanUrl = requestedUrl || this.config.backendUrl
    const providedToken = typeof bridgeToken === 'string' ? bridgeToken.trim() : ''
    if (!providedToken && requestedUrl && requestedUrl !== this.config.backendUrl) {
      return { ok: false, error: '更改后端地址时必须提供对应的配对码' }
    }
    const token = providedToken || this.config.bridgeToken || ''
    if (!cleanUrl || !token) {
      return { ok: false, error: '请填写后端地址和配对码' }
    }
    const wsUrl = buildBridgeWsUrl(cleanUrl)
    if (typeof this.WebSocketImpl !== 'function') {
      return { ok: false, error: '当前 Node 运行时不支持 WebSocket' }
    }
    const status = await this.handlers.buildStatus().catch(() => ({ ready: true, host_profile: 'web' }))
    return await new Promise((resolve) => {
      let finished = false
      const finish = (res) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        try { sock.close() } catch { /* ignore */ }
        resolve(res)
      }
      const sock = new this.WebSocketImpl(wsUrl)
      const timer = setTimeout(() => finish({ ok: false, error: '连接超时，请检查后端地址与端口' }), 6000)
      timer.unref?.()
      sock.addEventListener('open', () => {
        sock.send(JSON.stringify({
          type: 'hello',
          token,
          protocol: 1,
          probe: true,
          host_profile: status.host_profile,
          host_version: status.host_version,
          plugin_version: status.plugin_version || PLUGIN_VERSION,
          pid: process.pid,
          web_url: status.web_url,
          capabilities: BRIDGE_CAPABILITIES,
          status,
        }))
      })
      sock.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data))
          if (msg.type === 'hello_ack') {
            if (msg.ok) finish({ ok: true })
            else finish({ ok: false, error: msg.error || '配对认证被拒绝' })
          }
        } catch { /* ignore */ }
      })
      sock.addEventListener('close', (ev) => {
        if (ev.code === 4401) finish({ ok: false, error: '配对码不正确（4401）' })
        else finish({ ok: false, error: `连接关闭 (${ev.code})` })
      })
      sock.addEventListener('error', () => {
        finish({ ok: false, error: '无法连接到 ColabReel 后端' })
      })
    })
  }

  _clearTimers({ includeGrace = false } = {}) {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null }
    if (this.helloTimer) { clearTimeout(this.helloTimer); this.helloTimer = null }
    if (includeGrace && this.disconnectGraceTimer) {
      clearTimeout(this.disconnectGraceTimer)
      this.disconnectGraceTimer = null
    }
  }

  _clearGraceTimer() {
    if (this.disconnectGraceTimer) {
      clearTimeout(this.disconnectGraceTimer)
      this.disconnectGraceTimer = null
    }
  }

  _startGraceTimerIfNeeded() {
    if (this.disconnectGraceTimer || this.disposed) return
    let hasSuspended = false
    for (const entry of this.activeOps.values()) {
      if (entry.resumable && entry.suspended) {
        hasSuspended = true
        break
      }
    }
    if (!hasSuspended) {
      for (const entry of this.activeHostTurns.values()) {
        if (entry.suspended) {
          hasSuspended = true
          break
        }
      }
    }
    if (!hasSuspended) return
    if (this.reconnectGraceMs <= 0) {
      this._abortSuspendedOps()
      return
    }
    this.disconnectGraceTimer = setTimeout(() => {
      this.disconnectGraceTimer = null
      this._abortSuspendedOps()
    }, this.reconnectGraceMs)
    this.disconnectGraceTimer.unref?.()
  }

  _dropHostTurnEntry(key, entry = this.activeHostTurns.get(key), { notifyDrop = true } = {}) {
    if (!entry) return
    entry.buffer.length = 0
    entry.terminalFrame = null
    if (this.activeHostTurns.get(key) === entry) {
      this.activeHostTurns.delete(key)
    }
    if (notifyDrop) {
      try { this.handlers?.abortHostTurnQuestions?.(entry.sessionId, entry.turnId) } catch { /* ignore */ }
      try { this.onDropHostTurn?.(entry.sessionId, entry.turnId) } catch { /* ignore */ }
    }
  }

  forgetHostTurns(sessionId, turnId = null) {
    if (!sessionId) return
    if (turnId) {
      const key = `${sessionId}:${turnId}`
      const entry = this.activeHostTurns.get(key)
      if (entry) this._dropHostTurnEntry(key, entry)
      return
    }
    const prefix = `${sessionId}:`
    for (const [key, entry] of [...this.activeHostTurns.entries()]) {
      if (entry.sessionId === sessionId || key.startsWith(prefix)) {
        this._dropHostTurnEntry(key, entry)
      }
    }
  }

  _abortSuspendedOps() {
    for (const [reqId, entry] of [...this.activeOps.entries()]) {
      if (!entry.resumable || !entry.suspended) continue
      entry.buffer.length = 0
      entry.terminalFrame = null
      this.activeOps.delete(reqId)
      entry.ac.abort()
    }
    for (const [key, entry] of [...this.activeHostTurns.entries()]) {
      if (!entry.suspended) continue
      this._dropHostTurnEntry(key, entry)
    }
  }

  // Drop a socket that stopped answering without waiting for its close handshake: a half-open
  // TCP path may never deliver `close`, which would leave the bridge stuck until the OS gives up.
  _abandonSocket(sock, code, reason) {
    if (this.ws !== sock) return
    this.ws = null
    this.connected = false
    this._clearTimers({ includeGrace: false })
    safeCloseSocket(sock, code, reason)
    if (this.disposed) {
      this._failPendingRpcs(`Bridge closed (${code})`, { permanent: true })
      return
    }
    this._failPendingRpcs(`Bridge closed (${code})`, { permanent: false })
    this._scheduleReconnect(reason)
  }

  _closeSocket(code = 1000, reason = 'closing', { permanent = true } = {}) {
    const old = this.ws
    this.ws = null
    this.connected = false
    if (old) {
      safeCloseSocket(old, code, reason)
    }
    this._failPendingRpcs('ColabReel bridge disconnected', { permanent })
  }

  _failPendingRpcs(message, { permanent = true } = {}) {
    for (const entry of this.pendingStudioRpcs.values()) {
      entry.reject(Object.assign(new Error(message), { code: 'host_disconnected' }))
    }
    if (permanent || this.disposed || this.reconnectGraceMs <= 0) {
      this._clearGraceTimer()
      for (const [reqId, entry] of [...this.activeOps.entries()]) {
        entry.buffer.length = 0
        entry.terminalFrame = null
        this.activeOps.delete(reqId)
        entry.ac.abort()
      }
      for (const [key, entry] of [...this.activeHostTurns.entries()]) {
        this._dropHostTurnEntry(key, entry)
      }
      return
    }
    for (const [reqId, entry] of [...this.activeOps.entries()]) {
      if (!entry.resumable) {
        this.activeOps.delete(reqId)
        entry.ac.abort()
      } else {
        entry.suspended = true
      }
    }
    for (const entry of this.activeHostTurns.values()) {
      entry.suspended = true
    }
    this._startGraceTimerIfNeeded()
  }

  _activeResumableReqIds() {
    const ids = []
    for (const entry of this.activeOps.values()) {
      if (entry.resumable) ids.push(entry.reqId)
    }
    return ids
  }

  _activeResumableHostTurns() {
    const items = []
    for (const entry of this.activeHostTurns.values()) {
      items.push({ session_id: entry.sessionId, turn_id: entry.turnId })
    }
    return items
  }

  _reconcileActiveTurns(sock, serverActiveTurnIds, serverActiveHostTurnKeys = new Set()) {
    this._clearGraceTimer()
    for (const [reqId, entry] of [...this.activeOps.entries()]) {
      if (!entry.resumable || !entry.suspended) continue
      if (!serverActiveTurnIds.has(reqId)) {
        entry.buffer.length = 0
        entry.terminalFrame = null
        this.activeOps.delete(reqId)
        entry.ac.abort()
        continue
      }
      // Server still awaits this turn: replay buffered frames in order on the active socket.
      let flushFailed = false
      while (entry.buffer.length > 0) {
        const frame = entry.buffer[0]
        if (!this._send(sock, frame)) {
          flushFailed = true
          break
        }
        entry.buffer.shift()
      }
      if (flushFailed) {
        this._startGraceTimerIfNeeded()
        continue
      }
      entry.suspended = false
      if (entry.terminalFrame) {
        if (this._send(sock, entry.terminalFrame)) {
          entry.terminalFrame = null
          if (entry.finished && this.activeOps.get(reqId) === entry) {
            this.activeOps.delete(reqId)
          }
        } else {
          entry.suspended = true
          this._startGraceTimerIfNeeded()
        }
      }
    }

    for (const [key, entry] of [...this.activeHostTurns.entries()]) {
      if (!entry.suspended) continue
      // If `started` was already delivered before disconnect, Studio must confirm `(session_id, turn_id)`
      // in `hello_ack.active_host_turns`. If `started` itself was buffered while disconnected, Studio has
      // not seen this turn yet — replay the full buffered turn starting from `seq: 0` (`started`).
      if (entry.startedSent && !serverActiveHostTurnKeys.has(key)) {
        this._dropHostTurnEntry(key, entry)
        continue
      }
      let flushFailed = false
      while (entry.buffer.length > 0) {
        const frame = entry.buffer[0]
        if (!this._send(sock, frame)) {
          flushFailed = true
          break
        }
        if (frame.event?.type === 'started') entry.startedSent = true
        entry.buffer.shift()
      }
      if (flushFailed) {
        this._startGraceTimerIfNeeded()
        continue
      }
      entry.suspended = false
      if (entry.terminalFrame) {
        if (this._send(sock, entry.terminalFrame)) {
          entry.terminalFrame = null
          if (entry.finished && this.activeHostTurns.get(key) === entry) {
            this.activeHostTurns.delete(key)
          }
        } else {
          entry.suspended = true
          this._startGraceTimerIfNeeded()
        }
      } else if (entry.finished && this.activeHostTurns.get(key) === entry) {
        this.activeHostTurns.delete(key)
      }
    }
  }

  _connectNow() {
    if (this.disposed) return
    if (typeof this.WebSocketImpl !== 'function') {
      this._setState('disconnected', 'Node WebSocket unavailable')
      return
    }
    this._clearTimers({ includeGrace: false })
    this._closeSocket(4000, 'reconnect', { permanent: false })
    const { wsUrl, bridgeToken } = this.config
    if (!wsUrl || !bridgeToken) {
      this._setState('unconfigured', '')
      return
    }
    this._setState(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting', this.lastError)
    let sock
    try {
      sock = new this.WebSocketImpl(wsUrl)
    } catch (err) {
      this._scheduleReconnect(String(err?.message || err))
      return
    }
    this.ws = sock
    // The handshake must finish (socket open + hello_ack) in bounded time; otherwise retry.
    this.helloTimer = setTimeout(() => {
      this.helloTimer = null
      if (this.ws === sock && !this.connected) this._abandonSocket(sock, 4003, '握手超时')
    }, this.helloTimeoutMs)
    this.helloTimer.unref?.()

    sock.addEventListener('open', async () => {
      if (this.ws !== sock || this.disposed) return
      try {
        const status = await this.handlers.buildStatus()
        if (this.ws !== sock || this.disposed) return
        this.lastPongAt = Date.now()
        sock.send(JSON.stringify({
          type: 'hello',
          token: bridgeToken,
          protocol: 1,
          host_profile: status.host_profile,
          host_version: status.host_version,
          plugin_version: status.plugin_version || PLUGIN_VERSION,
          pid: process.pid,
          web_url: status.web_url,
          active_req_ids: this._activeResumableReqIds(),
          active_host_turns: this._activeResumableHostTurns(),
          capabilities: BRIDGE_CAPABILITIES,
          status,
        }))
      } catch (err) {
        this._abandonSocket(sock, 4004, String(err?.message || err))
      }
    })

    sock.addEventListener('message', (ev) => {
      if (this.ws !== sock || this.disposed) return
      this.lastPongAt = Date.now()
      let msg
      try {
        msg = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'hello_ack') {
        if (this.helloTimer) { clearTimeout(this.helloTimer); this.helloTimer = null }
        if (msg.ok) {
          this.reconnectAttempts = 0
          this.connectedAt = new Date().toISOString()
          this.minPluginVersion = typeof msg.min_plugin_version === 'string' && msg.min_plugin_version.trim()
            ? msg.min_plugin_version.trim()
            : null
          this.remoteTools = Array.isArray(msg.tools) && msg.tools.length > 0 ? msg.tools : null
          this.remoteSystemPrompt = typeof msg.system_prompt === 'string' && msg.system_prompt.trim()
            ? msg.system_prompt
            : null
          this.remoteSkills = Array.isArray(msg.skills) && msg.skills.length > 0 ? msg.skills : null
          try { this.onToolsSync?.(this.remoteTools) } catch { /* ignore */ }
          try {
            this.onConfigSync?.({
              tools: this.remoteTools,
              systemPrompt: this.remoteSystemPrompt,
              skills: this.remoteSkills,
              minPluginVersion: this.minPluginVersion,
            })
          } catch { /* ignore */ }
          this._setState('connected', '')
          this._reconcileActiveTurns(
            sock,
            parseActiveTurnIds(msg.active_turns),
            parseActiveHostTurnKeys(msg.active_host_turns),
          )
          this._startHeartbeat(sock)
          if (this.pendingStatusUpdate) {
            this.pendingStatusUpdate = false
            void this.sendStatusUpdate()
          }
        } else {
          const authErr = msg.error || '配对认证失败'
          this._clearTimers({ includeGrace: true })
          this.ws = null
          this.connected = false
          safeCloseSocket(sock, 4401, 'auth_error')
          this._failPendingRpcs(authErr, { permanent: true })
          this._setState('auth_error', authErr)
        }
        return
      }
      if (msg.type === 'pong') return
      if (msg.type === 'ping') {
        this._send(sock, { type: 'pong', ts: msg.ts ?? Date.now() })
        return
      }
      if (msg.type === 'cancel') {
        const entry = this.activeOps.get(msg.req_id)
        if (entry) {
          entry.ac.abort()
          if (entry.finished) {
            entry.buffer.length = 0
            entry.terminalFrame = null
            this.activeOps.delete(msg.req_id)
          }
        }
        return
      }
      if (msg.type === 'rpc_from_studio') {
        const pending = this.pendingStudioRpcs.get(msg.req_id)
        if (!pending) return
        if (msg.ok) pending.resolve(msg.result)
        else pending.reject(new Error(JSON.stringify(msg.error || { code: 'internal_error', message: 'Studio RPC failed' })))
        return
      }
      if (msg.type === 'request') {
        void this._handleInboundRequest(msg)
      }
    })

    sock.addEventListener('close', (ev) => {
      if (this.ws !== sock) return
      this.ws = null
      this.connected = false
      this._clearTimers({ includeGrace: false })
      if (this.disposed) {
        this._failPendingRpcs(`Bridge closed (${ev.code})`, { permanent: true })
        return
      }
      if (ev.code === 4401) {
        this._clearTimers({ includeGrace: true })
        this._failPendingRpcs('Bridge authentication failed (4401)', { permanent: true })
        this._setState('auth_error', '配对码无效，请核对 ColabReel 设置页中的最新配对码')
        return
      }
      this._failPendingRpcs(`Bridge closed (${ev.code})`, { permanent: false })
      if (ev.code === 4001) {
        // Superseded by another host instance; keep calm before retry or stay manual.
        this._scheduleReconnect('被另一个助手端连接替换')
        return
      }
      this._scheduleReconnect(ev.reason || `连接断开 (${ev.code})`)
    })

    sock.addEventListener('error', () => {
      // `close` event follows `error` and owns reconnection scheduling.
    })
  }

  _startHeartbeat(sock) {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== sock || this.disposed) return
      if (Date.now() - this.lastPongAt > WATCHDOG_MS) {
        this._abandonSocket(sock, 4002, 'heartbeat timeout')
        return
      }
      this._send(sock, { type: 'ping', ts: Date.now() })
    }, HEARTBEAT_MS)
    this.heartbeatTimer.unref?.()
  }

  _scheduleReconnect(reason, keepAuthState = false) {
    if (this.disposed) return
    this._clearTimers({ includeGrace: false })
    if (!keepAuthState) this._setState('reconnecting', reason || '')
    const delay = this.backoffMs[Math.min(this.reconnectAttempts, this.backoffMs.length - 1)]
    this.reconnectAttempts += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this._connectNow()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  _send(sock, payload) {
    if (!sock || sock.readyState !== 1) return false
    try {
      sock.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  _sendForOp(reqId, frame) {
    const entry = this.activeOps.get(reqId)
    if (!entry) return false
    const isResponse = frame.type === 'response'
    if (this.connected && this.ws && !entry.suspended) {
      if (this._send(this.ws, frame)) return true
      if (!entry.resumable) return false
      entry.suspended = true
      this._startGraceTimerIfNeeded()
    }
    if (!entry.resumable) return false
    if (isResponse) {
      entry.terminalFrame = frame
      return true
    }
    // Skip replaying stale heartbeats while disconnected.
    if (frame.event?.type === 'heartbeat') return true
    if (entry.buffer.length >= this.maxBufferedTurnEvents) {
      const dropIdx = entry.buffer.findIndex((f) =>
        f.event?.type === 'text_delta' || f.event?.type === 'thinking_delta',
      )
      if (dropIdx >= 0) entry.buffer.splice(dropIdx, 1)
      else entry.buffer.shift()
      entry.droppedCount += 1
    }
    entry.buffer.push(frame)
    return true
  }

  sendHostTurnEvent(sessionId, turnId, seq, event) {
    if (this.disposed || !sessionId || !turnId || !event || typeof event !== 'object') return false
    const key = `${sessionId}:${turnId}`
    const isStarted = event.type === 'started'
    const isTerminal = event.type === 'done' || event.type === 'error'
    let entry = this.activeHostTurns.get(key)
    if (!entry) {
      if (!isStarted) return false
      const canBufferOffline = (this.state === 'connecting' || this.state === 'reconnecting') && this.reconnectGraceMs > 0
      if (!this.connected && !canBufferOffline) return false
      if (this.activeHostTurns.size >= this.maxBufferedHostTurns) {
        let victimKey = null
        let victimEntry = null
        for (const [k, v] of this.activeHostTurns.entries()) {
          if (v.suspended) { victimKey = k; victimEntry = v; break }
        }
        if (!victimKey) {
          const first = this.activeHostTurns.entries().next().value
          if (first) [victimKey, victimEntry] = first
        }
        if (victimKey) this._dropHostTurnEntry(victimKey, victimEntry)
      }
      entry = {
        key,
        sessionId,
        turnId,
        startedSent: false,
        suspended: !this.connected || !this.ws,
        finished: false,
        buffer: [],
        terminalFrame: null,
        droppedCount: 0,
      }
      this.activeHostTurns.set(key, entry)
      if (entry.suspended) this._startGraceTimerIfNeeded()
    }
    if (entry.finished) return false
    const frame = {
      type: 'host_turn',
      session_id: sessionId,
      turn_id: turnId,
      seq,
      event,
    }
    if (isTerminal) entry.finished = true
    if (this.connected && this.ws && !entry.suspended) {
      if (this._send(this.ws, frame)) {
        if (isStarted) entry.startedSent = true
        if (isTerminal) this.activeHostTurns.delete(key)
        return true
      }
      if (this.reconnectGraceMs <= 0) {
        this._dropHostTurnEntry(key, entry)
        return false
      }
      entry.suspended = true
      this._startGraceTimerIfNeeded()
    }
    if (this.reconnectGraceMs <= 0) {
      this._dropHostTurnEntry(key, entry)
      return false
    }
    if (isTerminal) {
      entry.terminalFrame = frame
      return true
    }
    // Skip replaying stale heartbeats while disconnected.
    if (event.type === 'heartbeat') return true
    if (entry.buffer.length >= this.maxBufferedTurnEvents) {
      const dropIdx = entry.buffer.findIndex((f, idx) =>
        !(idx === 0 && f.event?.type === 'started')
        && (f.event?.type === 'text_delta' || f.event?.type === 'thinking_delta'),
      )
      if (dropIdx >= 0) {
        entry.buffer.splice(dropIdx, 1)
      } else if (entry.buffer[0]?.event?.type === 'started' && entry.buffer.length > 1) {
        entry.buffer.splice(1, 1)
      } else if (entry.buffer[0]?.event?.type !== 'started') {
        entry.buffer.shift()
      } else {
        return true
      }
      entry.droppedCount += 1
    }
    entry.buffer.push(frame)
    return true
  }

  async sendStatusUpdate() {
    if (!this.connected || !this.ws) {
      if (this.ws && !this.disposed) this.pendingStatusUpdate = true
      return
    }
    this.pendingStatusUpdate = false
    try {
      const status = await this.handlers.buildStatus()
      if (!this.connected || !this.ws) return
      this._send(this.ws, { type: 'status_update', status })
    } catch { /* ignore */ }
  }

  async _handleInboundRequest(msg) {
    const reqId = msg.req_id
    const op = msg.op
    const payload = msg.payload || {}
    if (typeof reqId !== 'string' || !reqId || this.activeOps.has(reqId)) return
    const ac = new AbortController()
    const entry = {
      reqId,
      op,
      ac,
      resumable: op === 'turn',
      buffer: [],
      terminalFrame: null,
      droppedCount: 0,
      finished: false,
      suspended: false,
    }
    this.activeOps.set(reqId, entry)
    try {
      if (op === 'status') {
        const data = await this.handlers.buildStatus()
        this._sendForOp(reqId, { type: 'response', req_id: reqId, ok: true, status: 200, data })
      } else if (op === 'select_model') {
        const res = await this.handlers.selectModel(payload)
        this._sendForOp(reqId, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'stop') {
        const res = await this.handlers.stopTurn(payload)
        this._sendForOp(reqId, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'fork') {
        const res = await this.handlers.forkSession(payload)
        this._sendForOp(reqId, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'forget') {
        const res = await this.handlers.forgetSession(payload)
        this._sendForOp(reqId, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'sync_session') {
        const res = await this.handlers.syncSession(payload)
        this._sendForOp(reqId, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'answer_question') {
        const res = await this.handlers.answerQuestion(payload)
        this._sendForOp(reqId, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'llm') {
        const res = await this.handlers.completeLlm(payload, ac.signal)
        this._sendForOp(reqId, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'turn') {
        const res = await this.handlers.runTurn(payload, (event) => {
          this._sendForOp(reqId, { type: 'stream', req_id: reqId, event })
        }, ac.signal)
        this._sendForOp(reqId, { type: 'response', req_id: reqId, ...res })
      } else {
        this._sendForOp(reqId, { type: 'response', req_id: reqId, ok: false, status: 400, code: 'invalid_argument', error: `Unknown op: ${op}` })
      }
    } catch (err) {
      this._sendForOp(reqId, { type: 'response', req_id: reqId, ok: false, status: 500, code: 'internal_error', error: String(err?.message || err) })
    } finally {
      entry.finished = true
      if (!entry.resumable || !entry.terminalFrame) {
        if (this.activeOps.get(reqId) === entry) this.activeOps.delete(reqId)
      }
    }
  }

  callStudio(path, body, signal, timeoutMs) {
    const sock = this.ws
    if (!sock || !this.connected || sock.readyState !== 1) {
      return Promise.reject(Object.assign(new Error('ColabReel host bridge is disconnected'), { code: 'host_disconnected' }))
    }
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    }
    const effectiveTimeout = (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0)
      ? timeoutMs
      : (path === '/tool' && body?.name === 'studio_rewrite_prompt' ? REWRITE_RPC_TIMEOUT_MS : DEFAULT_STUDIO_RPC_TIMEOUT_MS)
    const reqId = randomUUID()
    return new Promise((resolve, reject) => {
      const finish = (done, value) => {
        if (!this.pendingStudioRpcs.delete(reqId)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        done(value)
      }
      const cancel = error => {
        this._send(sock, { type: 'rpc_cancel', req_id: reqId })
        finish(reject, error)
      }
      const onAbort = () => cancel(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      const timer = setTimeout(() => cancel(Object.assign(new Error('Studio RPC timeout'), { code: 'turn_timeout' })), effectiveTimeout)
      timer.unref?.()
      this.pendingStudioRpcs.set(reqId, {
        resolve: value => finish(resolve, value),
        reject: error => finish(reject, error),
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      if (!this._send(sock, { type: 'rpc_to_studio', req_id: reqId, path, body })) {
        finish(reject, Object.assign(new Error('Failed to send Studio RPC'), { code: 'host_disconnected' }))
      }
    })
  }

  dispose() {
    this.disposed = true
    this.offHostTurnSink?.()
    this.offHostTurnSink = null
    this._clearTimers({ includeGrace: true })
    this._closeSocket(1000, 'dispose', { permanent: true })
    this._setState('disconnected', '')
  }
}
