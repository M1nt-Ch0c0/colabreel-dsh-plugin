// Studio tools registered in the scope of a bridge-created agent.
// All Studio tools forward to the ColabReel host over the reverse WebSocket bridge.
import { getBridgeBus, getService, getTurnEpoch } from './shared.mjs'
import { STUDIO_TOOLS } from './tool-schemas.mjs'
import { chatImages } from './images.mjs'

export const name = 'colabreel-tools'
export const inject = ['tools']

function resolveBridgeCapabilities({ bridge }) {
  const timeout = bridge?.timeout_ms
  const watch = bridge?.watch_timeout_arg
  return {
    imageBlocks: bridge?.image_blocks === true,
    baseTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
    watchTimeoutArg: watch === true ? 'timeout_ms' : typeof watch === 'string' ? watch.trim() : null,
  }
}

export function apply(ctx, config = {}) {
  const synced = getBridgeBus().getTools()
  const tools = Array.isArray(config.tools) && config.tools.length > 0
    ? config.tools
    : (synced && synced.length > 0 ? synced : STUDIO_TOOLS)
  for (const tool of tools) {
    const caps = resolveBridgeCapabilities(tool)
    const { bridge: _bridge, ...definition } = tool
    ctx.tools.register({
      ...definition,
      output: {
        schema: { type: 'string' },
        render: (_args, value) => {
          if (caps.imageBlocks && typeof value === 'string') {
            try {
              const parsed = JSON.parse(value)
              if (parsed && typeof parsed === 'object' && Array.isArray(parsed.imageBlocks)) {
                const { imageBlocks, ...reply } = parsed
                return [{ type: 'text', text: JSON.stringify(reply) }, ...imageBlocks]
              }
            } catch {
              // Fall through to raw text when tool output is not JSON.
            }
          }
          return [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }]
        },
      },
      async execute(args, exec) {
        const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id ?? ''
        const turnId = config.currentTurn?.()?.turnId
        let timeoutMs = caps.baseTimeoutMs
        if (caps.watchTimeoutArg) {
          const rawWait = args?.[caps.watchTimeoutArg]
          if (typeof rawWait === 'number' && Number.isFinite(rawWait) && rawWait > 0) {
            const watchTimeout = Math.max(30_000, Math.min(90_000, Math.ceil(rawWait) + 10_000))
            timeoutMs = timeoutMs ? Math.max(timeoutMs, watchTimeout) : watchTimeout
          }
        }
        const result = await getBridgeBus().callStudio('/tool', {
          name: definition.name,
          args,
          session_id: sessionId,
          ...(turnId ? { turn_id: turnId } : {}),
          ...(exec?.callId ? { call_id: exec.callId } : {}),
          turn_epoch: getTurnEpoch(sessionId),
        }, exec?.signal, timeoutMs)
        if (caps.imageBlocks && result && typeof result === 'object' && Array.isArray(result.images)) {
          const { images, ...reply } = result
          return JSON.stringify({ ...reply, imageBlocks: await chatImages(getService(ctx, 'attachments'), images) })
        }
        return JSON.stringify(result)
      },
    })
  }
}
