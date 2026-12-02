// Shared in-process state bridging the root `colabreel-bridge` plugin and scoped `colabreel-tools` instances.
const BUS_KEY = Symbol.for('colabreel.bridgeBus')
const TURN_EPOCH_KEY = Symbol.for('colabreel.sessionTurnEpoch')

export function getBridgeBus() {
  if (!globalThis[BUS_KEY]) {
    globalThis[BUS_KEY] = {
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
  }
  return globalThis[BUS_KEY]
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
