// Only the host may decide *which* turn consumed a queued prompt. Until
// agent/inbox/claimed, none of this request's context is visible to a model.
import { randomUUID } from 'node:crypto'

const REQUEST_PREFIX = 'colabreel:turn:'

export function requestIdFor(turnId) {
  return REQUEST_PREFIX + turnId
}

export function turnIdFrom(requestId) {
  return requestId?.startsWith(REQUEST_PREFIX) ? requestId.slice(REQUEST_PREFIX.length) : null
}

export function promptContent(body) {
  const cmd = body.command
  if (!cmd?.name) return body.message
  const line = '/' + cmd.name.replace(/^\/+/, '') + (cmd.args ? ' ' + cmd.args : '')
  return body.message?.trimStart().startsWith('/') ? body.message : line
}

/** DSH's context provider reads stage; the pre-step waterfall appends the
 * one-off material only to the exact message batch admitted by the host. */
export function turnContext(body, sessionState) {
  const prior = sessionState === 'new' ? body.history : body.local_history
  const sections = []
  if (Array.isArray(prior) && prior.length) {
    sections.push({ name: 'colabreel:history', text: JSON.stringify(prior) })
  }
  if (body.turn_instructions) {
    sections.push({ name: 'colabreel:instructions', text: body.turn_instructions })
  }
  return {
    stage: typeof body.context_note === 'string' ? body.context_note : '',
    extra: sections.length ? {
      id: randomUUID(),
      role: 'user',
      source: { kind: 'colabreel', form: 'snapshot', sections },
      content: [{ type: 'text', text: sections.map(s => s.name + '\n' + s.text).join('\n\n') }],
    } : null,
  }
}
