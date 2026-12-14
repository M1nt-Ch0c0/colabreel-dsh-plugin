import { randomUUID } from 'node:crypto'
import { getService } from './shared.mjs'

const closed = () => Object.assign(new Error('Question is no longer active'), { name: 'UserQuestionError', code: 'ASK_ABORTED' })

/** Answer the DSH waterfall only for turns owned by this bridge. */
export function createQuestionBridge(ctx) {
  const turns = new Map()
  const pending = new Map()
  const off = ctx.on('user-questions/request', async (request, next) => {
    const turn = turns.get(request.agent)
    // Approval and plan-review questions keep their native, specialized UI.
    if (!turn || request.questions.some(question => question.intent)) return next()
    const id = randomUUID()
    const lifetime = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, turn.signal, ...(request.signal ? [request.signal] : [])])
    if (signal.aborted) throw closed()
    let claim
    let abort
    let outcome = 'cancelled'
    let answers
    try {
      // Hold timed tools while the ColabReel answer UI owns the request.
      if (request.wait?.timed) {
        claim = getService(ctx, 'userQuestions')?.attachWait?.(request.agent, request.wait.callId, signal)
        if (!claim || (await claim.next()).done) return next()
      }
      const result = new Promise((resolve, reject) => {
        abort = () => reject(closed())
        signal.addEventListener('abort', abort, { once: true })
        pending.set(id, { turn, questions: request.questions, signal, resolve })
        turn.waiting += 1
        turn.onWaiting(turn.waiting)
        turn.emit({ type: 'question', request_id: id, questions: request.questions.map(question => ({
          id: question.id, question: question.question,
          ...(question.header !== undefined ? { header: question.header } : {}),
          ...(question.detail !== undefined ? { detail: question.detail } : {}),
          options: question.options ?? [], multi_select: question.multiSelect === true,
        })) })
        if (signal.aborted) abort()
      })
      const answer = await result
      outcome = 'answered'
      answers = answer.answers
      return answer
    } finally {
      if (abort) signal.removeEventListener('abort', abort)
      lifetime.abort()
      if (pending.delete(id)) {
        turn.waiting -= 1
        turn.onWaiting(turn.waiting)
        turn.emit({ type: 'question_resolved', request_id: id, outcome, ...(answers ? { answers } : {}) })
      }
      await claim?.return?.()
    }
  }, { prepend: true })

  return {
    bind(agent, sessionId, turnId, emit, signal, onWaiting) {
      const lifetime = new AbortController()
      const turn = { sessionId, turnId, emit, onWaiting, lifetime, signal: AbortSignal.any([signal, lifetime.signal]), waiting: 0 }
      turns.set(agent, turn)
      return () => {
        lifetime.abort()
        if (turns.get(agent) === turn) turns.delete(agent)
      }
    },
    answer(body) {
      const entry = pending.get(body?.request_id)
      if (!entry || entry.accepted || entry.signal.aborted || entry.turn.sessionId !== body.session_id || entry.turn.turnId !== body.turn_id) {
        return { ok: false, status: 409, code: 'question_expired' }
      }
      const answers = validatedAnswers(entry.questions, body.answers)
      if (!answers) return { ok: false, status: 400, code: 'invalid_argument' }
      entry.accepted = true
      entry.resolve({ answers })
      return { ok: true, status: 200, data: { accepted: true } }
    },
    dispose() {
      off?.()
      for (const turn of turns.values()) turn.lifetime.abort()
      turns.clear()
    },
  }
}

function validatedAnswers(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) return null
  const remaining = new Map(questions.map(question => [question.id, question]))
  const result = []
  for (const answer of answers) {
    const question = remaining.get(answer?.id)
    if (!question) return null
    const { id, selected, custom } = answer
    if (!Array.isArray(selected) || (!question.multiSelect && selected.length > 1)) return null
    const options = new Set(question.options?.map(option => option.label))
    if (new Set(selected).size !== selected.length || selected.some(label => !options.has(label))) return null
    if (custom !== undefined && (typeof custom !== 'string' || custom.length > 10000)) return null
    remaining.delete(id)
    result.push({ id, selected: [...selected], ...(custom !== undefined ? { custom } : {}) })
  }
  return result
}
