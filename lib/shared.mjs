// Shared in-process state bridging the root `colabreel-bridge` plugin and scoped `colabreel-tools` instances.
const BUS_KEY = Symbol.for('colabreel.bridgeBus')
const TURN_EPOCH_KEY = Symbol.for('colabreel.sessionTurnEpoch')
const CORDIS_ROOT = Symbol.for('cordis.root')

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
      this.remoteTools = valid
      return true
    }
  }
  if (typeof bus.getTools !== 'function') {
    bus.getTools = function getTools() {
      return Array.isArray(this.remoteTools) && this.remoteTools.length > 0 ? this.remoteTools : null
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
