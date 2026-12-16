// Studio tools registered in the scope of a bridge-created agent.
// All Studio tools forward to the ColabReel host over the reverse WebSocket bridge.
import { getBridgeBus, getService, getTurnEpoch } from './shared.mjs'
import { STUDIO_TOOLS } from './tool-schemas.mjs'
import { chatImages } from './images.mjs'

export const name = 'colabreel-tools'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const synced = getBridgeBus().getTools()
  const tools = Array.isArray(config.tools) && config.tools.length > 0
    ? config.tools
    : (synced && synced.length > 0 ? synced : STUDIO_TOOLS)
  for (const tool of tools) {
    ctx.tools.register({
      ...tool,
      output: { schema: { type: 'string' }, render: (_args, value) => {
        if (tool.name === 'studio_rewrite_prompt') {
          const { imageBlocks, ...reply } = JSON.parse(value)
          if (imageBlocks) return [{ type: 'text', text: JSON.stringify(reply) }, ...imageBlocks]
        }
        return [{ type: 'text', text: value }]
      } },
      async execute(args, exec) {
        const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id ?? ''
        const requestedWait = typeof args?.timeout_ms === 'number' && Number.isFinite(args.timeout_ms) && args.timeout_ms > 0
          ? Math.max(30_000, Math.min(90_000, Math.ceil(args.timeout_ms) + 10_000))
          : undefined
        const result = await getBridgeBus().callStudio('/tool', {
          name: tool.name,
          args,
          session_id: sessionId,
          turn_epoch: getTurnEpoch(sessionId),
        }, exec?.signal, requestedWait)
        if (tool.name === 'studio_rewrite_prompt' && Array.isArray(result.images)) {
          const { images, ...reply } = result
          return JSON.stringify({ ...reply, imageBlocks: await chatImages(getService(ctx, 'attachments'), images) })
        }
        return JSON.stringify(result)
      },
    })
  }
}
