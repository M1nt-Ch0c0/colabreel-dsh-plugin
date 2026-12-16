// Studio tools registered in the scope of a bridge-created agent.
// Studio tools and shot timing use the reverse WebSocket bridge.
import { getBridgeBus, getService, getTurnEpoch } from './shared.mjs'
import { STUDIO_TOOLS } from './tool-schemas.mjs'
import { chatImages } from './images.mjs'

export const name = 'colabreel-tools'
export const inject = ['tools']

const VIDEO_FPS = 24

function round2(value) {
  return +value.toFixed(2)
}

function isAutoChainEnabled(cfg) {
  const raw = cfg?.auto_chain
  return raw === true || Boolean(raw && typeof raw === 'object' && raw.enabled)
}

function isVideoFromActive(step) {
  const cfg = step?.config
  if (!cfg?.video_from) return false
  if (cfg.workflow === 'ref2va') return true
  return step.type === 'video_gen' && isAutoChainEnabled(cfg)
}

function parseSingleSceneIndex(cfg) {
  const raw = cfg?.scene_index
  if (raw === null || raw === undefined || raw === '') return { present: false }
  if (Number.isSafeInteger(raw) && raw >= 1) return { present: true, valid: true, value: raw }
  return { present: true, valid: false }
}

function resolveStepShots(step, byId, visiting = new Set()) {
  if (!step || visiting.has(step.id)) return { status: 'missing' }
  const cfg = step.config || {}

  if (step.type === 'llm_script') {
    const count = cfg.scene_count
    if (!Number.isSafeInteger(count) || count <= 0) return { status: 'invalid' }
    return { status: 'ok', shots: count, scenesFrom: step.id }
  }

  if (step.type === 'asset_input') {
    const roundIds = Array.isArray(cfg.round_ids) ? cfg.round_ids.filter((r) => String(r ?? '').trim()) : []
    const assetFiles = Array.isArray(cfg.asset_files) ? cfg.asset_files.filter((f) => String(f ?? '').trim()) : []
    const total = roundIds.length + assetFiles.length
    return total > 0 ? { status: 'ok', shots: total } : { status: 'missing' }
  }

  if (step.type === 'video_stitch') {
    return { status: 'ok', shots: 1 }
  }

  const nextVisiting = new Set(visiting)
  nextVisiting.add(step.id)

  if (step.type === 'image_gen') {
    const si = parseSingleSceneIndex(cfg)
    if (si.present) {
      return si.valid ? { status: 'ok', shots: 1 } : { status: 'invalid' }
    }
    if (cfg.scenes_from) {
      const script = byId.get(cfg.scenes_from)
      if (!script || script.type !== 'llm_script') return { status: 'missing' }
      const res = resolveStepShots(script, byId, nextVisiting)
      if (res.status !== 'ok') return res
      const maxScenes = Number.isSafeInteger(cfg.max_scenes) && cfg.max_scenes > 0
        ? Math.min(8, cfg.max_scenes)
        : 6
      return { status: 'ok', shots: Math.min(res.shots, maxScenes), scenesFrom: res.scenesFrom }
    }
    return { status: 'ok', shots: 1 }
  }

  if (step.type === 'h3_prompt' || step.type === 'video_gen') {
    const si = parseSingleSceneIndex(cfg)
    if (si.present) {
      if (!si.valid) return { status: 'invalid' }
      const script = cfg.scenes_from ? byId.get(cfg.scenes_from) : null
      return {
        status: 'ok',
        shots: 1,
        singleScene: true,
        sceneIndex: si.value,
        ...(script?.type === 'llm_script' ? { scenesFrom: script.id } : {}),
      }
    }

    const candidates = []
    let scenesFrom

    const trySource = (sourceId, allowedTypes) => {
      if (!sourceId) return null
      const upstream = byId.get(sourceId)
      if (!upstream || !allowedTypes.includes(upstream.type)) return null
      return resolveStepShots(upstream, byId, nextVisiting)
    }

    const scriptRes = trySource(cfg.scenes_from, ['llm_script'])
    if (scriptRes?.status === 'invalid') return scriptRes
    if (scriptRes?.status === 'ok') {
      candidates.push(scriptRes.shots)
      scenesFrom = scriptRes.scenesFrom
    }

    if (step.type === 'video_gen') {
      const promptRes = trySource(cfg.prompts_from, ['h3_prompt'])
      if (promptRes?.status === 'invalid') return promptRes
      if (promptRes?.status === 'ok') {
        candidates.push(promptRes.shots)
        if (!scenesFrom && promptRes.scenesFrom) scenesFrom = promptRes.scenesFrom
      }
    }

    const kfRes = trySource(cfg.keyframe_from, ['image_gen', 'asset_input'])
    if (kfRes?.status === 'invalid') return kfRes
    if (kfRes?.status === 'ok') {
      candidates.push(kfRes.shots)
      if (!scenesFrom && kfRes.scenesFrom) scenesFrom = kfRes.scenesFrom
    }

    if (candidates.length === 0 && isVideoFromActive(step)) {
      const videoRes = trySource(cfg.video_from, ['video_gen', 'video_stitch'])
      if (videoRes?.status === 'invalid') return videoRes
      if (videoRes?.status === 'ok') {
        candidates.push(videoRes.shots)
        if (!scenesFrom && videoRes.scenesFrom) scenesFrom = videoRes.scenesFrom
      }
    }

    if (candidates.length === 0) return { status: 'missing' }
    return {
      status: 'ok',
      shots: Math.max(...candidates),
      ...(scenesFrom ? { scenesFrom } : {}),
    }
  }

  return { status: 'missing' }
}

export function computeShotTiming(steps) {
  const enabled = (steps || []).filter((s) => s?.enabled)
  const videos = enabled.filter((s) => s.type === 'video_gen')
  if (videos.length === 0) return '还没有启用的视频节点。'

  const byId = new Map(enabled.map((s) => [s.id, s]))
  const entries = []
  const missingNodes = []
  const invalidNodes = []

  for (const video of videos) {
    const res = resolveStepShots(video, byId)
    const frames = video.config?.num_frames
    const validFrames = Number.isSafeInteger(frames) && frames > 0

    if (res.status === 'missing') {
      missingNodes.push(video)
      continue
    }
    if (res.status === 'invalid' || !validFrames) {
      invalidNodes.push(video)
      continue
    }

    entries.push({
      step_id: video.id,
      video_node: video.name || video.id,
      ...(res.scenesFrom ? { scenes_from: res.scenesFrom } : {}),
      ...(res.singleScene ? { scene_index: res.sceneIndex } : {}),
      shots: res.shots,
      frames_per_shot: frames,
      seconds_per_shot: round2(frames / VIDEO_FPS),
      total_seconds: round2((res.shots * frames) / VIDEO_FPS),
    })
  }

  if (invalidNodes.length > 0) {
    if (videos.length === 1) return '镜头数或帧数有误。'
    const names = invalidNodes.map((v) => v.name || v.id).join('、')
    return `视频节点「${names}」的镜头数或帧数有误。`
  }

  if (missingNodes.length > 0) {
    if (videos.length === 1 || missingNodes.length === videos.length) {
      return '给视频节点连上分镜，就能算片长。'
    }
    const names = missingNodes.map((v) => v.name || v.id).join('、')
    return `视频节点「${names}」还没有连上分镜，补全连线就能算片长。`
  }

  if (entries.length === 1) {
    const [only] = entries
    return JSON.stringify({
      video_node: only.video_node,
      shots: only.shots,
      ...(only.scene_index !== undefined ? { scene_index: only.scene_index } : {}),
      frames_per_shot: only.frames_per_shot,
      fps: VIDEO_FPS,
      seconds_per_shot: only.seconds_per_shot,
      total_seconds: only.total_seconds,
    })
  }

  const totalShots = entries.reduce((sum, item) => sum + item.shots, 0)
  const totalFrames = entries.reduce((sum, item) => sum + item.shots * item.frames_per_shot, 0)
  const firstFrames = entries[0].frames_per_shot
  const uniformFrames = entries.every((item) => item.frames_per_shot === firstFrames)

  return JSON.stringify({
    video_nodes: entries,
    shots: totalShots,
    ...(uniformFrames ? { frames_per_shot: firstFrames } : {}),
    total_frames: totalFrames,
    fps: VIDEO_FPS,
    ...(uniformFrames ? { seconds_per_shot: round2(firstFrames / VIDEO_FPS) } : {}),
    total_seconds: round2(totalFrames / VIDEO_FPS),
  })
}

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
    description: '汇总当前工作流所有已启用视频节点的分镜数（或节点指定的 scene_index）与帧数，按 24 fps 计算单镜与总片长。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(_args, exec) {
      const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id ?? ''
      const { steps } = await getBridgeBus().callStudio('/context', { session_id: sessionId }, exec?.signal)
      return computeShotTiming(steps)
    },
  })
}
