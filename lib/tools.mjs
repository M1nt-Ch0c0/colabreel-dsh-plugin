// Studio tools registered in the scope of a bridge-created agent.
// All Studio tools forward to the ColabReel host over the reverse WebSocket bridge.
import { getBridgeBus, getService, getTurnEpoch } from './shared.mjs'
import { STUDIO_TOOLS } from './tool-schemas.mjs'
import { chatImages } from './images.mjs'

export const name = 'colabreel-tools'
export const inject = ['tools']

const LEGACY_REWRITE_TIMEOUT_MS = 180_000

function resolveBridgeCapabilities(tool) {
  const bridge = tool?.bridge && typeof tool.bridge === 'object' && !Array.isArray(tool.bridge)
    ? tool.bridge
    : null
  const imageBlocks = typeof bridge?.image_blocks === 'boolean'
    ? bridge.image_blocks
    : tool.name === 'studio_rewrite_prompt'
  const baseTimeoutMs = typeof bridge?.timeout_ms === 'number' && Number.isFinite(bridge.timeout_ms) && bridge.timeout_ms > 0
    ? bridge.timeout_ms
    : (tool.name === 'studio_rewrite_prompt' ? LEGACY_REWRITE_TIMEOUT_MS : undefined)
  let watchTimeoutArg = 'timeout_ms'
  if (bridge && 'watch_timeout_arg' in bridge) {
    if (typeof bridge.watch_timeout_arg === 'string' && bridge.watch_timeout_arg.trim()) {
      watchTimeoutArg = bridge.watch_timeout_arg.trim()
    } else if (bridge.watch_timeout_arg === true) {
      watchTimeoutArg = 'timeout_ms'
    } else {
      watchTimeoutArg = null
    }
  }
  return { imageBlocks, baseTimeoutMs, watchTimeoutArg }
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
