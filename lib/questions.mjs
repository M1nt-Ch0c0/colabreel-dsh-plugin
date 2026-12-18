import { randomUUID } from 'node:crypto'
import { getService } from './shared.mjs'

const closed = () => Object.assign(new Error('Question is no longer active'), { name: 'UserQuestionError', code: 'ASK_ABORTED' })

/** Answer the DSH waterfall only for turns owned by this bridge. */
export function createQuestionBridge(ctx) {
  const turnStacks = new Map()
  const pending = new Map()
  const activeTurnFor = (agent) => {
    const stack = turnStacks.get(agent)
    return stack && stack.length > 0 ? stack[stack.length - 1] : undefined
  }
  const off = ctx.on('user-questions/request', async (request, next) => {
    const turn = activeTurnFor(request.agent)
    if (!turn) return next()
    // Approval and plan-review questions keep their native DSH UI, but we pause turn timers
    // and inform ColabReel so the web UI shows a clear waiting-for-host-approval banner.
    const intentQuestion = Array.isArray(request.questions)
      ? request.questions.find(question => question?.intent)
      : null
    if (intentQuestion) {
      const approvalKey = randomUUID()
      const kind = String(intentQuestion.intent?.kind || 'approval')
      const summary = String(
        intentQuestion.intent?.display?.question
        || intentQuestion.question
        || intentQuestion.header
        || intentQuestion.intent?.subject?.name
        || '',
      ).trim()
      turn.pendingApprovals.set(approvalKey, { kind, summary })
      turn.waiting += 1
      turn.onWaiting(turn.waiting)
      turn.emit({
        type: 'host_approval',
        state: 'waiting',
        kind,
        ...(summary ? { summary } : {}),
      })
      try {
        return await next()
      } finally {
        if (turn.pendingApprovals.delete(approvalKey)) {
          turn.waiting = Math.max(0, turn.waiting - 1)
          turn.onWaiting(turn.waiting)
          turn.emit({
            type: 'host_approval',
            state: 'resolved',
            kind,
            ...(summary ? { summary } : {}),
          })
        }
      }
    }
    const shouldIntercept = typeof turn.interceptQuestions === 'function'
      ? Boolean(turn.interceptQuestions())
      : Boolean(turn.interceptQuestions)
    if (!shouldIntercept) return next()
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
        pending.set(id, { turn, lifetime, questions: request.questions, signal, resolve, accepted: false, answers: undefined })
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
        turn.waiting = Math.max(0, turn.waiting - 1)
        turn.onWaiting(turn.waiting)
        turn.emit({ type: 'question_resolved', request_id: id, outcome, ...(answers ? { answers } : {}) })
      }
      await claim?.return?.()
    }
  }, { prepend: true })

  function flushTurn(turn) {
    for (const [id, entry] of [...pending.entries()]) {
      if (entry.turn !== turn) continue
      if (pending.delete(id)) {
        turn.waiting = Math.max(0, turn.waiting - 1)
        turn.onWaiting(turn.waiting)
        const outcome = entry.accepted ? 'answered' : 'cancelled'
        turn.emit({
          type: 'question_resolved',
          request_id: id,
          outcome,
          ...(entry.accepted && entry.answers ? { answers: entry.answers } : {}),
        })
      }
      entry.lifetime?.abort()
    }
    for (const [approvalKey, info] of [...turn.pendingApprovals.entries()]) {
      if (turn.pendingApprovals.delete(approvalKey)) {
        turn.waiting = Math.max(0, turn.waiting - 1)
        turn.onWaiting(turn.waiting)
        turn.emit({
          type: 'host_approval',
          state: 'resolved',
          kind: info.kind,
          ...(info.summary ? { summary: info.summary } : {}),
        })
      }
    }
  }

  return {
    bind(agent, sessionId, turnId, emit, signal, onWaiting, { interceptQuestions = true } = {}) {
      const lifetime = new AbortController()
      const turn = {
        sessionId,
        turnId,
        emit,
        onWaiting,
        lifetime,
        signal: AbortSignal.any([signal, lifetime.signal]),
        waiting: 0,
        interceptQuestions,
        pendingApprovals: new Map(),
      }
      let stack = turnStacks.get(agent)
      if (!stack) {
        stack = []
        turnStacks.set(agent, stack)
      }
      stack.push(turn)
      let unbound = false
      return () => {
        if (unbound) return
        unbound = true
        flushTurn(turn)
        lifetime.abort()
        const currentStack = turnStacks.get(agent)
        if (currentStack) {
          const idx = currentStack.lastIndexOf(turn)
          if (idx >= 0) currentStack.splice(idx, 1)
          if (currentStack.length === 0) turnStacks.delete(agent)
        }
      }
    },
    abortTurn(sessionId, turnId = null) {
      let aborted = 0
      for (const [id, entry] of [...pending.entries()]) {
        if (entry.accepted) continue
        if (entry.turn.sessionId !== sessionId) continue
        if (turnId !== null && turnId !== undefined && entry.turn.turnId !== turnId) continue
        if (pending.delete(id)) {
          entry.turn.waiting = Math.max(0, entry.turn.waiting - 1)
          entry.turn.onWaiting(entry.turn.waiting)
          entry.turn.emit({
            type: 'question_resolved',
            request_id: id,
            outcome: 'cancelled',
          })
        }
        entry.lifetime?.abort()
        aborted += 1
      }
      return aborted
    },
    answer(body) {
      const entry = pending.get(body?.request_id)
      if (!entry || entry.accepted || entry.signal.aborted || entry.turn.sessionId !== body.session_id || entry.turn.turnId !== body.turn_id) {
        return { ok: false, status: 409, code: 'question_expired' }
      }
      const answers = validatedAnswers(entry.questions, body.answers)
      if (!answers) return { ok: false, status: 400, code: 'invalid_argument' }
      entry.accepted = true
      entry.answers = answers
      entry.resolve({ answers })
      return { ok: true, status: 200, data: { accepted: true } }
    },
    dispose() {
      off?.()
      for (const stack of turnStacks.values()) {
        for (const turn of stack) {
          flushTurn(turn)
          turn.lifetime.abort()
        }
      }
      turnStacks.clear()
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
