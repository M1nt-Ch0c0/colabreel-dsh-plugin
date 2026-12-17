// Persistent reverse WebSocket client connecting host DSH -> ColabReel `/api/workflows/agent/dsh/bridge`.
import { randomUUID } from 'node:crypto'
import { buildBridgeWsUrl, normalizeBackendUrl, resolveBridgeConfig } from './config.mjs'

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000]
const HEARTBEAT_MS = 20000
const WATCHDOG_MS = 45000
const HELLO_TIMEOUT_MS = 15000
const DEFAULT_STUDIO_RPC_TIMEOUT_MS = 30_000
const REWRITE_RPC_TIMEOUT_MS = 180_000

export class ColabReelBridgeClient {
  constructor(handlers, { pluginConfig = {}, dshHome, WebSocketImpl = globalThis.WebSocket, onStateChange, onToolsSync, helloTimeoutMs = HELLO_TIMEOUT_MS } = {}) {
    this.handlers = handlers
    this.helloTimeoutMs = helloTimeoutMs
    this.helloTimer = null
    this.pluginConfig = pluginConfig
    this.dshHome = dshHome
    this.WebSocketImpl = WebSocketImpl
    this.onStateChange = onStateChange
    this.onToolsSync = onToolsSync
    this.remoteTools = null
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
    this.pendingStatusUpdate = false
    this.config = resolveBridgeConfig(pluginConfig, dshHome)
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

  reloadConfig({ backendUrl, bridgeToken } = {}) {
    if (backendUrl !== undefined || bridgeToken !== undefined) {
      this.config = {
        ...this.config,
        backendUrl: backendUrl ? normalizeBackendUrl(backendUrl) : '',
        bridgeToken: String(bridgeToken || '').trim(),
        wsUrl: backendUrl ? buildBridgeWsUrl(backendUrl) : '',
      }
    } else {
      this.config = resolveBridgeConfig(this.pluginConfig, this.getDshHome())
    }
    this.reconnectAttempts = 0
    this._clearTimers()
    this._closeSocket(4000, 'reconfigure')
    if (!this.config.wsUrl || !this.config.bridgeToken) {
      this._setState('unconfigured', '')
      return this.snapshot()
    }
    this._connectNow()
    return this.snapshot()
  }

  async testConnection({ backendUrl, bridgeToken } = {}) {
    const cleanUrl = normalizeBackendUrl(backendUrl || this.config.backendUrl)
    const token = String(bridgeToken || this.config.bridgeToken || '').trim()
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
          plugin_version: status.plugin_version,
          pid: process.pid,
          web_url: status.web_url,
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

  _clearTimers() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null }
    if (this.helloTimer) { clearTimeout(this.helloTimer); this.helloTimer = null }
  }

  // Drop a socket that stopped answering without waiting for its close handshake: a half-open
  // TCP path may never deliver `close`, which would leave the bridge stuck until the OS gives up.
  _abandonSocket(sock, code, reason) {
    if (this.ws !== sock) return
    this.ws = null
    try { sock.close(code, reason) } catch { /* ignore */ }
    this._failPendingRpcs(`Bridge closed (${code})`)
    if (!this.disposed) this._scheduleReconnect(reason)
  }

  _closeSocket(code = 1000, reason = 'closing') {
    const old = this.ws
    this.ws = null
    if (old) {
      try { old.close(code, reason) } catch { /* ignore */ }
    }
    this._failPendingRpcs('ColabReel bridge disconnected')
  }

  _failPendingRpcs(message) {
    for (const entry of this.pendingStudioRpcs.values()) {
      entry.reject(Object.assign(new Error(message), { code: 'host_disconnected' }))
    }
    for (const ac of this.activeOps.values()) ac.abort()
    this.activeOps.clear()
  }

  _connectNow() {
    if (this.disposed) return
    if (typeof this.WebSocketImpl !== 'function') {
      this._setState('disconnected', 'Node WebSocket unavailable')
      return
    }
    this._clearTimers()
    this._closeSocket(4000, 'reconnect')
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
          plugin_version: status.plugin_version,
          pid: process.pid,
          web_url: status.web_url,
          status,
        }))
      } catch (err) {
        this._scheduleReconnect(String(err?.message || err))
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
          if (Array.isArray(msg.tools) && msg.tools.length > 0) {
            this.remoteTools = msg.tools
          } else {
            this.remoteTools = null
          }
          try { this.onToolsSync?.(this.remoteTools) } catch { /* ignore */ }
          this._setState('connected', '')
          this._startHeartbeat(sock)
          if (this.pendingStatusUpdate) {
            this.pendingStatusUpdate = false
            void this.sendStatusUpdate()
          }
        } else {
          this._setState('auth_error', msg.error || '配对认证失败')
        }
        return
      }
      if (msg.type === 'pong') return
      if (msg.type === 'ping') {
        this._send(sock, { type: 'pong', ts: msg.ts ?? Date.now() })
        return
      }
      if (msg.type === 'cancel') {
        const ac = this.activeOps.get(msg.req_id)
        if (ac) ac.abort()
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
        void this._handleInboundRequest(sock, msg)
      }
    })

    sock.addEventListener('close', (ev) => {
      if (this.ws !== sock) return
      this.ws = null
      this._clearTimers()
      this._failPendingRpcs(`Bridge closed (${ev.code})`)
      if (this.disposed) return
      if (ev.code === 4401) {
        this._setState('auth_error', '配对码无效，请核对 ColabReel 设置页中的最新配对码')
        this._scheduleReconnect(this.lastError, true)
        return
      }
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
    this._clearTimers()
    if (!keepAuthState) this._setState('reconnecting', reason || '')
    const delay = BACKOFF_MS[Math.min(this.reconnectAttempts, BACKOFF_MS.length - 1)]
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

  async _handleInboundRequest(sock, msg) {
    const reqId = msg.req_id
    const op = msg.op
    const payload = msg.payload || {}
    if (typeof reqId !== 'string' || !reqId || this.activeOps.has(reqId)) return
    const ac = new AbortController()
    this.activeOps.set(reqId, ac)
    try {
      if (op === 'status') {
        const data = await this.handlers.buildStatus()
        this._send(sock, { type: 'response', req_id: reqId, ok: true, status: 200, data })
      } else if (op === 'select_model') {
        const res = await this.handlers.selectModel(payload)
        this._send(sock, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'stop') {
        const res = await this.handlers.stopTurn(payload)
        this._send(sock, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'fork') {
        const res = await this.handlers.forkSession(payload)
        this._send(sock, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'forget') {
        const res = await this.handlers.forgetSession(payload)
        this._send(sock, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'answer_question') {
        const res = await this.handlers.answerQuestion(payload)
        this._send(sock, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'llm') {
        const res = await this.handlers.completeLlm(payload, ac.signal)
        this._send(sock, { type: 'response', req_id: reqId, ...res })
      } else if (op === 'turn') {
        const res = await this.handlers.runTurn(payload, (event) => {
          this._send(sock, { type: 'stream', req_id: reqId, event })
        }, ac.signal)
        this._send(sock, { type: 'response', req_id: reqId, ...res })
      } else {
        this._send(sock, { type: 'response', req_id: reqId, ok: false, status: 400, code: 'invalid_argument', error: `Unknown op: ${op}` })
      }
    } catch (err) {
      this._send(sock, { type: 'response', req_id: reqId, ok: false, status: 500, code: 'internal_error', error: String(err?.message || err) })
    } finally {
      if (this.activeOps.get(reqId) === ac) this.activeOps.delete(reqId)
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
    this._clearTimers()
    this._closeSocket(1000, 'dispose')
    this._setState('disconnected', '')
  }
}
