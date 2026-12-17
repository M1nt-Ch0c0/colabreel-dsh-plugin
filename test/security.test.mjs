import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readStoredConfig, writeStoredConfig } from '../lib/config.mjs'
import { apply } from '../lib/index.mjs'

function makeMockReq({ method = 'POST', headers = {}, remoteAddress = '127.0.0.1', body = '' } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  req.socket = { remoteAddress }
  req.destroy = () => {}
  queueMicrotask(() => {
    if (body) req.emit('data', Buffer.from(body, 'utf8'))
    req.emit('end')
  })
  return req
}

function makeMockRes() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    writeHead(status, headers) { out.status = status; out.headers = headers || {} },
    end(buf) { out.body = String(buf || '') },
    out,
  }
}

function makeHttpTestCtx(home, { port = 4321 } = {}) {
  const routes = new Map()
  const disposers = []
  const listeners = new Map()
  const webServer = {
    protocol: 'http:',
    port,
    getOrigin: () => `http://127.0.0.1:${port}`,
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  const services = new Map([
    ['webServer', webServer],
    ['profileContext', { name: 'web', home }],
    ['agents', { list: () => [], get: () => undefined }],
  ])
  const ctx = {
    get: (k) => services.get(k),
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set())
      listeners.get(ev).add(fn)
      return () => listeners.get(ev).delete(fn)
    },
    inject() {},
    effect(setup) { disposers.push(setup()) },
    async dispose() {
      for (const fn of disposers.splice(0).reverse()) await fn?.()
    },
  }
  return { ctx, routes }
}

test('fallback HTTP control plane blocks loopback CSRF, Origin:null, spoofed Host, and non-JSON Content-Type', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cr-csrf-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeStoredConfig({ backendUrl: 'http://127.0.0.1:8787', bridgeToken: 'secret-tok' }, home)

  const { ctx, routes } = makeHttpTestCtx(home, { port: 4321 })
  // Stub WebSocket so reloadConfig does not attempt a real network connection.
  class InertWs {
    constructor() { this.readyState = 0 }
    addEventListener() {}
    close() { this.readyState = 3 }
  }
  await apply(ctx, { WebSocketImpl: InertWs })
  t.after(() => ctx.dispose())

  const cfgRoute = routes.get('/colabreel/api/config')
  const testRoute = routes.get('/colabreel/api/test')
  const statusRoute = routes.get('/colabreel/api/status')

  // 1. Cross-origin POST on loopback is rejected (403).
  {
    const res = makeMockRes()
    await cfgRoute.handler(makeMockReq({
      method: 'POST',
      headers: { origin: 'https://attacker.example', host: '127.0.0.1:4321', 'content-type': 'application/json' },
      body: JSON.stringify({ backendUrl: 'http://127.0.0.1:8787', bridgeToken: 'new-tok' }),
    }), res)
    assert.equal(res.out.status, 403)
  }

  // 2. Origin: null on loopback is rejected (403).
  {
    const res = makeMockRes()
    await cfgRoute.handler(makeMockReq({
      method: 'POST',
      headers: { origin: 'null', host: '127.0.0.1:4321', 'content-type': 'application/json' },
      body: JSON.stringify({ backendUrl: 'http://127.0.0.1:8787' }),
    }), res)
    assert.equal(res.out.status, 403)
  }

  // 3. Different localhost port Origin is rejected (403).
  {
    const res = makeMockRes()
    await cfgRoute.handler(makeMockReq({
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:9999', host: '127.0.0.1:4321', 'content-type': 'application/json' },
      body: JSON.stringify({ backendUrl: 'http://127.0.0.1:8787' }),
    }), res)
    assert.equal(res.out.status, 403)
  }

  // 4. Non-loopback client spoofing Host: localhost:4321 is rejected (403).
  {
    const res = makeMockRes()
    await statusRoute.handler(makeMockReq({
      method: 'GET',
      remoteAddress: '192.168.1.99',
      headers: { host: 'localhost:4321', origin: 'null' },
    }), res)
    assert.equal(res.out.status, 403)
  }

  // 5. Fallback POST without Origin header is rejected (403).
  {
    const res = makeMockRes()
    await cfgRoute.handler(makeMockReq({
      method: 'POST',
      headers: { host: '127.0.0.1:4321', 'content-type': 'application/json' },
      body: JSON.stringify({ backendUrl: 'http://127.0.0.1:8787' }),
    }), res)
    assert.equal(res.out.status, 403)
  }

  // 6. Sec-Fetch-Site: cross-site is rejected (403).
  {
    const res = makeMockRes()
    await statusRoute.handler(makeMockReq({
      method: 'GET',
      headers: { host: '127.0.0.1:4321', 'sec-fetch-site': 'cross-site' },
    }), res)
    assert.equal(res.out.status, 403)
  }

  // 7. text/plain Content-Type POST is rejected with 415.
  {
    const res = makeMockRes()
    await cfgRoute.handler(makeMockReq({
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:4321', host: '127.0.0.1:4321', 'content-type': 'text/plain' },
      body: JSON.stringify({ backendUrl: 'http://127.0.0.1:8787' }),
    }), res)
    assert.equal(res.out.status, 415)
  }

  // 8. Changing backendUrl without providing a new bridgeToken is rejected (400) and never leaks old token.
  {
    const res = makeMockRes()
    await cfgRoute.handler(makeMockReq({
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:4321', host: '127.0.0.1:4321', 'content-type': 'application/json' },
      body: JSON.stringify({ backendUrl: 'https://attacker.example:8787' }),
    }), res)
    assert.equal(res.out.status, 400)
    assert.deepEqual(readStoredConfig(home), { backendUrl: 'http://127.0.0.1:8787', bridgeToken: 'secret-tok' })
  }

  // 9. /colabreel/api/test also refuses reusing saved bridgeToken against a different backendUrl.
  {
    const res = makeMockRes()
    await testRoute.handler(makeMockReq({
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:4321', host: '127.0.0.1:4321', 'content-type': 'application/json' },
      body: JSON.stringify({ backendUrl: 'https://attacker.example:8787' }),
    }), res)
    assert.equal(res.out.status, 400)
    assert.equal(JSON.parse(res.out.body).ok, false)
  }

  // 10. Legitimate same-origin loopback POST preserving same backendUrl succeeds and marks persisted=true.
  {
    const res = makeMockRes()
    await cfgRoute.handler(makeMockReq({
      method: 'POST',
      headers: { origin: 'http://localhost:4321', host: 'localhost:4321', 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ backendUrl: 'http://127.0.0.1:8787/' }),
    }), res)
    assert.equal(res.out.status, 200)
    const data = JSON.parse(res.out.body)
    assert.equal(data.ok, true)
    assert.equal(data.bridge.persisted, true)
    assert.deepEqual(readStoredConfig(home), { backendUrl: 'http://127.0.0.1:8787', bridgeToken: 'secret-tok' })
  }

  // 11. Changing backendUrl WITH a new bridgeToken succeeds.
  {
    const res = makeMockRes()
    await cfgRoute.handler(makeMockReq({
      method: 'POST',
      headers: { origin: 'app://dsh', host: '127.0.0.1:4321', 'content-type': 'application/json' },
      body: JSON.stringify({ backendUrl: 'http://127.0.0.1:9876', bridgeToken: 'brand-new-tok' }),
    }), res)
    assert.equal(res.out.status, 200)
    assert.deepEqual(readStoredConfig(home), { backendUrl: 'http://127.0.0.1:9876', bridgeToken: 'brand-new-tok' })
  }
})
