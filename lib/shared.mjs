// Shared in-process state bridging the root `colabreel-bridge` plugin and scoped `colabreel-tools` instances.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BUS_KEY = Symbol.for('colabreel.bridgeBus')
const TURN_EPOCH_KEY = Symbol.for('colabreel.sessionTurnEpoch')
const CORDIS_ROOT = Symbol.for('cordis.root')
const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')

function readPackageVersion(pkgDir) {
  try {
    return String(JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version || '1.0.0')
  } catch {
    return '1.0.0'
  }
}

export const PLUGIN_VERSION = readPackageVersion(PACKAGE_DIR)

export function getRootContext(ctx) {
  if (!ctx) return null
  const root = ctx[CORDIS_ROOT]
  if (root) return root
  // Cordis 4.2+ removes `ctx.root` (throwing without inject) and exposes `.get()` directly on every Context.
  if (typeof ctx.get === 'function') return ctx
  return ctx.root ?? ctx
}

export function getService(ctx, name) {
  const root = getRootContext(ctx)
  return typeof root?.get === 'function' ? root.get(name) : undefined
}

function isValidToolSchema(item) {
  return Boolean(
    item && typeof item === 'object'
    && typeof item.name === 'string' && item.name
    && typeof item.description === 'string'
    && item.parameters && typeof item.parameters === 'object',
  )
}

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function normalizeRemoteSkill(item) {
  if (!item || typeof item !== 'object') return null
  const name = typeof item.name === 'string' ? item.name.trim() : ''
  const content = typeof item.content === 'string' ? item.content.trim() : ''
  if (!name || !SKILL_NAME_RE.test(name) || !content) return null
  const description = typeof item.description === 'string' && item.description.trim()
    ? item.description.trim()
    : name
  return {
    name,
    description,
    content,
    source: typeof item.source === 'string' && item.source.trim() ? item.source.trim() : 'colabreel',
    ...(typeof item.whenToUse === 'string' && item.whenToUse.trim() ? { whenToUse: item.whenToUse.trim() } : {}),
  }
}

export function getBridgeBus() {
  let bus = globalThis[BUS_KEY]
  if (!bus) {
    bus = {
      activeClient: null,
      callStudio(path, body, signal, timeoutMs) {
        if (!this.activeClient) {
          return Promise.reject(Object.assign(new Error('ColabReel host bridge is disconnected'), { code: 'host_disconnected' }))
        }
        return this.activeClient.callStudio(path, body, signal, timeoutMs)
      },
      isConnected() {
        return !!this.activeClient?.connected
      },
    }
    globalThis[BUS_KEY] = bus
  }
  if (!('remoteTools' in bus)) bus.remoteTools = null
  if (!('remoteSystemPrompt' in bus)) bus.remoteSystemPrompt = null
  if (!('remoteSkills' in bus)) bus.remoteSkills = null

  if (typeof bus.setRemoteTools !== 'function') {
    bus.setRemoteTools = function setRemoteTools(tools) {
      if (tools == null) {
        const had = Array.isArray(this.remoteTools) && this.remoteTools.length > 0
        this.remoteTools = null
        return had
      }
      if (!Array.isArray(tools) || tools.length === 0) return false
      const valid = tools.filter(isValidToolSchema)
      if (valid.length === 0) return false
      if (this.remoteTools && JSON.stringify(this.remoteTools) === JSON.stringify(valid)) {
        return false
      }
      this.remoteTools = valid
      return true
    }
  }
  if (typeof bus.getTools !== 'function') {
    bus.getTools = function getTools() {
      return Array.isArray(this.remoteTools) && this.remoteTools.length > 0 ? this.remoteTools : null
    }
  }
  if (typeof bus.setRemoteSystemPrompt !== 'function') {
    bus.setRemoteSystemPrompt = function setRemoteSystemPrompt(prompt) {
      const next = typeof prompt === 'string' && prompt.trim() ? prompt : null
      if (this.remoteSystemPrompt === next) return false
      this.remoteSystemPrompt = next
      return true
    }
  }
  if (typeof bus.getSystemPrompt !== 'function') {
    bus.getSystemPrompt = function getSystemPrompt() {
      return typeof this.remoteSystemPrompt === 'string' && this.remoteSystemPrompt.trim()
        ? this.remoteSystemPrompt
        : null
    }
  }
  if (typeof bus.setRemoteSkills !== 'function') {
    bus.setRemoteSkills = function setRemoteSkills(skills) {
      let next = null
      if (Array.isArray(skills) && skills.length > 0) {
        const normalized = skills.map(normalizeRemoteSkill).filter(Boolean)
        if (normalized.length > 0) next = normalized
      }
      const prevJson = this.remoteSkills ? JSON.stringify(this.remoteSkills) : null
      const nextJson = next ? JSON.stringify(next) : null
      if (prevJson === nextJson) return false
      this.remoteSkills = next
      return true
    }
  }
  if (typeof bus.getSkills !== 'function') {
    bus.getSkills = function getSkills() {
      return Array.isArray(this.remoteSkills) && this.remoteSkills.length > 0 ? this.remoteSkills : null
    }
  }
  if (typeof bus.setRemoteBundle !== 'function') {
    bus.setRemoteBundle = function setRemoteBundle({ tools = null, systemPrompt = null, skills = null } = {}) {
      const t = this.setRemoteTools(tools)
      const p = this.setRemoteSystemPrompt(systemPrompt)
      const s = this.setRemoteSkills(skills)
      return t || p || s
    }
  }
  return bus
}

export function getSessionTurnEpochs() {
  if (!globalThis[TURN_EPOCH_KEY]) {
    globalThis[TURN_EPOCH_KEY] = new Map()
  }
  return globalThis[TURN_EPOCH_KEY]
}

export function getTurnEpoch(sessionId) {
  return getSessionTurnEpochs().get(sessionId) ?? 0
}

export function clearTurnEpoch(sessionId) {
  if (typeof sessionId === 'string' && sessionId) {
    getSessionTurnEpochs().delete(sessionId)
  }
}
