import assert from 'node:assert/strict'
import test from 'node:test'
import { getBridgeBus, getSessionTurnEpochs } from '../lib/shared.mjs'
import { STUDIO_TOOLS } from '../lib/tool-schemas.mjs'
import { apply, inject } from '../lib/tools.mjs'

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
    return { ok: true }
  })

  assert.deepEqual(inject, ['tools'])
  apply({ tools: { register: (tool) => registered.set(tool.name, tool) } })
  assert.deepEqual([...registered.keys()], STUDIO_TOOLS.map((tool) => tool.name))
  assert.equal(registered.has('studio_shot_timing'), false)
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
  assert.deepEqual(calls, [
    ['/tool', { name: 'studio_read_workflow', args, session_id: session, turn_epoch: 3 }],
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

test('synced remote tools from bridgeBus take precedence and watch timeout_ms extends RPC timeout', async (t) => {
  const bus = getBridgeBus()
  const prevRemote = bus.remoteTools
  t.after(() => { bus.remoteTools = prevRemote })

  const customTools = [
    {
      name: 'studio_jobs',
      description: 'synced watch tool',
      parameters: { type: 'object', properties: { op: { type: 'string' }, timeout_ms: { type: 'integer' } }, required: ['op'] },
      bridge: { watch_timeout_arg: 'timeout_ms' },
    },
    {
      name: 'studio_plain',
      description: 'plain tool without watch_timeout_arg opt-in',
      parameters: { type: 'object', properties: { timeout_ms: { type: 'integer' } } },
    },
  ]
  assert.equal(bus.setRemoteTools(customTools), true)
  assert.equal(bus.setRemoteTools(structuredClone(customTools)), false, 'unchanged tool schemas must return false')

  const calls = []
  t.mock.method(bus, 'callStudio', async (path, body, _signal, timeoutMs) => {
    calls.push([path, body, timeoutMs])
    return { matched: true }
  })

  const registered = new Map()
  apply({ tools: { register: tool => registered.set(tool.name, tool) } })
  assert.deepEqual([...registered.keys()], ['studio_jobs', 'studio_plain'])
  assert.equal(registered.get('studio_jobs').description, 'synced watch tool')

  await registered.get('studio_jobs').execute({ op: 'watch', timeout_ms: 45_000 }, { agent: { id: 's1' }, callId: 'call-watch-1' })
  await registered.get('studio_plain').execute({ timeout_ms: 45_000 }, { agent: { id: 's1' }, callId: 'call-plain-1' })
  assert.deepEqual(calls, [
    ['/tool', { name: 'studio_jobs', args: { op: 'watch', timeout_ms: 45_000 }, session_id: 's1', turn_epoch: 0, call_id: 'call-watch-1' }, 55_000],
    ['/tool', { name: 'studio_plain', args: { timeout_ms: 45_000 }, session_id: 's1', turn_epoch: 0, call_id: 'call-plain-1' }, undefined],
  ])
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
    assert.equal(registered.has('studio_shot_timing'), false)
  } finally {
    globalThis[BUS_KEY] = prev
  }
})

test('client.js summary label matches package.json version (checked again by the publish workflow)', async () => {
  const { readFileSync } = await import('node:fs')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const labels = [...client.matchAll(/ColabReel 桥接 · ([0-9][0-9A-Za-z.-]*)/g)].map(m => m[1])
  assert.ok(labels.length > 0, 'client.js summary label not found')
  assert.deepEqual([...new Set(labels)], [pkg.version])
})

test('tool.bridge metadata drives timeout/image_blocks/watch_timeout_arg, is stripped before register, and render survives invalid JSON', async (t) => {
  const bus = getBridgeBus()
  const prevRemote = bus.remoteTools
  t.after(() => { bus.remoteTools = prevRemote })

  const customTools = [
    {
      name: 'studio_custom_media',
      description: 'custom image-bearing tool',
      parameters: { type: 'object', properties: { wait_ms: { type: 'integer' } } },
      bridge: { timeout_ms: 42_000, image_blocks: true, watch_timeout_arg: 'wait_ms' },
    },
    {
      name: 'studio_no_watch',
      description: 'custom tool disabling watch_timeout_arg',
      parameters: { type: 'object', properties: { timeout_ms: { type: 'integer' } } },
      bridge: { timeout_ms: 15_000, watch_timeout_arg: false },
    },
  ]
  assert.equal(bus.setRemoteTools(customTools), true)

  const timeouts = []
  const attachment = { attachmentId: 'bridge-cap-img' }
  t.mock.method(bus, 'callStudio', async (_path, body, _signal, timeoutMs) => {
    timeouts.push([body.name, timeoutMs])
    if (body.name === 'studio_custom_media') {
      return { ok: true, images: [{ label: 'Frame', data_b64: 'iVBORw0KGgo=' }] }
    }
    return { ok: true }
  })

  const registered = new Map()
  apply({
    root: { get: (k) => (k === 'attachments' ? { saveImage: async () => attachment } : undefined) },
    tools: { register: (tool) => registered.set(tool.name, tool) },
  })

  // `bridge` metadata must be stripped before ctx.tools.register().
  assert.equal('bridge' in registered.get('studio_custom_media'), false)
  assert.equal('bridge' in registered.get('studio_no_watch'), false)

  // Custom image_blocks unpacks images and watch_timeout_arg extends timeout above base timeout_ms.
  const customTool = registered.get('studio_custom_media')
  const raw = await customTool.execute({ wait_ms: 50_000 }, { agent: { id: 's-cap' } })
  const rendered = customTool.output.render({}, raw)
  assert.equal(rendered.length, 3)
  assert.deepEqual(JSON.parse(rendered[0].text), { ok: true })
  assert.deepEqual(rendered[1], { type: 'text', text: 'Frame' })
  assert.deepEqual(rendered[2], { type: 'image', attachment })

  // Malformed non-JSON output never throws in render().
  assert.deepEqual(customTool.output.render({}, '{not-valid-json'), [{ type: 'text', text: '{not-valid-json' }])

  // watch_timeout_arg: false ignores args.timeout_ms and keeps base timeout_ms.
  await registered.get('studio_no_watch').execute({ timeout_ms: 50_000 }, { agent: { id: 's-cap' } })
  assert.deepEqual(timeouts, [
    ['studio_custom_media', 60_000],
    ['studio_no_watch', 15_000],
  ])
})

test('bundled STUDIO_TOOLS aligns with all 26 ColabReel tools and bridge metadata from SSOT', async () => {
  const { existsSync } = await import('node:fs')
  assert.equal(STUDIO_TOOLS.length, 26)
  const byName = new Map(STUDIO_TOOLS.map((item) => [item.name, item]))

  assert.ok(byName.get('studio_edit_workflow').parameters.properties.operations.items.properties.op.enum.includes('set_description'))
  assert.ok('description' in byName.get('studio_edit_workflow').parameters.properties.operations.items.properties)
  assert.ok(byName.get('studio_get_catalog').parameters.properties.section.enum.includes('all'))
  assert.ok('sections' in byName.get('studio_get_catalog').parameters.properties)
  assert.deepEqual(byName.get('studio_get_catalog').parameters.required, [])
  assert.ok('step_types' in byName.get('studio_list_nodes').parameters.properties)
  assert.ok('detail' in byName.get('studio_list_nodes').parameters.properties)
  assert.ok('description' in byName.get('studio_manage_template').parameters.properties)
  assert.equal(byName.get('studio_edit_media').parameters.properties.end_s.exclusiveMinimum, 0)
  assert.deepEqual(byName.get('studio_rewrite_prompt').bridge, { timeout_ms: 180_000, image_blocks: true })
  assert.deepEqual(byName.get('studio_run_status').bridge, { watch_timeout_arg: 'timeout_ms' })
  assert.deepEqual(byName.get('studio_jobs').bridge, { watch_timeout_arg: 'timeout_ms' })
  assert.equal(existsSync(new URL('../skills', import.meta.url)), false)
})

