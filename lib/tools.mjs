// Scoped plugin mounted inside the `colabreel` preset.
// Registers Studio tools, studio_shot_timing, and live per-step purge reinforcement over the reverse WebSocket bus.
import { getBridgeBus, getTurnEpoch } from './shared.mjs'
import { STUDIO_TOOLS } from './tool-schemas.mjs'

export const name = 'colabreel-tools'
export const inject = ['tools', 'systemPrompt']

const SECTION = 'studio:purge'
const ORDER = -50000

async function postToStudio(path, body, signal) {
  return await getBridgeBus().callStudio(path, body, signal)
}

async function fetchReinforcement(signal) {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2000)
    timer.unref?.()
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    try {
      const value = await postToStudio('/prompt', {}, combined)
      return typeof value?.text === 'string' ? value.text : ''
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return ''
  }
}

export function apply(ctx, config = {}) {
  const tools = Array.isArray(config.tools) && config.tools.length > 0 ? config.tools : STUDIO_TOOLS
  for (const tool of tools) {
    ctx.tools.register({
      ...tool,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args, exec) {
        const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id ?? ''
        const result = await postToStudio('/tool', {
          name: tool.name,
          args,
          session_id: sessionId,
          turn_epoch: getTurnEpoch(sessionId),
        }, exec?.signal)
        return JSON.stringify(result)
      },
    })
  }

  ctx.tools.register({
    name: 'studio_shot_timing',
    description: '按当前分镜数、视频节点的帧数和 24 fps 计算片长。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(_args, exec) {
      const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id ?? ''
      const { steps, selected_step } = await postToStudio('/context', { session_id: sessionId }, exec?.signal)
      const enabled = (steps || []).filter((s) => s.enabled)
      const selected = enabled.find((s) => s.id === selected_step)
      const videos = enabled.filter((s) => s.type === 'video_gen')
      const video = selected?.type === 'video_gen'
        ? selected
        : videos.find((s) => s.config?.scenes_from === selected_step) || videos[0]
      if (!video) return '还没有启用的视频节点。'
      const script = enabled.find((s) => s.type === 'llm_script' && s.id === video.config?.scenes_from)
      if (!script) return '给视频节点连上分镜，就能算片长。'
      const count = script.config?.scene_count
      const frames = video.config?.num_frames
      if (!Number.isSafeInteger(count) || !Number.isSafeInteger(frames) || count <= 0 || frames <= 0) {
        return '镜头数或帧数有误。'
      }
      return JSON.stringify({
        video_node: video.name,
        shots: count,
        frames_per_shot: frames,
        fps: 24,
        seconds_per_shot: +(frames / 24).toFixed(2),
        total_seconds: +(count * frames / 24).toFixed(2),
      })
    },
  })

  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const result = await next()
    const text = await fetchReinforcement(context?.signal)
    if (!text) return result
    const existing = result.sections.find((section) => section.name === SECTION)
    if (existing) existing.text = text
    else result.sections.push({ name: SECTION, order: ORDER, text })
    return result
  }, { prepend: true })
}
