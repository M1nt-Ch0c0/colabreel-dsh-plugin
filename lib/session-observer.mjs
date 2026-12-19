// Unified DSH stream/session event translator and permanent root SessionObserver.
// Projects autonomous `/goal` continuations, DSH Desktop/Web turns, and standalone host commands
// on bridge-owned sessions to ColabReel over `host_turn` frames with zero duplicate mapping logic.
import { randomBytes, randomUUID } from 'node:crypto'
import { getService } from './shared.mjs'

const SYNTHETIC_USER_SOURCE_KINDS = new Set([
  'runtime-context',
  'compact-checkpoint',
  'skill-catalog',
  'skill-invocation',
  'tool-goal',
  'user-approval',
  'user-question-reply',
  'todo-reminder',
  'model-selection',
  'colabreel-history',
  'colabreel-instructions',
])

const SYNTHETIC_USER_SOURCE_FORMS = new Set([
  'instructions',
  'catalog',
  'snapshot',
  'notice',
  'relay',
  'recall',
])

const STUDIO_RPC_ID_RE = /^(?:[a-f0-9]{32}|turn_\d+)$/
const DATA_IMAGE_PREFIX_RE = /data:image\//i
const DATA_IMAGE_URI_GLOBAL_RE = /data:image\/[a-z0-9.+-]+(?:;[a-z0-9=+-]+)*;base64,[A-Za-z0-9+/=\s]*/gi
const LEGACY_PRIOR_PREFIX = '本编辑器先前的对话记录：\n'
const LEGACY_PRIOR_MARKER = '\n用户当前请求：\n'

const MAX_SYNC_TURNS_DEFAULT = 30
const MAX_SYNC_TURNS_LIMIT = 60
const MAX_SYNC_RESPONSE_BYTES = 512 * 1024
const MAX_USER_CHARS = 4000
const MAX_ANSWER_CHARS = 32000
const MAX_BLOCKS_PER_TURN = 64
const MAX_TOOLS_PER_TURN = 64
const MAX_BLOCK_TEXT_CHARS = 16000
const MAX_BLOCK_THINKING_CHARS = 8000
const MAX_BLOCK_ID_CHARS = 120
const MAX_SUMMARY_CHARS = 240
const MAX_PLAN_ITEMS = 64
const MAX_PLAN_CONTENT_CHARS = 300
const MAX_PLAN_STATUS_CHARS = 32
const MAX_PLAN_ID_CHARS = 64

export function buildDshProvenance({ dshCreatedAt, dshStartSeq, dshEndSeq, dshTurn } = {}) {
  return {
    ...(Number.isSafeInteger(dshCreatedAt) && dshCreatedAt >= 0 ? { dsh_created_at: dshCreatedAt } : {}),
    ...(Number.isSafeInteger(dshStartSeq) && dshStartSeq >= 0 ? { dsh_start_seq: dshStartSeq } : {}),
    ...(Number.isSafeInteger(dshEndSeq) && dshEndSeq >= 0 ? { dsh_end_seq: dshEndSeq } : {}),
    ...(Number.isSafeInteger(dshTurn) ? { dsh_turn: dshTurn } : {}),
  }
}

function truncateText(value, maxChars) {
  const str = String(value ?? '')
  if (str.length <= maxChars) return str
  return str.slice(0, maxChars)
}

function scrubInlineBase64Images(value) {
  const str = String(value ?? '')
  if (!DATA_IMAGE_PREFIX_RE.test(str)) return str
  return str
    .replace(DATA_IMAGE_URI_GLOBAL_RE, '[image]')
    .replace(/data:image\/[^\s"'}\]]*/gi, '[image]')
}

function parseToolArgs(raw) {
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { return null }
  }
  return raw ?? null
}

function extractToolOp(args) {
  if (args && typeof args === 'object' && !Array.isArray(args) && typeof args.op === 'string') {
    return args.op
  }
  return undefined
}

export function isSyntheticUserMessageSource(source) {
  if (!source || typeof source !== 'object') return false
  if (typeof source.kind === 'string' && SYNTHETIC_USER_SOURCE_KINDS.has(source.kind)) return true
  if (typeof source.form === 'string' && SYNTHETIC_USER_SOURCE_FORMS.has(source.form)) return true
  return false
}

export function extractTextContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part) => part?.type === 'text').map((part) => String(part.text || '')).join('')
}

export function extractReasoningBlocks(content) {
  if (!Array.isArray(content)) return []
  const blocks = []
  for (let i = 0; i < content.length; i += 1) {
    const part = content[i]
    if (!part || typeof part !== 'object') continue
    if (part.type === 'reasoning' || part.type === 'thinking') {
      const text = typeof part.text === 'string'
        ? part.text
        : (typeof part.thinking === 'string' ? part.thinking : '')
      if (text) blocks.push({ index: i, text })
    }
  }
  return blocks
}

export function summarizeToolOutput(rawText) {
  const trimmed = String(rawText || '').trim()
  if (!trimmed || /^data:image\//i.test(trimmed)) return ''
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const key of ['summary', 'message', 'status']) {
        if (typeof parsed[key] === 'string' && parsed[key].trim()) {
          const val = parsed[key].trim()
          if (/^data:image\//i.test(val)) continue
          const cleaned = scrubInlineBase64Images(val).trim()
          if (cleaned && cleaned !== '[image]') {
            return cleaned.slice(0, MAX_SUMMARY_CHARS)
          }
        }
      }
    }
  } catch { /* non-JSON output */ }
  const cleaned = scrubInlineBase64Images(trimmed).trim()
  if (!cleaned || cleaned === '[image]') return ''
  return cleaned.length > MAX_SUMMARY_CHARS ? `${cleaned.slice(0, MAX_SUMMARY_CHARS - 3)}...` : cleaned
}

function hasStudioPromptSignature(input, rpcId) {
  return Boolean(
    (rpcId && STUDIO_RPC_ID_RE.test(rpcId))
    || input.startsWith('[当前界面上下文] ')
    || input.startsWith('<skill_content name="colabreel-workbench">')
    || input.startsWith(LEGACY_PRIOR_PREFIX),
  )
}

export function stripStudioPromptWrapper(rawText, source = null) {
  const input = String(rawText || '')
  const rpcId = typeof source?.rpcId === 'string' ? source.rpcId.trim() : ''
  if (!hasStudioPromptSignature(input, rpcId)) {
    return { text: input.trim(), command: null, isStudio: false }
  }

  let text = input
  let isPromptWriting = false

  if (text.startsWith('[当前界面上下文] ')) {
    const firstBreak = text.indexOf('\n\n')
    const openSkillTag = '<skill_content name="colabreel-workbench">'
    const closeSkillTag = '</skill_content>'
    const openSkillIdx = text.indexOf(openSkillTag)
    const closeSkillIdx = openSkillIdx >= 0 ? text.indexOf(closeSkillTag, openSkillIdx) : -1
    const headerEnd = openSkillIdx >= 0 && (firstBreak < 0 || openSkillIdx < firstBreak)
      ? openSkillIdx
      : (firstBreak >= 0 ? firstBreak : text.length)
    if (text.slice(0, headerEnd).includes('当前是提示词写作回合')) {
      isPromptWriting = true
    }
    if (openSkillIdx >= 0 && closeSkillIdx >= 0) {
      text = text.slice(closeSkillIdx + closeSkillTag.length).replace(/^\r?\n+/, '')
    } else if (firstBreak >= 0) {
      text = text.slice(firstBreak + 2)
    } else {
      text = ''
    }
  } else if (text.startsWith('<skill_content name="colabreel-workbench">')) {
    const closeTag = '</skill_content>'
    const closeIdx = text.indexOf(closeTag)
    if (closeIdx >= 0) {
      text = text.slice(closeIdx + closeTag.length).replace(/^\r?\n+/, '')
    }
  }

  if (text.startsWith(LEGACY_PRIOR_PREFIX)) {
    const markerIdx = text.indexOf(LEGACY_PRIOR_MARKER, LEGACY_PRIOR_PREFIX.length)
    if (markerIdx >= 0) {
      text = text.slice(markerIdx + LEGACY_PRIOR_MARKER.length)
    }
  }

  let command = null
  const skillWithArgs = text.match(/(?:^|\n\n)请使用技能 ([a-z0-9][a-z0-9_-]*) 处理以下请求：\n([\s\S]*)$/)
  if (skillWithArgs) {
    const name = skillWithArgs[1]
    const args = skillWithArgs[2].trim()
    command = { name, args, source: 'skill' }
    text = args ? `/${name} ${args}` : `/${name}`
  } else {
    const skillNoArgs = text.match(/(?:^|\n\n)请按技能 ([a-z0-9][a-z0-9_-]*) 执行。\s*$/)
    if (skillNoArgs) {
      const name = skillNoArgs[1]
      command = { name, args: '', source: 'skill' }
      text = `/${name}`
    }
  }

  if (isPromptWriting) {
    const guideMarker = '\n\n写作要求\n'
    const guideIdx = text.indexOf(guideMarker)
    if (guideIdx >= 0) {
      text = text.slice(0, guideIdx)
    }
  }

  return { text: text.trim(), command, isStudio: true }
}

export function classifyUserMessage(ev, { stripStudioPrefix = false } = {}) {
  if (!ev || ev.type !== 'user/message') return null
  if (ev.surfaceOp && ev.surfaceOp !== 'append') return null
  const data = ev.data || {}
  const msg = (data.role === 'user' || data.source !== undefined || data.content !== undefined)
    ? data
    : (data.message || {})
  const source = msg.source
  if (isSyntheticUserMessageSource(source)) return null
  const rpcId = typeof source?.rpcId === 'string' && source.rpcId.trim() ? source.rpcId.trim() : null
  if (source?.kind === 'goal') {
    return { origin: 'goal', user: '继续执行目标', rpcId, sourceKind: 'goal' }
  }
  if (source?.kind === 'retry') {
    return { origin: 'retry', user: '继续生成', rpcId, sourceKind: 'retry' }
  }
  if (!source || source?.kind === 'user') {
    const rawContent = msg.content
    const rawText = extractTextContent(rawContent)
    const hasImageBlock = Array.isArray(rawContent) && rawContent.some((b) => b?.type === 'image')
    const stripped = stripStudioPrefix
      ? stripStudioPromptWrapper(rawText, source)
      : {
          text: rawText.trim(),
          command: null,
          isStudio: hasStudioPromptSignature(rawText, rpcId),
        }
    return {
      origin: stripped.isStudio ? 'studio' : 'host',
      user: stripped.text || (hasImageBlock ? '发送了图片' : '继续对话'),
      rpcId,
      sourceKind: 'user',
      ...(stripped.command ? { command: stripped.command } : {}),
    }
  }
  const cleanText = extractTextContent(msg.content).trim()
  return {
    origin: 'host',
    user: cleanText || '自动继续',
    rpcId,
    sourceKind: typeof source?.kind === 'string' ? source.kind : 'other',
  }
}

export function extractCacheUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  // Canonical DSH 0.3.0 TokenUsage: cacheReadTokens and inputTokens are mutually exclusive.
  if (typeof usage.cacheReadTokens === 'number') {
    const miss = typeof usage.inputTokens === 'number'
      ? usage.inputTokens
      : (typeof usage.cacheWriteTokens === 'number' ? usage.cacheWriteTokens : 0)
    return { hit: usage.cacheReadTokens, miss }
  }
  const hit = usage.cacheRead ?? usage.promptCacheHitTokens ?? usage.prompt_cache_hit_tokens
    ?? usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens
  if (typeof hit !== 'number') return null
  const explicitMiss = usage.promptCacheMissTokens ?? usage.prompt_cache_miss_tokens ?? usage.uncachedInputTokens
  if (typeof explicitMiss === 'number') return { hit, miss: explicitMiss }
  if (typeof usage.cacheRead === 'number' && typeof usage.input === 'number') {
    return { hit, miss: usage.input }
  }
  const prompt = usage.promptTokens ?? usage.prompt_tokens
  if (typeof prompt === 'number') return { hit, miss: Math.max(0, prompt - hit) }
  return { hit, miss: typeof usage.cacheWrite === 'number' ? usage.cacheWrite : 0 }
}

function latestStreamAttempt(streamAttempts) {
  let latest = null
  for (const item of streamAttempts.values()) latest = item
  return latest
}

export function createTurnEventTranslator({ emitEvent } = {}) {
  let answer = ''
  let pendingAnswer = null
  let model = ''
  let failed = false
  let errorMessage = ''
  let turnEndReason = ''
  let turnEndCancelKind = ''
  let turnEndCancelReason = ''
  let sawAssistantMessage = false
  let sawToolCall = false
  let segmentSeq = 0
  const pendingCalls = new Map()
  const assistantToolCalls = new Map()
  const pendingApprovals = new Map()
  const streamAttempts = new Map()

  function handleAssistantStream(frame) {
    if (!frame) return
    if (frame.type === 'start') {
      streamAttempts.set(frame.attemptId, {
        attemptId: frame.attemptId,
        turn: frame.turn,
        step: frame.step,
        streamedText: false,
        streamedReasoningIndices: new Set(),
      })
      return
    }
    if (frame.type === 'chunk') {
      const chunk = frame.chunk
      if (!chunk || typeof chunk !== 'object') return
      let attempt = streamAttempts.get(frame.attemptId)
      if (!attempt && frame.attemptId !== undefined) {
        attempt = {
          attemptId: frame.attemptId,
          turn: 0,
          step: 0,
          streamedText: false,
          streamedReasoningIndices: new Set(),
        }
        streamAttempts.set(frame.attemptId, attempt)
      }
      const blockIdx = typeof chunk.index === 'number' ? chunk.index : 0
      const blockId = `${frame.attemptId ?? 'stream'}:${blockIdx}`
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) {
        if (attempt) attempt.streamedText = true
        emitEvent({ type: 'text_delta', text: chunk.text, block_id: blockId })
      } else if (
        (chunk.type === 'reasoning-delta' || chunk.type === 'thinking-delta')
        && typeof chunk.text === 'string' && chunk.text
      ) {
        if (attempt) attempt.streamedReasoningIndices.add(blockIdx)
        emitEvent({ type: 'thinking_delta', text: chunk.text, block_id: blockId })
      } else if (chunk.type === 'block-end' && chunk.block && typeof chunk.block === 'object') {
        if ((chunk.block.type === 'reasoning' || chunk.block.type === 'thinking') && !attempt?.streamedReasoningIndices.has(blockIdx)) {
          const rText = typeof chunk.block.text === 'string'
            ? chunk.block.text
            : (typeof chunk.block.thinking === 'string' ? chunk.block.thinking : '')
          if (rText) {
            if (attempt) attempt.streamedReasoningIndices.add(blockIdx)
            emitEvent({ type: 'thinking', text: rText, block_id: blockId })
          }
        }
      }
      return
    }
    if (frame.type === 'end') {
      streamAttempts.delete(frame.attemptId)
    }
  }

  function handleSessionEvent(ev) {
    if (!ev) return
    const kind = ev.type
    const data = ev.data || {}
    if ((kind === 'assistant/message' || kind === 'tool/result') && ev.surfaceOp && ev.surfaceOp !== 'append') {
      return
    }
    if (kind === 'agent/error' || kind === 'session/error' || kind === 'turn/error') {
      failed = true
      errorMessage = String(data?.message || data?.error?.message || 'model_error')
    } else if (kind === 'turn/end') {
      turnEndReason = String(data?.reason?.kind || '')
      const cancelCause = data?.reason?.reason
      if (cancelCause && typeof cancelCause === 'object') {
        turnEndCancelKind = typeof cancelCause.kind === 'string' ? cancelCause.kind : ''
        turnEndCancelReason = typeof cancelCause.reason === 'string' ? cancelCause.reason : ''
      } else if (typeof cancelCause === 'string') {
        turnEndCancelKind = ''
        turnEndCancelReason = cancelCause
      } else {
        turnEndCancelKind = ''
        turnEndCancelReason = ''
      }
      if (turnEndReason === 'error' && !errorMessage) {
        errorMessage = String(data?.reason?.error?.message || data?.reason?.message || 'model_error')
      }
    } else if (kind === 'assistant/message') {
      sawAssistantMessage = true
      const message = data.message || {}
      if (typeof message?.source?.model === 'string' && message.source.model.trim()) {
        model = message.source.model.trim()
      }
      const content = message.content
      const text = extractTextContent(content)
      const reasoningBlocks = extractReasoningBlocks(content)
      let hasToolCalls = false
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part?.type !== 'tool-call') continue
          hasToolCalls = true
          const callId = part.id ?? part.callId ?? part.toolCallId
          const toolName = part.name ?? part.toolName
          if (typeof callId === 'string' && callId && typeof toolName === 'string' && toolName) {
            assistantToolCalls.set(callId, {
              name: toolName,
              args: parseToolArgs(part.args ?? part.arguments ?? part.input),
            })
          }
        }
      }
      const activeAttempt = latestStreamAttempt(streamAttempts)
      const stepKey = activeAttempt ? String(activeAttempt.attemptId) : `msg:${data.turn ?? 0}:${data.step ?? 0}`

      for (const rb of reasoningBlocks) {
        if (activeAttempt?.streamedReasoningIndices.has(rb.index)) continue
        activeAttempt?.streamedReasoningIndices.add(rb.index)
        emitEvent({ type: 'thinking', text: rb.text, block_id: `${stepKey}:${rb.index}` })
      }
      if (hasToolCalls) {
        if (pendingAnswer) {
          emitEvent({ type: 'assistant_segment', text: pendingAnswer.text, block_id: pendingAnswer.blockId })
          pendingAnswer = null
          answer = ''
        }
        if (text) {
          const textIdx = Array.isArray(content) ? content.findIndex((p) => p?.type === 'text') : 0
          const blockId = `${stepKey}:${textIdx >= 0 ? textIdx : segmentSeq++}`
          emitEvent({ type: 'assistant_segment', text, block_id: blockId })
        }
      } else {
        if (pendingAnswer) {
          emitEvent({ type: 'assistant_segment', text: pendingAnswer.text, block_id: pendingAnswer.blockId })
          pendingAnswer = null
        }
        answer = text
        if (text) {
          const textIdx = Array.isArray(content) ? content.findIndex((p) => p?.type === 'text') : 0
          const blockId = `${stepKey}:${textIdx >= 0 ? textIdx : segmentSeq++}`
          pendingAnswer = { text, blockId }
        }
      }
      const usage = extractCacheUsage(message.usage || data.usage)
      if (usage) emitEvent({ type: 'usage', hit: usage.hit, miss: usage.miss })
    } else if (kind === 'tool/call') {
      if (pendingAnswer) {
        emitEvent({ type: 'assistant_segment', text: pendingAnswer.text, block_id: pendingAnswer.blockId })
        pendingAnswer = null
        answer = ''
      }
      const callId = data.callId
      const toolName = data.name
      if (typeof toolName === 'string' && typeof callId === 'string') {
        sawToolCall = true
        const args = parseToolArgs(data.args ?? data.arguments)
        pendingCalls.set(callId, { name: toolName, args })
        emitEvent({ type: 'tool_call', name: toolName, call_id: callId, args })
      }
    } else if (kind === 'tool/result') {
      const msg = data.message || {}
      const callId = msg.toolCallId
      const fromPending = pendingCalls.get(callId)
      const tracked = fromPending ?? assistantToolCalls.get(callId)
      if (tracked) {
        sawToolCall = true
        if (fromPending) {
          pendingCalls.delete(callId)
        }
        assistantToolCalls.delete(callId)
        const rawOut = extractTextContent(msg.content)
        const ok = !msg.isError && !data.error
        const errText = !ok
          ? String(data.error?.reason || data.error?.message || data.error?.code || rawOut || '').trim().slice(0, 400)
          : ''
        const summary = ok ? summarizeToolOutput(rawOut) : ''
        emitEvent({
          type: 'tool_result',
          name: tracked.name,
          args: tracked.args,
          call_id: callId,
          ok,
          ...(summary ? { summary } : {}),
          ...(errText ? { error: errText } : {}),
        })
      }
    } else if (kind === 'todo/write') {
      if (Array.isArray(data.todos)) {
        const items = data.todos
          .filter((item) => item && typeof item === 'object' && typeof item.content === 'string')
          .map((item) => ({
            ...(typeof item.id === 'string' && item.id ? { id: item.id } : {}),
            content: item.content,
            status: typeof item.status === 'string' ? item.status : 'pending',
          }))
        emitEvent({ type: 'plan', items })
      }
    } else if (kind === 'approval/asked') {
      const approvalId = typeof data.id === 'string' && data.id ? data.id : randomUUID()
      const summary = String(data.reason || data.toolName || '').trim()
      pendingApprovals.set(approvalId, { kind: 'tool_approval', summary })
      emitEvent({
        type: 'host_approval',
        state: 'waiting',
        kind: 'tool_approval',
        ...(summary ? { summary } : {}),
      })
    } else if (kind === 'approval/decided') {
      const approvalId = typeof data.id === 'string' ? data.id : ''
      const tracked = approvalId ? pendingApprovals.get(approvalId) : null
      if (approvalId) pendingApprovals.delete(approvalId)
      emitEvent({
        type: 'host_approval',
        state: 'resolved',
        kind: tracked?.kind || 'tool_approval',
        ...(tracked?.summary ? { summary: tracked.summary } : {}),
      })
    }
  }

  function handleAgentError(error) {
    failed = true
    errorMessage = String(error?.message || error || 'model_error')
  }

  function flushPendingApprovals() {
    for (const [id, info] of [...pendingApprovals.entries()]) {
      pendingApprovals.delete(id)
      emitEvent({
        type: 'host_approval',
        state: 'resolved',
        kind: info.kind,
        ...(info.summary ? { summary: info.summary } : {}),
      })
    }
  }

  function getState() {
    return {
      answer,
      answerBlockId: pendingAnswer?.blockId ?? null,
      model,
      failed,
      errorMessage,
      turnEndReason,
      turnEndCancelKind,
      turnEndCancelReason,
      sawAssistantMessage,
      sawToolCall,
      pendingCallsCount: pendingCalls.size,
      pendingApprovalsCount: pendingApprovals.size,
    }
  }

  function dispose() {
    pendingApprovals.clear()
    pendingCalls.clear()
    assistantToolCalls.clear()
    streamAttempts.clear()
  }

  return {
    handleAssistantStream,
    handleSessionEvent,
    handleAgentError,
    flushPendingApprovals,
    getState,
    dispose,
  }
}

function normalizeEventTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) return value.trim()
  return undefined
}

function upsertTextBlock(blocks, blockType, text, blockId, maxChars) {
  const safeText = truncateText(text, maxChars)
  if (!safeText) return
  const safeBlockId = typeof blockId === 'string' && blockId ? truncateText(blockId, MAX_BLOCK_ID_CHARS) : null
  if (safeBlockId) {
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      if (blocks[i].type === blockType && blocks[i].block_id === safeBlockId) {
        blocks[i].text = safeText
        return
      }
    }
  } else if (blocks.length > 0 && blocks.at(-1).type === blockType && !blocks.at(-1).block_id) {
    blocks.at(-1).text = safeText
    return
  }
  blocks.push({
    type: blockType,
    text: safeText,
    ...(safeBlockId ? { block_id: safeBlockId } : {}),
  })
}

export function mapTurnEndOutcome(state = {}, {
  timedOut = false,
  aborted = false,
  isArchived = false,
  understandsReasons = true,
  endReason = null,
  promptFailed = false,
  promptErrorMessage = '',
} = {}) {
  const reasonKind = String(endReason?.kind || state.turnEndReason || '')
  const failed = Boolean(promptFailed || state.failed)
  const rawErrMsg = String(promptErrorMessage || endReason?.error?.message || endReason?.message || state.errorMessage || '')

  if (timedOut || (reasonKind === 'aborted' && state.turnEndCancelKind === 'hook' && state.turnEndCancelReason === 'colabreel-turn-timeout')) {
    return { reasonKind, state: 'error', errorCode: 'turn_timeout', event: { type: 'error', code: 'turn_timeout', message: '本轮对话超时，已自动停止' } }
  }
  if (aborted || reasonKind === 'aborted' || reasonKind === 'cancelled' || reasonKind === 'forked') {
    return { reasonKind, state: 'stopped', errorCode: 'turn_stopped', event: { type: 'error', code: 'turn_stopped', message: '已停止生成' } }
  }
  if (reasonKind === 'interrupted') {
    return { reasonKind, state: 'error', errorCode: 'host_disconnected', errorReason: 'mid_turn_disconnect', event: { type: 'error', code: 'host_disconnected', message: '宿主连接中断，本轮未完成' } }
  }
  if (reasonKind === 'blocked' || (failed && isArchived)) {
    const errorReason = isArchived ? 'session_archived' : 'session_blocked'
    return { reasonKind, state: 'error', errorCode: 'model_error', errorReason, event: { type: 'error', code: understandsReasons ? errorReason : 'turn_blocked', message: 'DSH 阻止了这轮对话' } }
  }
  if (failed || reasonKind === 'error') {
    return { reasonKind, state: 'error', errorCode: 'model_error', errorMessage: rawErrMsg, event: { type: 'error', code: 'model_error', message: rawErrMsg || '助手未完成' } }
  }
  return { reasonKind, state: 'done', event: { type: 'done', message: state.answer || '' } }
}

function projectTurnSpan(events, span, { dshCreatedAt, isArchived }) {
  const blocks = []
  const tools = []
  let userMeta = null
  let sawUserMessage = false

  const translator = createTurnEventTranslator({
    emitEvent: (ev) => {
      if (!ev || typeof ev !== 'object') return
      if (ev.type === 'thinking') {
        upsertTextBlock(blocks, 'thinking', ev.text, ev.block_id, MAX_BLOCK_THINKING_CHARS)
      } else if (ev.type === 'assistant_segment') {
        upsertTextBlock(blocks, 'text', ev.text, ev.block_id, MAX_BLOCK_TEXT_CHARS)
      } else if (ev.type === 'tool_call') {
        const callId = typeof ev.call_id === 'string' ? ev.call_id : ''
        const name = typeof ev.name === 'string' ? ev.name : ''
        if (!name || !callId) return
        const op = extractToolOp(ev.args)
        const blockEntry = {
          type: 'tool',
          name,
          ...(op !== undefined ? { op } : {}),
          call_id: callId,
          ok: null,
        }
        const idx = blocks.findIndex((b) => b.type === 'tool' && b.call_id === callId)
        if (idx < 0) blocks.push(blockEntry)
        else blocks[idx] = blockEntry
      } else if (ev.type === 'tool_result') {
        const callId = typeof ev.call_id === 'string' ? ev.call_id : ''
        const name = typeof ev.name === 'string' ? ev.name : ''
        if (!name || !callId) return
        const op = extractToolOp(ev.args)
        const ok = Boolean(ev.ok)
        const rawSummary = ok && typeof ev.summary === 'string' ? ev.summary.trim() : ''
        const cleanedSummary = rawSummary && !/^data:image\//i.test(rawSummary)
          ? scrubInlineBase64Images(rawSummary).trim()
          : ''
        const summary = cleanedSummary && cleanedSummary !== '[image]'
          ? truncateText(cleanedSummary, MAX_SUMMARY_CHARS)
          : ''
        const rawErr = !ok && typeof ev.error === 'string' ? ev.error.trim() : ''
        const cleanedErr = rawErr && !/^data:image\//i.test(rawErr)
          ? scrubInlineBase64Images(rawErr).trim()
          : ''
        const errText = cleanedErr && cleanedErr !== '[image]'
          ? truncateText(cleanedErr, MAX_SUMMARY_CHARS)
          : ''
        const blockEntry = {
          type: 'tool',
          name,
          ...(op !== undefined ? { op } : {}),
          call_id: callId,
          ok,
          ...(!ok ? { code: 'internal_error' } : {}),
          ...(summary ? { summary } : {}),
          ...(errText ? { error: errText } : {}),
        }
        const idx = blocks.findIndex((b) => b.type === 'tool' && b.call_id === callId)
        if (idx < 0) blocks.push(blockEntry)
        else blocks[idx] = blockEntry
        tools.push({
          name,
          ...(op !== undefined ? { op } : {}),
          call_id: callId,
          ok,
        })
      } else if (ev.type === 'plan' && Array.isArray(ev.items)) {
        const items = []
        for (const item of ev.items) {
          if (items.length >= MAX_PLAN_ITEMS) break
          if (!item || typeof item !== 'object' || typeof item.content !== 'string') continue
          const content = truncateText(item.content.trim(), MAX_PLAN_CONTENT_CHARS)
          const status = truncateText(String(item.status || 'pending').trim() || 'pending', MAX_PLAN_STATUS_CHARS)
          const id = typeof item.id === 'string' && item.id.trim()
            ? truncateText(item.id.trim(), MAX_PLAN_ID_CHARS)
            : ''
          items.push({
            ...(id ? { id } : {}),
            content,
            status,
          })
        }
        if (blocks.length > 0 && blocks.at(-1).type === 'plan') {
          blocks.at(-1).items = items
        } else {
          blocks.push({ type: 'plan', items })
        }
      } else if (ev.type === 'host_approval') {
        const apprState = ev.state === 'resolved' ? 'resolved' : 'waiting'
        const apprKind = typeof ev.kind === 'string' && ev.kind ? ev.kind : 'tool_approval'
        const apprSummary = typeof ev.summary === 'string' && ev.summary.trim()
          ? truncateText(ev.summary.trim(), MAX_SUMMARY_CHARS)
          : ''
        const apprEntry = {
          state: apprState,
          kind: apprKind,
          ...(apprSummary ? { summary: apprSummary } : {}),
        }
        if (apprState === 'resolved') {
          let updated = false
          for (let i = blocks.length - 1; i >= 0; i -= 1) {
            if (blocks[i].type === 'host_approval' && blocks[i].state === 'waiting') {
              Object.assign(blocks[i], apprEntry)
              updated = true
              break
            }
          }
          if (!updated) blocks.push({ type: 'host_approval', ...apprEntry })
        } else {
          blocks.push({ type: 'host_approval', ...apprEntry })
        }
      }
    },
  })

  try {
    for (let i = span.startIdx; i <= span.endIdx; i += 1) {
      const ev = events[i]
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'user/message') {
        const classified = classifyUserMessage(ev, { stripStudioPrefix: true })
        if (classified) {
          sawUserMessage = true
          if (!userMeta) userMeta = classified
        }
        continue
      }
      if (ev.type === 'turn/start' || ev.type === 'command/run' || ev.type === 'command/done') continue
      translator.handleSessionEvent(ev)
    }

    translator.flushPendingApprovals()
    const state = translator.getState()
    if (!sawUserMessage && !state.sawAssistantMessage && !state.sawToolCall) {
      return null
    }

    if (state.answer.trim()) {
      upsertTextBlock(blocks, 'text', state.answer, state.answerBlockId, MAX_BLOCK_TEXT_CHARS)
    }

    const outcome = mapTurnEndOutcome(state, { isArchived, understandsReasons: true })
    const { reasonKind, state: turnState, errorCode, errorReason } = outcome
    let answer = truncateText(state.answer, MAX_ANSWER_CHARS)
    if (turnState === 'error' && errorCode === 'model_error' && !errorReason && !answer && outcome.errorMessage) {
      answer = truncateText(outcome.errorMessage, MAX_ANSWER_CHARS)
    }

    const cappedBlocks = blocks.length > MAX_BLOCKS_PER_TURN
      ? blocks.slice(-MAX_BLOCKS_PER_TURN)
      : blocks
    const cappedTools = tools.length > MAX_TOOLS_PER_TURN
      ? tools.slice(-MAX_TOOLS_PER_TURN)
      : tools

    const startedAt = normalizeEventTime(span.startedAt)
    const endedAt = normalizeEventTime(span.endedAt)
    const origin = userMeta?.origin || 'host'
    const user = truncateText(userMeta?.user || '继续对话', MAX_USER_CHARS)

    return {
      kind: 'turn',
      dsh_created_at: dshCreatedAt,
      dsh_start_seq: span.startSeq,
      dsh_end_seq: span.endSeq,
      dsh_turn: span.turnNumber,
      rpc_id: userMeta?.rpcId ?? null,
      command_id: null,
      origin,
      user,
      answer,
      model: state.model || '',
      state: turnState,
      ...(errorCode ? { error_code: errorCode } : {}),
      ...(errorReason ? { error_reason: errorReason } : {}),
      ...(reasonKind ? { turn_end_reason: reasonKind } : {}),
      ...(userMeta?.command ? { command: userMeta.command } : {}),
      tools: cappedTools,
      blocks: cappedBlocks,
      ...(startedAt !== undefined ? { started_at: startedAt } : {}),
      ...(endedAt !== undefined ? { ended_at: endedAt } : {}),
    }
  } finally {
    translator.dispose()
  }
}

function projectCommandSpan(span, { dshCreatedAt }) {
  const isErr = span.doneKind === 'error'
  const user = truncateText(span.args ? `/${span.name} ${span.args}` : `/${span.name}`, MAX_USER_CHARS)
  const rawAnswer = span.doneText || (isErr ? `/${span.name} 执行失败` : `已执行 /${span.name}`)
  const answer = truncateText(rawAnswer, MAX_ANSWER_CHARS)
  const startedAt = normalizeEventTime(span.startedAt)
  const endedAt = normalizeEventTime(span.endedAt)

  return {
    kind: 'command',
    dsh_created_at: dshCreatedAt,
    dsh_start_seq: span.startSeq,
    dsh_end_seq: span.endSeq,
    dsh_turn: null,
    rpc_id: null,
    command_id: span.commandId || null,
    origin: 'host',
    user,
    answer,
    model: '',
    state: isErr ? 'error' : 'done',
    ...(isErr ? { error_code: 'model_error' } : {}),
    command: { name: span.name, args: span.args, source: 'command' },
    tools: [],
    blocks: answer ? [{ type: 'text', text: truncateText(answer, MAX_BLOCK_TEXT_CHARS) }] : [],
    ...(startedAt !== undefined ? { started_at: startedAt } : {}),
    ...(endedAt !== undefined ? { ended_at: endedAt } : {}),
  }
}

const TURN_SCOPED_EVENT_TYPES = new Set([
  'step/start',
  'step/end',
  'tool/call',
  'todo/write',
  'approval/asked',
  'approval/decided',
  'agent/error',
  'turn/error',
])

export function projectEventsToTurns(events, {
  header = null,
  isLive = false,
  isArchived = false,
  maxTurns = MAX_SYNC_TURNS_DEFAULT,
  maxBytes = MAX_SYNC_RESPONSE_BYTES,
  baselineCursor = -1,
  logCursor = null,
  minEndSeq = null,
} = {}) {
  const list = Array.isArray(events) ? events : []
  const rawMaxTurns = Number.isFinite(Number(maxTurns)) ? Math.trunc(Number(maxTurns)) : MAX_SYNC_TURNS_DEFAULT
  const clampedMaxTurns = Math.max(1, Math.min(MAX_SYNC_TURNS_LIMIT, rawMaxTurns))
  const effectiveMaxBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Math.trunc(Number(maxBytes))
    : MAX_SYNC_RESPONSE_BYTES
  const safeBaseline = Number.isSafeInteger(baselineCursor) && baselineCursor >= -1 ? baselineCursor : -1
  const hasMinEndSeq = Number.isSafeInteger(minEndSeq) && minEndSeq >= 0
  const seqOffset = hasMinEndSeq ? 0 : (safeBaseline + 1)
  const dshCreatedAt = Number.isSafeInteger(header?.createdAt) && header.createdAt >= 0 ? header.createdAt : null

  let inferredLogCursor = safeBaseline
  if (list.length > 0) {
    const lastEv = list.at(-1)
    inferredLogCursor = Number.isSafeInteger(lastEv?.seq) && lastEv.seq >= 0
      ? lastEv.seq
      : (seqOffset + list.length - 1)
  }
  const effectiveLogCursor = Number.isSafeInteger(logCursor) && logCursor >= -1 ? logCursor : inferredLogCursor

  // Pass 1: O(N) lightweight span scan (zero block allocations).
  const completedSpans = []
  let openTurn = null
  const openCommands = new Map()
  let needsEarlierContext = false

  for (let i = 0; i < list.length; i += 1) {
    const ev = list[i]
    if (!ev || typeof ev !== 'object') continue
    const seq = Number.isSafeInteger(ev.seq) && ev.seq >= 0 ? ev.seq : (seqOffset + i)
    const type = ev.type
    const data = ev.data || {}

    if (type === 'session/end-seed') {
      openTurn = null
      openCommands.clear()
      continue
    }

    if (type === 'turn/start') {
      openTurn = {
        startIdx: i,
        startSeq: seq,
        turnNumber: Number.isSafeInteger(data.turn) ? data.turn : null,
        startedAt: ev.time,
      }
      continue
    }

    if (type === 'turn/end') {
      if (openTurn) {
        completedSpans.push({
          kind: 'turn',
          startIdx: openTurn.startIdx,
          endIdx: i,
          startSeq: openTurn.startSeq,
          endSeq: seq,
          turnNumber: openTurn.turnNumber ?? (Number.isSafeInteger(data.turn) ? data.turn : null),
          startedAt: openTurn.startedAt,
          endedAt: ev.time,
        })
        openTurn = null
      } else {
        needsEarlierContext = true
      }
      continue
    }

    if (type === 'command/run') {
      const commandId = typeof data.commandId === 'string' && data.commandId ? data.commandId : ''
      const name = String(data.name || '').replace(/^\/+/, '').trim()
      const args = String(data.args || '').trim()
      if (commandId && name) {
        openCommands.set(commandId, {
          startIdx: i,
          startSeq: seq,
          commandId,
          name,
          args,
          startedAt: ev.time,
        })
      }
      continue
    }

    if (type === 'command/done') {
      const commandId = typeof data.commandId === 'string' && data.commandId ? data.commandId : ''
      const openCmd = commandId ? openCommands.get(commandId) : null
      if (openCmd) {
        openCommands.delete(commandId)
        completedSpans.push({
          kind: 'command',
          startIdx: openCmd.startIdx,
          endIdx: i,
          startSeq: openCmd.startSeq,
          endSeq: seq,
          commandId: openCmd.commandId,
          name: openCmd.name,
          args: openCmd.args,
          doneKind: typeof data.kind === 'string' ? data.kind : 'success',
          doneText: typeof data.text === 'string' ? data.text : '',
          startedAt: openCmd.startedAt,
          endedAt: ev.time,
        })
      } else if (commandId) {
        needsEarlierContext = true
      }
      continue
    }

    if (openTurn === null) {
      if (
        TURN_SCOPED_EVENT_TYPES.has(type)
        || ((type === 'assistant/message' || type === 'tool/result') && (!ev.surfaceOp || ev.surfaceOp === 'append'))
        || (type === 'user/message' && classifyUserMessage(ev, { stripStudioPrefix: false }) !== null)
      ) {
        needsEarlierContext = true
      }
    }
  }

  const eligibleCompleted = hasMinEndSeq
    ? completedSpans.filter((span) => span.endSeq >= minEndSeq)
    : completedSpans

  let hasOpenLogUnit = false
  let activeTurnStartSeq = null
  let safeCompleted = eligibleCompleted

  if (isLive && (openTurn !== null || openCommands.size > 0)) {
    const openStartSeqs = []
    if (openTurn !== null) openStartSeqs.push(openTurn.startSeq)
    for (const cmd of openCommands.values()) openStartSeqs.push(cmd.startSeq)
    let openStartSeq = Math.min(...openStartSeqs)
    // Pull back across any unsynced completed span that straddles openStartSeq so nothing slips past the cursor.
    let changed = true
    while (changed) {
      changed = false
      for (const span of eligibleCompleted) {
        if (span.startSeq < openStartSeq && span.endSeq >= openStartSeq) {
          openStartSeq = span.startSeq
          changed = true
        }
      }
    }
    safeCompleted = eligibleCompleted.filter((span) => span.endSeq < openStartSeq)
    hasOpenLogUnit = true
    activeTurnStartSeq = openStartSeq
  }

  // Tail-window slice: only translate the last <= maxTurns spans.
  const tailStart = Math.max(0, safeCompleted.length - clampedMaxTurns)
  const tailSpans = safeCompleted.slice(tailStart)
  let skippedTurns = safeCompleted.length - tailSpans.length
  let truncated = skippedTurns > 0

  // Pass 2: Single-translator projection on tail spans only.
  const turns = []
  for (const span of tailSpans) {
    if (span.kind === 'command') {
      turns.push(projectCommandSpan(span, { dshCreatedAt }))
    } else {
      const projected = projectTurnSpan(list, span, { dshCreatedAt, isArchived })
      if (projected) turns.push(projected)
    }
  }

  // Aggregate response size cap (512 KiB default): O(K) precomputed UTF-8 byte sizes,
  // dropping from the oldest end while keeping >= 1 newest turn.
  const outerOverhead = 384
  const byteBudget = effectiveMaxBytes > outerOverhead * 2
    ? effectiveMaxBytes - outerOverhead
    : effectiveMaxBytes
  const turnBytes = turns.map((turn) => Buffer.byteLength(JSON.stringify(turn), 'utf8'))
  let totalBytes = 2 + turnBytes.reduce((sum, n) => sum + n, 0) + Math.max(0, turnBytes.length - 1)
  let dropCount = 0
  while (turns.length - dropCount > 1 && totalBytes > byteBudget) {
    totalBytes -= turnBytes[dropCount] + 1
    dropCount += 1
  }
  if (dropCount > 0) {
    turns.splice(0, dropCount)
    skippedTurns += dropCount
    truncated = true
  }

  let cursor
  if (hasOpenLogUnit) {
    if (turns.length > 0) {
      cursor = turns.at(-1).dsh_end_seq
    } else if (hasMinEndSeq) {
      cursor = safeBaseline
    } else {
      cursor = Math.min(safeBaseline, activeTurnStartSeq - 1)
    }
  } else {
    cursor = effectiveLogCursor
  }

  return {
    turns,
    cursor,
    log_cursor: effectiveLogCursor,
    hasOpenLogUnit,
    active_turn_start_seq: hasOpenLogUnit ? activeTurnStartSeq : null,
    truncated,
    skipped_turns: skippedTurns,
    needsEarlierContext,
  }
}

function mintHexTurnId() {
  return randomBytes(16).toString('hex')
}

const BINDING_EVENT_TYPES = new Set([
  'turn/end', 'tool/call', 'todo/write', 'approval/asked', 'approval/decided',
  'agent/error', 'session/error', 'turn/error',
])

const isBindingContentEvent = (ev) =>
  BINDING_EVENT_TYPES.has(ev?.type)
  || ((ev?.type === 'assistant/message' || ev?.type === 'tool/result') && (!ev.surfaceOp || ev.surfaceOp === 'append'))

export function createSessionObserver(ctx, {
  sessions,
  questions,
  heartbeatIntervalMs = 20_000,
  isBridgeConnected = () => false,
  emitHostTurn = () => {},
  onDropObservedTurn = () => {},
} = {}) {
  const openTurns = new Map()
  const turnSinks = new Map()
  const commandSinks = new Map()
  const pendingHostCommands = new Map()

  const isArchived = (sid) => getService(ctx, 'workspaceRegistry')?.archivedSessionIds?.includes(sid) === true
  const resolveCreatedAt = (sid, sessionHint = null) => {
    const raw = sessionHint?.header?.createdAt ?? getService(ctx, 'agents')?.get?.(sid)?.session?.header?.createdAt
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null
  }
  const resolveActiveModel = (sid, agentHint = null) => String(
    (agentHint ?? getService(ctx, 'agents')?.get?.(sid))?.model?.current?.()?.model
    || getService(ctx, 'agentDefaultModel')?.currentSelection?.()?.model
    || '',
  )
  const turnProvenance = (turn, dshEndSeq = null, fallbackCreatedAt = null) => buildDshProvenance({
    dshCreatedAt: turn?.dshCreatedAt ?? fallbackCreatedAt,
    dshStartSeq: turn?.dshStartSeq ?? null,
    dshEndSeq,
    dshTurn: turn?.turnNumber ?? null,
  })

  function flushHostStarted(turn, origin, user, command = null) {
    if (turn.startedEmitted || turn.settled || turn.mode !== 'host') return
    turn.startedEmitted = true
    emitHostTurn(turn.sessionId, turn.turnId, turn.nextSeq++, {
      type: 'started',
      user: String(user || '继续对话'),
      origin,
      model: resolveActiveModel(turn.sessionId),
      ...(command ? { command } : {}),
      ...turnProvenance(turn),
    })
  }

  function emitHostEvent(turn, event) {
    if (turn.settled || turn.mode !== 'host') return
    if (event.type === 'heartbeat' && !turn.startedEmitted) return
    if (!turn.startedEmitted) flushHostStarted(turn, 'host', '继续对话')
    emitHostTurn(turn.sessionId, turn.turnId, turn.nextSeq++, event)
  }

  function ensureHostQuestionsBound(turn, agentHint = null) {
    if (turn.offQuestions || turn.settled || turn.mode !== 'host' || !questions) return
    const agent = agentHint ?? getService(ctx, 'agents')?.get?.(turn.sessionId)
    if (!agent) return
    turn.offQuestions = questions.bind(
      agent, turn.sessionId, turn.turnId, (ev) => emitHostEvent(turn, ev), turn.ac.signal, () => {},
      { interceptQuestions: () => Boolean(isBridgeConnected()) },
    )
  }

  function resetTentativeHost(turn) {
    if (turn.heartbeatTimer) { clearInterval(turn.heartbeatTimer); turn.heartbeatTimer = null }
    turn.offQuestions?.()
    turn.offQuestions = null
    turn.ac?.abort()
    turn.ac = null
    turn.turnId = null
  }

  function bindTurnToBridge(turn, sink, agentHint = null) {
    if (!turn || !sink || turn.settled) return
    if (turn.mode === 'host' && !turn.startedEmitted) {
      resetTentativeHost(turn)
    } else if (turn.mode !== 'pending') {
      return
    }
    turn.mode = 'bridge'
    turn.sink = sink
    sink.boundTurn = turn
    sink.sawTurnStart = true
    if (!sink.offQuestions && questions) {
      const agent = agentHint ?? sink.agent ?? getService(ctx, 'agents')?.get?.(turn.sessionId)
      if (agent) {
        sink.offQuestions = questions.bind(
          agent, turn.sessionId, sink.turnId, sink.emitEvent, sink.ac.signal, () => {},
          { interceptQuestions: sink.interactive },
        )
      }
    }
  }

  function bindTurnToHost(turn, agentHint = null) {
    if (!turn || turn.settled || turn.mode !== 'pending') return
    turn.mode = 'host'
    turn.turnId = mintHexTurnId()
    turn.ac = new AbortController()
    ensureHostQuestionsBound(turn, agentHint)
    if (heartbeatIntervalMs > 0) {
      turn.heartbeatTimer = setInterval(() => {
        if (!turn.settled && !turn.ac.signal.aborted && turn.startedEmitted) emitHostEvent(turn, { type: 'heartbeat' })
      }, heartbeatIntervalMs)
      turn.heartbeatTimer.unref?.()
    }
  }

  function cleanupTurn(turn, { notifyDrop = false } = {}) {
    if (!turn) return
    if (turn.heartbeatTimer) { clearInterval(turn.heartbeatTimer); turn.heartbeatTimer = null }
    turn.settled = true
    turn.offQuestions?.()
    turn.offQuestions = null
    turn.translator.dispose()
    if (openTurns.get(turn.sessionId) === turn) openTurns.delete(turn.sessionId)
    turn.ac?.abort()
    if (notifyDrop && turn.turnId) onDropObservedTurn(turn.sessionId, turn.turnId)
  }

  function finalizeBridgeTurn(turn, endReason, dshEndSeq = null) {
    if (!turn || turn.settled) return
    const sink = turn.sink
    if (sink) { sink.offQuestions?.(); sink.offQuestions = null }
    turn.translator.flushPendingApprovals()
    turn.settled = true
    const state = turn.translator.getState()
    const provenance = turnProvenance(turn, dshEndSeq, sink?.dshCreatedAt ?? null)
    turn.translator.dispose()
    if (openTurns.get(turn.sessionId) === turn) openTurns.delete(turn.sessionId)
    if (sink && turnSinks.get(turn.sessionId) === sink) turnSinks.delete(turn.sessionId)
    if (sink) {
      sink.ended = true
      sink.settledState = state
      sink.settledEndReason = endReason
      sink.provenance = provenance
      if (sink.boundTurn === turn) sink.boundTurn = null
      sink.turnEndGate.resolve({ state, endReason, provenance })
    }
  }

  function finalizeHostTurn(turn, endReason, dshEndSeq = null) {
    if (!turn || turn.settled) return
    if (turn.heartbeatTimer) { clearInterval(turn.heartbeatTimer); turn.heartbeatTimer = null }
    turn.offQuestions?.()
    turn.offQuestions = null
    turn.translator.flushPendingApprovals()
    const state = turn.translator.getState()
    const outcome = mapTurnEndOutcome(state, {
      aborted: Boolean(turn.ac?.signal?.aborted),
      isArchived: isArchived(turn.sessionId),
      understandsReasons: true,
      endReason,
    })
    if (openTurns.get(turn.sessionId) === turn) openTurns.delete(turn.sessionId)
    emitHostEvent(turn, { ...outcome.event, ...turnProvenance(turn, dshEndSeq) })
    turn.settled = true
    turn.translator.dispose()
    turn.ac?.abort()
  }

  function openTurn(sessionId, turnNumber, { dshCreatedAt = null, dshStartSeq = null } = {}) {
    const turn = {
      sessionId, mode: 'pending',
      turnNumber: typeof turnNumber === 'number' ? turnNumber : null,
      dshCreatedAt: Number.isSafeInteger(dshCreatedAt) && dshCreatedAt >= 0 ? dshCreatedAt : null,
      dshStartSeq: Number.isSafeInteger(dshStartSeq) && dshStartSeq >= 0 ? dshStartSeq : null,
      settled: false, sink: null, turnId: null, ac: null, nextSeq: 0,
      startedEmitted: false, heartbeatTimer: null, offQuestions: null, translator: null,
    }
    turn.translator = createTurnEventTranslator({
      emitEvent: (ev) => {
        if (turn.settled) return
        if (turn.mode === 'bridge') turn.sink?.emitEvent(ev)
        else if (turn.mode === 'host') emitHostEvent(turn, ev)
      },
    })
    openTurns.set(sessionId, turn)
    return turn
  }

  function openLazyBridgeTurn(sessionId, { sessionHint = null, agentHint = null } = {}) {
    const sink = turnSinks.get(sessionId)
    if (!sink) return null
    const turn = openTurn(sessionId, null, {
      dshCreatedAt: sink.dshCreatedAt ?? resolveCreatedAt(sessionId, sessionHint),
      dshStartSeq: null,
    })
    bindTurnToBridge(turn, sink, agentHint ?? sink.agent)
    sink.sawTurnStart = false
    return turn
  }

  function resolveAgentLiveTurn(agent, turnNum) {
    const sid = agent?.id ?? agent?.session?.header?.id ?? agent?.session?.id
    if (!sid || !sessions.isOwnedAgent(agent)) return null
    let turn = openTurns.get(sid)
    if (!turn) {
      turn = openLazyBridgeTurn(sid, { sessionHint: agent?.session, agentHint: agent })
      if (!turn) return null
    }
    if (turn.settled || (turn.turnNumber !== null && typeof turnNum === 'number' && turnNum !== turn.turnNumber)) {
      return null
    }
    if (turn.mode === 'pending') {
      const sink = turnSinks.get(sid)
      if (sink) bindTurnToBridge(turn, sink, agent)
      else bindTurnToHost(turn, agent)
    }
    return turn
  }

  function registerTurnSink(sessionId, { turnId, agent = null, ac, interactive = false, emitEvent, dshCreatedAt = null } = {}) {
    const safeCreatedAt = Number.isSafeInteger(dshCreatedAt) && dshCreatedAt >= 0 ? dshCreatedAt : null
    const sink = {
      sessionId, turnId, agent, ac, interactive: Boolean(interactive), emitEvent, dshCreatedAt: safeCreatedAt,
      turnEndGate: Promise.withResolvers(), sawTurnStart: false, ended: false, detached: false,
      boundTurn: null, offQuestions: null, settledState: null, settledEndReason: null,
      provenance: buildDshProvenance({ dshCreatedAt: safeCreatedAt }),
    }
    if (questions && agent) {
      sink.offQuestions = questions.bind(
        agent, sessionId, turnId, emitEvent, ac.signal, () => {}, { interceptQuestions: sink.interactive },
      )
    }
    turnSinks.set(sessionId, sink)

    return {
      turnEndGate: sink.turnEndGate.promise,
      get sawTurnStart() { return sink.sawTurnStart || openTurns.get(sessionId)?.mode === 'pending' },
      get ended() { return sink.ended },
      getProvenance() {
        if (sink.ended || sink.detached) return sink.provenance
        const live = sink.boundTurn ?? (openTurns.get(sessionId)?.mode === 'pending' ? openTurns.get(sessionId) : null)
        return turnProvenance(live, null, sink.dshCreatedAt)
      },
      detach() {
        if (!sink.detached) {
          sink.detached = true
          if (turnSinks.get(sessionId) === sink) turnSinks.delete(sessionId)
          sink.offQuestions?.()
          sink.offQuestions = null
          const current = openTurns.get(sessionId)
          // Only touch openTurns if it belongs to this sink or is still 'pending'; never touch a 'host' turn.
          if (current && (current.sink === sink || current.mode === 'pending')) {
            current.translator.flushPendingApprovals()
            if (!sink.settledState) sink.settledState = current.translator.getState()
            if (!sink.ended) sink.provenance = turnProvenance(current, null, sink.dshCreatedAt)
            cleanupTurn(current, { notifyDrop: false })
            if (sink.boundTurn === current) sink.boundTurn = null
          }
        }
        return { state: sink.settledState ?? {}, endReason: sink.settledEndReason, provenance: sink.provenance }
      },
    }
  }

  function registerCommandSink(sessionId, normalizedCmdName, { ac = null, dshCreatedAt = null } = {}) {
    const sink = {
      sessionId, name: normalizedCmdName, ac,
      dshCreatedAt: Number.isSafeInteger(dshCreatedAt) && dshCreatedAt >= 0 ? dshCreatedAt : null,
      seenRuns: new Map(), seenDones: new Map(), fallbackCmdId: null,
    }
    commandSinks.set(sessionId, sink)
    return {
      resolveMeta(execRes = null) {
        const cid = typeof execRes?.commandId === 'string' && execRes.commandId ? execRes.commandId : ''
        let matched = (cid && (sink.seenRuns.has(cid) || sink.seenDones.has(cid))) ? cid : sink.fallbackCmdId
        if (!matched && sink.seenRuns.size === 1) matched = sink.seenRuns.keys().next().value
        return buildDshProvenance({
          dshCreatedAt: sink.dshCreatedAt,
          dshStartSeq: matched ? (sink.seenRuns.get(matched)?.startSeq ?? null) : null,
          dshEndSeq: matched ? (sink.seenDones.get(matched)?.endSeq ?? null) : null,
        })
      },
      detach() { if (commandSinks.get(sessionId) === sink) commandSinks.delete(sessionId) },
    }
  }

  const offSessionEvent = ctx.on('session/event', (session, ev) => {
    const sessionId = session?.id ?? session?.header?.id
    if (!sessionId || !ev || !sessions.isOwnedSession(session)) return
    const kind = ev.type
    const data = ev.data || {}
    const evSeq = Number.isSafeInteger(ev.seq) && ev.seq >= 0 ? ev.seq : null

    if (kind === 'agent/inbox/spliced') return

    if (kind === 'command/run') {
      const cid = typeof data.commandId === 'string' && data.commandId ? data.commandId : ''
      const name = String(data.name || '').replace(/^\/+/, '').trim()
      const cmdSink = commandSinks.get(sessionId)
      if (cmdSink) {
        if (cid) {
          cmdSink.seenRuns.set(cid, { startSeq: evSeq, name })
          if (!cmdSink.fallbackCmdId && name === cmdSink.name) cmdSink.fallbackCmdId = cid
        }
        return
      }
      if (openTurns.has(sessionId) || turnSinks.has(sessionId)) return
      if (cid && name) {
        pendingHostCommands.set(`${sessionId}:${cid}`, {
          name, args: String(data.args || '').trim(),
          dshCreatedAt: resolveCreatedAt(sessionId, session), dshStartSeq: evSeq,
        })
      }
      return
    }

    if (kind === 'command/done') {
      const cid = typeof data.commandId === 'string' && data.commandId ? data.commandId : ''
      const cmdSink = commandSinks.get(sessionId)
      if (cmdSink) {
        if (cid) {
          cmdSink.seenDones.set(cid, { endSeq: evSeq })
          if (!cmdSink.fallbackCmdId && cmdSink.seenRuns.get(cid)?.name === cmdSink.name) cmdSink.fallbackCmdId = cid
          pendingHostCommands.delete(`${sessionId}:${cid}`)
        }
        return
      }
      const key = `${sessionId}:${cid}`
      const pending = pendingHostCommands.get(key)
      pendingHostCommands.delete(key)
      if (!pending) return
      const turnId = mintHexTurnId()
      const dshCreatedAt = pending.dshCreatedAt ?? resolveCreatedAt(sessionId, session)
      emitHostTurn(sessionId, turnId, 0, {
        type: 'started',
        user: pending.args ? `/${pending.name} ${pending.args}` : `/${pending.name}`,
        origin: 'host',
        model: resolveActiveModel(sessionId),
        command: { name: pending.name, args: pending.args, source: 'command' },
        ...buildDshProvenance({ dshCreatedAt, dshStartSeq: pending.dshStartSeq }),
      })
      const endMeta = buildDshProvenance({ dshCreatedAt, dshStartSeq: pending.dshStartSeq, dshEndSeq: evSeq })
      emitHostTurn(sessionId, turnId, 1, data.kind === 'error'
        ? { type: 'error', code: 'model_error', message: String(data.text || `/${pending.name} 执行失败`), ...endMeta }
        : { type: 'done', message: String(data.text || `已执行 /${pending.name}`), ...endMeta })
      return
    }

    if (kind === 'turn/start') {
      const stale = openTurns.get(sessionId)
      if (stale) {
        if (stale.mode === 'host') finalizeHostTurn(stale, { kind: 'aborted' })
        else if (stale.mode === 'bridge') finalizeBridgeTurn(stale, { kind: 'aborted' }, null)
        else cleanupTurn(stale, { notifyDrop: false })
      }
      openTurn(sessionId, data.turn, { dshCreatedAt: resolveCreatedAt(sessionId, session), dshStartSeq: evSeq })
      return
    }

    let turn = openTurns.get(sessionId)
    if (!turn) {
      if (!isBindingContentEvent(ev)) return
      turn = openLazyBridgeTurn(sessionId, { sessionHint: session })
      if (!turn) return
    }
    if (turn.settled || (turn.turnNumber !== null && typeof data.turn === 'number' && data.turn !== turn.turnNumber)) return

    if (kind === 'user/message') {
      const classified = classifyUserMessage(ev, { stripStudioPrefix: true })
      if (!classified) return
      if (turn.mode === 'pending' || (turn.mode === 'host' && !turn.startedEmitted)) {
        const sink = turnSinks.get(sessionId)
        if (sink && (classified.sourceKind === 'user' || classified.sourceKind === 'retry') && classified.rpcId === sink.turnId) {
          bindTurnToBridge(turn, sink, sink.agent)
          return
        }
        if (turn.mode === 'pending') bindTurnToHost(turn)
      }
      if (turn.mode === 'host' && !turn.startedEmitted) {
        flushHostStarted(turn, classified.origin === 'studio' ? 'host' : classified.origin, classified.user, classified.command ?? null)
      }
      return
    }

    if (turn.mode === 'pending') {
      if (!isBindingContentEvent(ev)) return
      const sink = turnSinks.get(sessionId)
      if (sink) bindTurnToBridge(turn, sink, sink.agent)
      else bindTurnToHost(turn)
    }
    if (turn.mode === 'host') ensureHostQuestionsBound(turn)

    if (kind === 'turn/end') {
      turn.translator.handleSessionEvent(ev)
      if (turn.turnNumber === null && typeof data.turn === 'number') turn.turnNumber = data.turn
      if (turn.mode === 'bridge') finalizeBridgeTurn(turn, data.reason ?? null, evSeq)
      else if (turn.mode === 'host') finalizeHostTurn(turn, data.reason ?? null, evSeq)
      return
    }
    turn.translator.handleSessionEvent(ev)
  })

  const offInboxClaimed = ctx.on('agent/inbox/claimed', (payload) => {
    const claimedAgent = payload?.agent
    const sid = claimedAgent?.id ?? payload?.session?.id ?? payload?.session?.header?.id ?? claimedAgent?.session?.header?.id ?? claimedAgent?.session?.id
    if (!sid || !(claimedAgent ? sessions.isOwnedAgent(claimedAgent) : sessions.isOwnedSession(payload?.session ?? sid))) return
    const turn = openTurns.get(sid)
    if (!turn || turn.settled) return
    if (turn.turnNumber !== null && typeof payload?.turn === 'number' && payload.turn !== turn.turnNumber) return
    if (turn.mode !== 'pending' && !(turn.mode === 'host' && !turn.startedEmitted)) return
    const rawList = Array.isArray(payload?.messages) ? payload.messages : (payload?.message ? [payload.message] : [])
    const list = rawList.filter((m) => m && !isSyntheticUserMessageSource(m.source))
    if (list.length === 0) return
    const sink = turnSinks.get(sid)
    if (sink && list.some((m) => typeof m?.source?.rpcId === 'string' && m.source.rpcId.trim() === sink.turnId)) {
      bindTurnToBridge(turn, sink, claimedAgent)
    } else if (turn.mode === 'pending') {
      bindTurnToHost(turn, claimedAgent)
    }
  })

  const offAssistantStream = ctx.on('agent/assistant-stream', (payload) => {
    if (!payload?.frame) return
    const turn = resolveAgentLiveTurn(payload.agent, payload.frame.turn)
    if (!turn) return
    if (turn.mode === 'host') ensureHostQuestionsBound(turn, payload.agent)
    turn.translator.handleAssistantStream(payload.frame)
  })

  const offAgentError = ctx.on('agent/error', (payload) => {
    const turn = resolveAgentLiveTurn(payload?.agent, payload?.turn)
    if (turn) turn.translator.handleAgentError(payload?.error)
  })

  function abortActiveTurn(sessionId) {
    let aborted = false
    for (const ac of [openTurns.get(sessionId)?.ac, turnSinks.get(sessionId)?.ac, commandSinks.get(sessionId)?.ac]) {
      if (ac && !ac.signal.aborted) { ac.abort(); aborted = true }
    }
    return aborted
  }

  function hasLiveActivity(sessionId = null) {
    return sessionId
      ? (openTurns.has(sessionId) || turnSinks.has(sessionId) || commandSinks.has(sessionId))
      : (openTurns.size > 0 || turnSinks.size > 0 || commandSinks.size > 0)
  }

  function forgetSession(sessionId) {
    const open = openTurns.get(sessionId)
    if (open) cleanupTurn(open, { notifyDrop: open.mode === 'host' })
    const sink = turnSinks.get(sessionId)
    if (sink) { turnSinks.delete(sessionId); sink.offQuestions?.(); sink.offQuestions = null; sink.ac?.abort() }
    const cmdSink = commandSinks.get(sessionId)
    if (cmdSink) { commandSinks.delete(sessionId); cmdSink.ac?.abort() }
    for (const key of [...pendingHostCommands.keys()]) {
      if (key.startsWith(`${sessionId}:`)) pendingHostCommands.delete(key)
    }
  }

  function dispose() {
    offSessionEvent?.()
    offInboxClaimed?.()
    offAssistantStream?.()
    offAgentError?.()
    for (const sid of new Set([...openTurns.keys(), ...turnSinks.keys(), ...commandSinks.keys()])) {
      forgetSession(sid)
    }
    pendingHostCommands.clear()
  }

  return { openTurns, registerTurnSink, registerCommandSink, abortActiveTurn, hasLiveActivity, forgetSession, dispose }
}
