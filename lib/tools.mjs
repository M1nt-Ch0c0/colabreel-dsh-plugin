// Studio tools registered in the scope of a bridge-created agent.
// Studio tools and shot timing use the reverse WebSocket bridge.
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

  ctx.tools.register({
    name: 'studio_shot_timing',
    description: '按当前分镜数（或节点指定的 scene_index）、视频节点的帧数和 24 fps 计算片长。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(_args, exec) {
      const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id ?? ''
      const { steps, selected_step } = await getBridgeBus().callStudio('/context', { session_id: sessionId }, exec?.signal)
      const enabled = (steps || []).filter((s) => s.enabled)
      const selected = enabled.find((s) => s.id === selected_step)
      const videos = enabled.filter((s) => s.type === 'video_gen')
      const video = selected?.type === 'video_gen'
        ? selected
        : videos.find((s) => s.config?.scenes_from === selected_step) || videos[0]
      if (!video) return '还没有启用的视频节点。'
      const frames = video.config?.num_frames
      const sceneIndex = video.config?.scene_index
      const singleScene = Number.isSafeInteger(sceneIndex) && sceneIndex >= 1
      let count
      if (singleScene) {
        count = 1
      } else {
        const script = enabled.find((s) => s.type === 'llm_script' && s.id === video.config?.scenes_from)
        if (!script) return '给视频节点连上分镜，就能算片长。'
        count = script.config?.scene_count
      }
      if (!Number.isSafeInteger(count) || !Number.isSafeInteger(frames) || count <= 0 || frames <= 0) {
        return '镜头数或帧数有误。'
      }
      return JSON.stringify({
        video_node: video.name,
        shots: count,
        ...(singleScene ? { scene_index: sceneIndex } : {}),
        frames_per_shot: frames,
        fps: 24,
        seconds_per_shot: +(frames / 24).toFixed(2),
        total_seconds: +(count * frames / 24).toFixed(2),
      })
    },
  })
}
