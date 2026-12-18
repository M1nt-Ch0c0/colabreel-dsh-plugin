import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createQuestionBridge } from '../lib/questions.mjs'

const batch = [
  { id: 'style', question: '选择风格', options: [{ label: '写实' }, { label: '动画' }] },
  { id: 'details', question: '选择元素', multiSelect: true, options: [{ label: '雨' }, { label: '夜景' }] },
  { id: 'note', question: '补充说明' },
]

function context() {
  const listeners = new Map()
  const services = new Map()
  const ctx = {
    root: { get: name => services.get(name) },
    on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name) },
  }
  return { ctx, services, listeners }
}

test('question bridge routes only its live agent, emits host_approval for intent questions, and validates complete answer batches', async () => {
  const { ctx, listeners } = context()
  const bridge = createQuestionBridge(ctx)
  const agent = { id: 's1' }
  const ac = new AbortController()
  const events = []
  const waiting = []
  const unbind = bridge.bind(agent, 's1', 't1', ev => events.push(ev), ac.signal, n => waiting.push(n))
  const ask = listeners.get('user-questions/request')
  assert.equal(await ask({ agent: {}, questions: batch }, () => 'native'), 'native')
  assert.equal(events.length, 0)

  // Intent question delegates to native DSH UI while pausing timers and emitting host_approval.
  assert.equal(
    await ask({ agent, questions: [{ id: 'p1', question: 'Approve bash?', intent: { kind: 'approval' } }] }, () => 'native'),
    'native',
  )
  assert.deepEqual(events.slice(0, 2), [
    { type: 'host_approval', state: 'waiting', kind: 'approval', summary: 'Approve bash?' },
    { type: 'host_approval', state: 'resolved', kind: 'approval', summary: 'Approve bash?' },
  ])

  const pending = ask({ agent, questions: batch }, () => assert.fail('owned request delegated'))
  const frame = events[2]
  assert.equal(frame.type, 'question')
  assert.equal(frame.questions[1].multi_select, true)
  const body = { session_id: 's1', turn_id: 't1', request_id: frame.request_id, answers: [
    { id: 'style', selected: ['写实'], custom: '胶片质感' },
    { id: 'details', selected: ['雨', '夜景'] },
    { id: 'note', selected: [] },
  ] }
  assert.equal(bridge.answer({ ...body, session_id: 's2' }).code, 'question_expired')
  assert.equal(bridge.answer({ ...body, turn_id: 't2' }).code, 'question_expired')
  assert.equal(bridge.answer({ ...body, answers: [] }).code, 'invalid_argument')
  assert.equal(bridge.answer({ ...body, answers: [null, null, null] }).code, 'invalid_argument')
  assert.equal(bridge.answer({ ...body, answers: [{ id: 'style', selected: ['未知'] }, ...body.answers.slice(1)] }).code, 'invalid_argument')
  assert.equal(bridge.answer({ ...body, answers: [{ id: 'style', selected: ['写实', '动画'] }, ...body.answers.slice(1)] }).code, 'invalid_argument')
  assert.equal(bridge.answer(body).data.accepted, true)
  assert.equal(bridge.answer(body).code, 'question_expired')
  assert.deepEqual(await pending, { answers: body.answers })
  assert.deepEqual(waiting, [1, 0, 1, 0])
  assert.equal(events.at(-1).outcome, 'answered')
  unbind()
  bridge.dispose()
})

test('timed question claims release on answer and cancellation removes stale requests', async () => {
  const { ctx, listeners, services } = context()
  let released = false
  services.set('userQuestions', { async *attachWait(_agent, _callId, signal) {
    try {
      yield { remainingMs: 50 }
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    } finally { released = true }
  } })
  const bridge = createQuestionBridge(ctx)
  const agent = { id: 's1' }
  const ac = new AbortController()
  const events = []
  bridge.bind(agent, 's1', 't1', ev => events.push(ev), ac.signal, () => {})
  const pending = listeners.get('user-questions/request')({ agent, questions: batch, wait: { timed: true, callId: 'c1' } }, () => {})
  await delay(5)
  const rejection = assert.rejects(pending, { code: 'ASK_ABORTED' })
  ac.abort()
  await rejection
  assert.equal(released, true)
  assert.equal(events.at(-1).outcome, 'cancelled')
  assert.equal(bridge.answer({ session_id: 's1', turn_id: 't1', request_id: events[0].request_id }).code, 'question_expired')
  bridge.dispose()
})

test('question bridge reads userQuestions via Cordis 4.2 symbol root without accessing ctx.root', async () => {
  const listeners = new Map()
  let attached = false
  const root = {
    get: name => name === 'userQuestions' ? { async *attachWait() { attached = true; yield { remainingMs: 50 } } } : undefined,
  }
  const ctx = new Proxy({
    on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name) },
  }, {
    get(target, prop, receiver) {
      if (prop === Symbol.for('cordis.root')) return root
      if (prop === 'root') throw new Error('cannot get property "root" without inject')
      return Reflect.get(target, prop, receiver)
    },
  })
  const bridge = createQuestionBridge(ctx)
  const agent = { id: 's42' }
  const ac = new AbortController()
  const events = []
  bridge.bind(agent, 's42', 't42', ev => events.push(ev), ac.signal, () => {})
  const pending = listeners.get('user-questions/request')({ agent, questions: [batch[0]], wait: { timed: true, callId: 'c42' } }, () => {})
  await delay(5)
  assert.equal(attached, true)
  assert.equal(bridge.answer({
    session_id: 's42', turn_id: 't42', request_id: events[0].request_id, answers: [{ id: 'style', selected: ['写实'] }],
  }).ok, true)
  await pending
  bridge.dispose()
})

test('plan-review intent pauses turn timers until next() resolves and unbind synchronously flushes pending question_resolved without duplicates', async () => {
  const { ctx, listeners } = context()
  const bridge = createQuestionBridge(ctx)
  const agent = { id: 's-intent' }
  const ac = new AbortController()
  const events = []
  const waiting = []
  const unbind = bridge.bind(agent, 's-intent', 't-intent', ev => events.push(ev), ac.signal, n => waiting.push(n))
  const ask = listeners.get('user-questions/request')

  const gate = Promise.withResolvers()
  const reviewP = ask(
    { agent, questions: [{ id: 'plan', question: 'Review execution plan', intent: { kind: 'plan-review', approve: 'Approve' } }] },
    () => gate.promise,
  )
  assert.deepEqual(events[0], { type: 'host_approval', state: 'waiting', kind: 'plan-review', summary: 'Review execution plan' })
  assert.deepEqual(waiting, [1])
  gate.resolve({ answers: [{ id: 'plan', selected: ['Approve'] }] })
  await reviewP
  assert.deepEqual(events[1], { type: 'host_approval', state: 'resolved', kind: 'plan-review', summary: 'Review execution plan' })
  assert.deepEqual(waiting, [1, 0])

  // Open a normal question, then call unbind() synchronously (simulating graceTimer exit).
  const openP = ask({ agent, questions: [batch[0]] }, () => {})
  const qEvent = events.find(e => e.type === 'question')
  assert.ok(qEvent)
  unbind()
  // question_resolved must already be emitted synchronously before awaiting openP rejection.
  const resolvedNow = events.filter(e => e.type === 'question_resolved')
  assert.equal(resolvedNow.length, 1)
  assert.equal(resolvedNow[0].request_id, qEvent.request_id)
  assert.equal(resolvedNow[0].outcome, 'cancelled')
  await assert.rejects(openP, { code: 'ASK_ABORTED' })
  // No duplicate question_resolved after the rejected promise settles.
  assert.equal(events.filter(e => e.type === 'question_resolved').length, 1)
  bridge.dispose()
})
