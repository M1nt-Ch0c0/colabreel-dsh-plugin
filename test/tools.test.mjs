import assert from 'node:assert/strict'
import test from 'node:test'
import { getBridgeBus, getSessionTurnEpochs } from '../lib/shared.mjs'
import { STUDIO_TOOLS } from '../lib/tool-schemas.mjs'
import { apply, computeShotTiming, inject } from '../lib/tools.mjs'

test('the scoped tool plugin registers and executes Studio tools with only the tools service', async (t) => {
  const registered = new Map()
  const calls = []
  const signal = new AbortController().signal
  const session = 'plugin-tools-test'
  getSessionTurnEpochs().set(session, 3)
  t.after(() => getSessionTurnEpochs().delete(session))
  t.mock.method(getBridgeBus(), 'callStudio', async (path, body, passedSignal) => {
    assert.equal(passedSignal, signal)
    calls.push([path, body])
    if (path === '/context') return { steps: [] }
    return { ok: true }
  })

  assert.deepEqual(inject, ['tools'])
  apply({ tools: { register: (tool) => registered.set(tool.name, tool) } })
  assert.deepEqual([...registered.keys()], [...STUDIO_TOOLS.map((tool) => tool.name), 'studio_shot_timing'])
  const step = registered.get('studio_edit_workflow').parameters.properties.operations.items.properties.step_id
  assert.match('extra_script', new RegExp(step.pattern))
  assert.doesNotMatch('A step label', new RegExp(step.pattern))
  const key = registered.get('studio_generation').parameters.properties.idempotency_key
  assert.match('shot-2.v1:retry', new RegExp(key.pattern))
  assert.doesNotMatch('x'.repeat(97), new RegExp(key.pattern))
  assert.deepEqual(calls, [])

  const exec = { agent: { id: session }, signal }
  const args = { op: 'inspect' }
  const value = await registered.get('studio_read_workflow').execute(args, exec)
  assert.deepEqual(JSON.parse(value), { ok: true })
  assert.equal(await registered.get('studio_shot_timing').execute({}, exec), '还没有启用的视频节点。')
  assert.deepEqual(calls, [
    ['/tool', { name: 'studio_read_workflow', args, session_id: session, turn_epoch: 3 }],
    ['/context', { session_id: session }],
  ])
})

test('a rewrite tool result renders the saved reference image alongside the writing material', async (t) => {
  const registered = new Map()
  const attachment = { attachmentId: 'test-image' }
  const ref = { label: '首帧', data_b64: 'iVBORw0KGgo=' }
  t.mock.method(getBridgeBus(), 'callStudio', async () => ({ plan_id: 'test-plan', tasks: [], images: [ref] }))
  apply({ root: { get: name => name === 'attachments' ? { saveImage: async () => attachment } : null },
    tools: { register: tool => registered.set(tool.name, tool) } })
  const tool = registered.get('studio_rewrite_prompt')
  const args = { instruction: '改写首帧' }
  const value = await tool.execute(args, { agent: { id: 'test' } })
  assert.ok(!value.includes(ref.data_b64))
  const [text, label, image] = tool.output.render(args, value)
  assert.deepEqual(JSON.parse(text.text), { plan_id: 'test-plan', tasks: [] })
  assert.deepEqual(label, { type: 'text', text: '首帧' })
  assert.deepEqual(image, { type: 'image', attachment })
})

test('studio_rewrite_prompt reads attachments via Cordis 4.2 symbol root without accessing ctx.root', async (t) => {
  const registered = new Map()
  const attachment = { attachmentId: 'cordis42-image' }
  const ref = { label: '参考图', data_b64: 'iVBORw0KGgo=' }
  t.mock.method(getBridgeBus(), 'callStudio', async () => ({ plan_id: 'p42', tasks: [], images: [ref] }))
  const root = { get: name => name === 'attachments' ? { saveImage: async () => attachment } : undefined }
  const ctx = new Proxy({
    tools: { register: tool => registered.set(tool.name, tool) },
  }, {
    get(target, prop, receiver) {
      if (prop === Symbol.for('cordis.root')) return root
      if (prop === 'root') throw new Error('cannot get property "root" without inject')
      return Reflect.get(target, prop, receiver)
    },
  })
  apply(ctx)
  const tool = registered.get('studio_rewrite_prompt')
  const value = await tool.execute({ instruction: '改写' }, { agent: { id: 'test42' } })
  const [, label, image] = tool.output.render({ instruction: '改写' }, value)
  assert.deepEqual(label, { type: 'text', text: '参考图' })
  assert.deepEqual(image, { type: 'image', attachment })
})

test('synced remote tools from bridgeBus take precedence, watch timeout_ms extends RPC timeout, and shot timing honors scene_index', async (t) => {
  const bus = getBridgeBus()
  const prevRemote = bus.remoteTools
  t.after(() => { bus.remoteTools = prevRemote })

  const customTools = [
    {
      name: 'studio_jobs',
      description: 'synced watch tool',
      parameters: { type: 'object', properties: { op: { type: 'string' }, timeout_ms: { type: 'integer' } }, required: ['op'] },
    },
  ]
  assert.equal(bus.setRemoteTools(customTools), true)

  const timeouts = []
  t.mock.method(bus, 'callStudio', async (path, _body, _signal, timeoutMs) => {
    timeouts.push([path, timeoutMs])
    if (path === '/context') {
      return {
        selected_step: 'v3',
        steps: [
          { id: 'v3', name: '第 3 段', type: 'video_gen', enabled: true, config: { scene_index: 3, num_frames: 120 } },
        ],
      }
    }
    return { matched: true }
  })

  const registered = new Map()
  apply({ tools: { register: tool => registered.set(tool.name, tool) } })
  assert.deepEqual([...registered.keys()], ['studio_jobs', 'studio_shot_timing'])
  assert.equal(registered.get('studio_jobs').description, 'synced watch tool')

  await registered.get('studio_jobs').execute({ op: 'watch', timeout_ms: 45_000 }, { agent: { id: 's1' } })
  assert.deepEqual(timeouts[0], ['/tool', 55_000])

  const timing = JSON.parse(await registered.get('studio_shot_timing').execute({}, { agent: { id: 's1' } }))
  assert.deepEqual(timing, {
    video_node: '第 3 段',
    shots: 1,
    scene_index: 3,
    frames_per_shot: 120,
    fps: 24,
    seconds_per_shot: 5,
    total_seconds: 5,
  })
})

test('getBridgeBus upgrades a pre-existing legacy global singleton without losing activeClient', () => {
  const BUS_KEY = Symbol.for('colabreel.bridgeBus')
  const prev = globalThis[BUS_KEY]
  const sentinelClient = { connected: true, callStudio: async () => ({ ok: true }) }
  try {
    // Simulate parent plugin version having initialized the singleton without getTools/setRemoteTools.
    globalThis[BUS_KEY] = {
      activeClient: sentinelClient,
      callStudio: (...args) => sentinelClient.callStudio(...args),
      isConnected: () => true,
    }
    const bus = getBridgeBus()
    assert.equal(bus.activeClient, sentinelClient)
    assert.equal(typeof bus.getTools, 'function')
    assert.equal(typeof bus.setRemoteTools, 'function')
    assert.equal(bus.getTools(), null)

    const registered = new Map()
    apply({ tools: { register: tool => registered.set(tool.name, tool) } })
    assert.ok(registered.has('studio_read_context'))
    assert.ok(registered.has('studio_shot_timing'))
  } finally {
    globalThis[BUS_KEY] = prev
  }
})

test('studio_shot_timing aggregates all enabled video_gen nodes across distinct scripts even when one node is selected', async (t) => {
  const registered = new Map()
  t.mock.method(getBridgeBus(), 'callStudio', async (path) => {
    assert.equal(path, '/context')
    return {
      selected_step: 'seg1',
      steps: [
        { id: 'script1', name: '脚本 1', type: 'llm_script', enabled: true, config: { scene_count: 8 } },
        { id: 'seg1', name: 'seg1 · 起链', type: 'video_gen', enabled: true, config: { scenes_from: 'script1', num_frames: 175 } },
        { id: 'script2', name: '脚本 2', type: 'llm_script', enabled: true, config: { scene_count: 8 } },
        { id: 'seg2', name: 'seg2 · 续链', type: 'video_gen', enabled: true, config: { scenes_from: 'script2', num_frames: 175 } },
        { id: 'script3', name: '脚本 3', type: 'llm_script', enabled: true, config: { scene_count: 4 } },
        { id: 'seg3', name: 'seg3 · 已禁用', type: 'video_gen', enabled: false, config: { scenes_from: 'script3', num_frames: 175 } },
      ],
    }
  })

  apply({ tools: { register: tool => registered.set(tool.name, tool) } })
  const timing = JSON.parse(await registered.get('studio_shot_timing').execute({}, { agent: { id: 's-multi' } }))
  assert.deepEqual(timing, {
    video_nodes: [
      {
        step_id: 'seg1',
        video_node: 'seg1 · 起链',
        scenes_from: 'script1',
        shots: 8,
        frames_per_shot: 175,
        seconds_per_shot: 7.29,
        total_seconds: 58.33,
      },
      {
        step_id: 'seg2',
        video_node: 'seg2 · 续链',
        scenes_from: 'script2',
        shots: 8,
        frames_per_shot: 175,
        seconds_per_shot: 7.29,
        total_seconds: 58.33,
      },
    ],
    shots: 16,
    frames_per_shot: 175,
    total_frames: 2800,
    fps: 24,
    seconds_per_shot: 7.29,
    total_seconds: 116.67,
  })
})

test('computeShotTiming sums mixed num_frames, scene_index nodes, and indirect prompts_from/keyframe_from/video_from sources', () => {
  const mixed = JSON.parse(computeShotTiming([
    { id: 's1', name: '脚本 1', type: 'llm_script', enabled: true, config: { scene_count: 4 } },
    { id: 'v1', name: '第 1 段', type: 'video_gen', enabled: true, config: { scenes_from: 's1', num_frames: 124 } },
    {
      id: 'v2',
      name: '第 2 段',
      type: 'video_gen',
      enabled: true,
      config: { scenes_from: 's1', scene_index: 2, auto_chain: { enabled: true }, video_from: 'v1', num_frames: 175 },
    },
    { id: 's2', name: '脚本 2', type: 'llm_script', enabled: true, config: { scene_count: 3 } },
    { id: 'h3_2', name: 'H3 提示词 2', type: 'h3_prompt', enabled: true, config: { scenes_from: 's2' } },
    { id: 'v3', name: '第 3 段', type: 'video_gen', enabled: true, config: { prompts_from: 'h3_2', num_frames: 175 } },
  ]))
  assert.deepEqual(mixed, {
    video_nodes: [
      {
        step_id: 'v1',
        video_node: '第 1 段',
        scenes_from: 's1',
        shots: 4,
        frames_per_shot: 124,
        seconds_per_shot: 5.17,
        total_seconds: 20.67,
      },
      {
        step_id: 'v2',
        video_node: '第 2 段',
        scenes_from: 's1',
        scene_index: 2,
        shots: 1,
        frames_per_shot: 175,
        seconds_per_shot: 7.29,
        total_seconds: 7.29,
      },
      {
        step_id: 'v3',
        video_node: '第 3 段',
        scenes_from: 's2',
        shots: 3,
        frames_per_shot: 175,
        seconds_per_shot: 7.29,
        total_seconds: 21.88,
      },
    ],
    shots: 8,
    total_frames: 1196,
    fps: 24,
    total_seconds: 49.83,
  })
  assert.equal('frames_per_shot' in mixed, false)
  assert.equal('seconds_per_shot' in mixed, false)

  // auto_chain video_from fallback when downstream has no scenes_from, vs scenes_from precedence when present.
  const chainedFallback = JSON.parse(computeShotTiming([
    { id: 's1', type: 'llm_script', enabled: true, config: { scene_count: 4 } },
    { id: 'v1', name: '起链', type: 'video_gen', enabled: true, config: { scenes_from: 's1', num_frames: 120 } },
    { id: 'v2', name: '续链', type: 'video_gen', enabled: true, config: { auto_chain: { enabled: true }, video_from: 'v1', num_frames: 120 } },
  ]))
  assert.equal(chainedFallback.shots, 8)
  assert.equal(chainedFallback.total_seconds, 40)

  const chainedOwnScript = JSON.parse(computeShotTiming([
    { id: 's1', type: 'llm_script', enabled: true, config: { scene_count: 8 } },
    { id: 's2', type: 'llm_script', enabled: true, config: { scene_count: 4 } },
    { id: 'v1', name: '起链', type: 'video_gen', enabled: true, config: { scenes_from: 's1', num_frames: 120 } },
    { id: 'v2', name: '续链', type: 'video_gen', enabled: true, config: { scenes_from: 's2', auto_chain: { enabled: true }, video_from: 'v1', num_frames: 120 } },
  ]))
  assert.equal(chainedOwnScript.shots, 12)
  assert.equal(chainedOwnScript.total_seconds, 60)

  // keyframe_from via image_gen (respects max_scenes cap) and asset_input.
  const fromKeyframes = JSON.parse(computeShotTiming([
    { id: 's1', type: 'llm_script', enabled: true, config: { scene_count: 8 } },
    { id: 'kf', type: 'image_gen', enabled: true, config: { scenes_from: 's1', max_scenes: 6 } },
    { id: 'assets', type: 'asset_input', enabled: true, config: { asset_files: ['a.png', 'b.png'], round_ids: ['001'] } },
    { id: 'v1', name: '生图段', type: 'video_gen', enabled: true, config: { keyframe_from: 'kf', num_frames: 120 } },
    { id: 'v2', name: '素材段', type: 'video_gen', enabled: true, config: { keyframe_from: 'assets', num_frames: 120 } },
  ]))
  assert.equal(fromKeyframes.shots, 9)
  assert.equal(fromKeyframes.total_seconds, 45)
})

test('computeShotTiming refuses to silently under-report when a video_gen node is unwired, cyclic, or invalid', () => {
  // Single node missing storyboard keeps legacy message.
  assert.equal(
    computeShotTiming([{ id: 'v1', name: '视频 1', type: 'video_gen', enabled: true, config: { num_frames: 120 } }]),
    '给视频节点连上分镜，就能算片长。',
  )

  // Inactive video_from (fl2va with auto_chain disabled) does not count as an upstream shot source.
  assert.equal(
    computeShotTiming([
      { id: 's1', type: 'llm_script', enabled: true, config: { scene_count: 4 } },
      { id: 'v1', name: 'seg1 · 起链', type: 'video_gen', enabled: true, config: { scenes_from: 's1', num_frames: 175 } },
      { id: 'v2', name: 'seg2 · 续链', type: 'video_gen', enabled: true, config: { workflow: 'fl2va', auto_chain: { enabled: false }, video_from: 'v1', num_frames: 175 } },
    ]),
    '视频节点「seg2 · 续链」还没有连上分镜，补全连线就能算片长。',
  )

  // Invalid frames or scene_count reports clearly without dropping the broken node.
  assert.equal(
    computeShotTiming([
      { id: 's1', type: 'llm_script', enabled: true, config: { scene_count: 4 } },
      { id: 'v1', name: '视频 1', type: 'video_gen', enabled: true, config: { scenes_from: 's1', num_frames: 0 } },
    ]),
    '镜头数或帧数有误。',
  )
  assert.equal(
    computeShotTiming([
      { id: 's1', type: 'llm_script', enabled: true, config: { scene_count: 8 } },
      { id: 's2', type: 'llm_script', enabled: true, config: { scene_count: 0 } },
      { id: 'v1', name: 'seg1 · 起链', type: 'video_gen', enabled: true, config: { scenes_from: 's1', num_frames: 175 } },
      { id: 'v2', name: 'seg2 · 续链', type: 'video_gen', enabled: true, config: { scenes_from: 's2', num_frames: 175 } },
    ]),
    '视频节点「seg2 · 续链」的镜头数或帧数有误。',
  )

  // Cycle protection on video_from.
  assert.equal(
    computeShotTiming([
      { id: 'v1', name: 'seg1', type: 'video_gen', enabled: true, config: { auto_chain: true, video_from: 'v2', num_frames: 120 } },
      { id: 'v2', name: 'seg2', type: 'video_gen', enabled: true, config: { auto_chain: true, video_from: 'v1', num_frames: 120 } },
    ]),
    '给视频节点连上分镜，就能算片长。',
  )
})
