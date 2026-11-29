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
    if (path === '/context') return { steps: [] }
    return { ok: true }
  })

  assert.deepEqual(inject, ['tools'])
  apply({ tools: { register: (tool) => registered.set(tool.name, tool) } })
  assert.deepEqual([...registered.keys()], [...STUDIO_TOOLS.map((tool) => tool.name), 'studio_shot_timing'])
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
