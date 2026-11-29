// Configuration resolution and secure atomic storage ($DSH_HOME/colabreel-bridge.json).
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function bridgeConfigPath(dshHome = process.env.DSH_HOME) {
  if (!dshHome || !String(dshHome).trim()) return null
  return join(String(dshHome), 'colabreel-bridge.json')
}

export function normalizeBackendUrl(raw) {
  const value = String(raw || '').trim()
  if (!value) return ''
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw Object.assign(new Error('后端地址格式无效，请填写完整 URL（如 http://127.0.0.1:8787）'), { status: 400 })
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    throw Object.assign(new Error('后端地址仅支持 http / https / ws / wss 协议'), { status: 400 })
  }
  parsed.hash = ''
  return parsed.toString().replace(/\/+$/, '')
}

export function buildBridgeWsUrl(backendUrl) {
  const normalized = normalizeBackendUrl(backendUrl)
  if (!normalized) return ''
  const url = new URL(normalized)
  if (url.protocol === 'http:') url.protocol = 'ws:'
  else if (url.protocol === 'https:') url.protocol = 'wss:'
  const basePath = url.pathname.replace(/\/+$/, '')
  if (!basePath.endsWith('/api/workflows/agent/dsh/bridge')) {
    url.pathname = `${basePath}/api/workflows/agent/dsh/bridge`
  }
  return url.toString()
}

export function readStoredConfig(dshHome = process.env.DSH_HOME) {
  const path = bridgeConfigPath(dshHome)
  if (!path || !existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    return {
      backendUrl: typeof parsed.backendUrl === 'string' ? parsed.backendUrl.trim() : '',
      bridgeToken: typeof parsed.bridgeToken === 'string' ? parsed.bridgeToken.trim() : '',
    }
  } catch {
    return null
  }
}

export function writeStoredConfig({ backendUrl, bridgeToken }, dshHome = process.env.DSH_HOME) {
  const path = bridgeConfigPath(dshHome)
  if (!path) {
    throw Object.assign(new Error('DSH_HOME 未设置，无法保存桥接配置'), { status: 500 })
  }
  const cleanUrl = normalizeBackendUrl(backendUrl)
  const cleanToken = String(bridgeToken || '').trim()
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ backendUrl: cleanUrl, bridgeToken: cleanToken }, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  })
  try { chmodSync(tmp, 0o600) } catch { /* ignore on win32 */ }
  renameSync(tmp, path)
  return { backendUrl: cleanUrl, bridgeToken: cleanToken }
}

export function resolveBridgeConfig(pluginConfig = {}, dshHome = process.env.DSH_HOME) {
  const stored = readStoredConfig(dshHome)
  const backendUrl = stored?.backendUrl
    || (typeof pluginConfig?.backendUrl === 'string' ? pluginConfig.backendUrl.trim() : '')
    || (process.env.COLABREEL_BACKEND_URL || '').trim()
  const bridgeToken = stored?.bridgeToken
    || (typeof pluginConfig?.bridgeToken === 'string' ? pluginConfig.bridgeToken.trim() : '')
    || (process.env.COLABREEL_BRIDGE_TOKEN || '').trim()
  let safeUrl = ''
  try {
    safeUrl = normalizeBackendUrl(backendUrl)
  } catch {
    safeUrl = ''
  }
  return {
    backendUrl: safeUrl,
    bridgeToken,
    wsUrl: safeUrl ? buildBridgeWsUrl(safeUrl) : '',
    configPath: bridgeConfigPath(dshHome),
    persisted: !!stored,
  }
}
