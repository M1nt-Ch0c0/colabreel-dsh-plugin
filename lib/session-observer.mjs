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

export function createTurnEventTranslator({
  emitEvent,
  onActivity,
  onPauseChange,
  onToolRunningChange,
} = {}) {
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
    onActivity?.()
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
    onActivity?.()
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
        onToolRunningChange?.(pendingCalls.size)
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
          onToolRunningChange?.(pendingCalls.size)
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
      onPauseChange?.(pendingApprovals.size)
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
      onPauseChange?.(pendingApprovals.size)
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
    onPauseChange?.(0)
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

    const reasonKind = state.turnEndReason
    let turnState = 'done'
    let errorCode
    let errorReason
    let answer = truncateText(state.answer, MAX_ANSWER_CHARS)

    if (reasonKind === 'aborted') {
      if (state.turnEndCancelKind === 'hook' && state.turnEndCancelReason === 'colabreel-turn-timeout') {
        turnState = 'error'
        errorCode = 'turn_timeout'
      } else {
        turnState = 'stopped'
        errorCode = 'turn_stopped'
      }
    } else if (reasonKind === 'cancelled' || reasonKind === 'forked') {
      turnState = 'stopped'
      errorCode = 'turn_stopped'
    } else if (reasonKind === 'interrupted') {
      turnState = 'error'
      errorCode = 'host_disconnected'
      errorReason = 'mid_turn_disconnect'
    } else if (reasonKind === 'blocked' || (state.failed && isArchived)) {
      turnState = 'error'
      errorCode = 'model_error'
      errorReason = isArchived ? 'session_archived' : 'session_blocked'
    } else if (reasonKind === 'error' || state.failed) {
      turnState = 'error'
      errorCode = 'model_error'
      if (!answer && state.errorMessage) {
        answer = truncateText(state.errorMessage, MAX_ANSWER_CHARS)
      }
    } else {
      turnState = 'done'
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

function foldBridgeClaimSplice(bridgeClaim, data) {
  if (!bridgeClaim || bridgeClaim.claimed || data?.target !== 'next-turn') return
  const inserted = Array.isArray(data.inserted) ? data.inserted : []
  let removedCount = Number.isSafeInteger(data.removedCount) && data.removedCount > 0
    ? data.removedCount
    : 0
  const start = Number.isSafeInteger(data.start) && data.start >= 0
    ? Math.min(data.start, bridgeClaim.preQueue.length)
    : bridgeClaim.preQueue.length
  if (
    data.outcome !== 'canceled'
    && inserted.length === 0
    && start === 0
    && removedCount > 0
    && bridgeClaim.pendingClaimDeleteSkip > 0
  ) {
    const consumed = Math.min(removedCount, bridgeClaim.pendingClaimDeleteSkip)
    bridgeClaim.pendingClaimDeleteSkip -= consumed
    removedCount -= consumed
  }
  const actualRemove = Math.min(removedCount, Math.max(0, bridgeClaim.preQueue.length - start))
  bridgeClaim.preQueue.splice(start, actualRemove, ...inserted)
}

export function createSessionObserver(ctx, {
  sessions,
  questions,
  activeTurnAborts,
  activeBridgeTurns,
  activeBridgeCommands,
  heartbeatIntervalMs = 20_000,
  isBridgeConnected = () => false,
  emitHostTurn = () => {},
  onDropObservedTurn = () => {},
} = {}) {
  const openTurns = new Map()
  const pendingHostCommands = new Map()

  const isArchived = (sessionId) =>
    getService(ctx, 'workspaceRegistry')?.archivedSessionIds?.includes(sessionId) === true

  const resolveCreatedAt = (sessionId, sessionHint = null) => {
    const fromSession = sessionHint?.header?.createdAt
    if (Number.isSafeInteger(fromSession) && fromSession >= 0) return fromSession
    const fromAgent = getService(ctx, 'agents')?.get?.(sessionId)?.session?.header?.createdAt
    return Number.isSafeInteger(fromAgent) && fromAgent >= 0 ? fromAgent : null
  }

  const resolveActiveModel = (sessionId, agentHint = null) => {
    const agent = agentHint ?? getService(ctx, 'agents')?.get?.(sessionId)
    return String(
      agent?.model?.current?.()?.model
      || getService(ctx, 'agentDefaultModel')?.currentSelection?.()?.model
      || '',
    )
  }

  function cleanupObservedTurn(obs, { notifyDrop = false } = {}) {
    if (obs.heartbeatTimer) {
      clearInterval(obs.heartbeatTimer)
      obs.heartbeatTimer = null
    }
    obs.offQuestions?.()
    obs.offQuestions = null
    obs.translator.dispose()
    if (openTurns.get(obs.sessionId) === obs) {
      openTurns.delete(obs.sessionId)
    }
    if (activeTurnAborts.get(obs.sessionId) === obs.ac) {
      activeTurnAborts.delete(obs.sessionId)
    }
    obs.ac.abort()
    if (notifyDrop) {
      onDropObservedTurn(obs.sessionId, obs.turnId)
    }
  }

  function finalizeObservedTurn(obs, endReason, dshEndSeq = null) {
    if (!obs || obs.settled || obs.handedOff) return
    if (obs.heartbeatTimer) {
      clearInterval(obs.heartbeatTimer)
      obs.heartbeatTimer = null
    }
    // Flush any open question_resolved / host_approval before terminal done/error.
    obs.offQuestions?.()
    obs.offQuestions = null
    obs.translator.flushPendingApprovals()

    const state = obs.translator.getState()
    const reasonKind = String(endReason?.kind || state.turnEndReason || '')
    const endMeta = buildDshProvenance({
      dshCreatedAt: obs.dshCreatedAt,
      dshStartSeq: obs.dshStartSeq,
      dshEndSeq,
      dshTurn: obs.turnNumber,
    })
    if (reasonKind === 'aborted' && state.turnEndCancelKind === 'hook' && state.turnEndCancelReason === 'colabreel-turn-timeout') {
      obs.emitTurnEvent({ type: 'error', code: 'turn_timeout', message: '本轮对话超时，已自动停止', ...endMeta })
    } else if (obs.ac.signal.aborted || reasonKind === 'aborted' || reasonKind === 'cancelled' || reasonKind === 'forked') {
      obs.emitTurnEvent({ type: 'error', code: 'turn_stopped', message: '已停止生成', ...endMeta })
    } else if (reasonKind === 'interrupted') {
      obs.emitTurnEvent({ type: 'error', code: 'host_disconnected', message: '宿主连接中断，本轮未完成', ...endMeta })
    } else if (reasonKind === 'blocked' || (state.failed && isArchived(obs.sessionId))) {
      const code = isArchived(obs.sessionId) ? 'session_archived' : 'session_blocked'
      obs.emitTurnEvent({ type: 'error', code, message: 'DSH 阻止了这轮对话', ...endMeta })
    } else if (state.failed || reasonKind === 'error') {
      const errMsg = String(endReason?.error?.message || endReason?.message || state.errorMessage || '助手未完成')
      obs.emitTurnEvent({ type: 'error', code: 'model_error', message: errMsg, ...endMeta })
    } else {
      obs.emitTurnEvent({ type: 'done', message: state.answer, ...endMeta })
    }
    obs.settled = true
    cleanupObservedTurn(obs, { notifyDrop: false })
  }

  function openObservedTurn(sessionId, turnNumber, { dshCreatedAt = null, dshStartSeq = null } = {}) {
    const turnId = mintHexTurnId()
    const ac = new AbortController()
    activeTurnAborts.set(sessionId, ac)

    const obs = {
      sessionId,
      turnId,
      turnNumber: typeof turnNumber === 'number' ? turnNumber : null,
      dshCreatedAt: Number.isSafeInteger(dshCreatedAt) && dshCreatedAt >= 0 ? dshCreatedAt : null,
      dshStartSeq: Number.isSafeInteger(dshStartSeq) && dshStartSeq >= 0 ? dshStartSeq : null,
      ac,
      nextSeq: 0,
      startedEmitted: false,
      settled: false,
      handedOff: false,
      heartbeatTimer: null,
      offQuestions: null,
      translator: null,
      flushStarted(origin, user, command = null) {
        if (this.startedEmitted || this.settled || this.handedOff) return
        this.startedEmitted = true
        const startedEvent = {
          type: 'started',
          user: String(user || '继续对话'),
          origin,
          model: resolveActiveModel(sessionId),
          ...(command ? { command } : {}),
          ...buildDshProvenance({
            dshCreatedAt: this.dshCreatedAt,
            dshStartSeq: this.dshStartSeq,
            dshTurn: this.turnNumber,
          }),
        }
        const seq = this.nextSeq++
        emitHostTurn(sessionId, turnId, seq, startedEvent)
      },
      emitTurnEvent(event) {
        if (this.settled || this.handedOff) return
        if (event.type === 'heartbeat' && !this.startedEmitted) return
        if (!this.startedEmitted) {
          this.flushStarted('host', '继续对话')
        }
        const seq = this.nextSeq++
        emitHostTurn(sessionId, turnId, seq, event)
      },
      ensureQuestionsBound(agentHint = null) {
        if (this.offQuestions || this.settled || this.handedOff || !questions) return
        const agent = agentHint ?? getService(ctx, 'agents')?.get?.(sessionId)
        if (!agent) return
        this.offQuestions = questions.bind(
          agent,
          sessionId,
          turnId,
          (ev) => this.emitTurnEvent(ev),
          ac.signal,
          () => {},
          { interceptQuestions: () => Boolean(isBridgeConnected()) },
        )
      },
    }

    obs.translator = createTurnEventTranslator({
      emitEvent: (ev) => obs.emitTurnEvent(ev),
    })
    obs.ensureQuestionsBound()

    if (heartbeatIntervalMs > 0) {
      obs.heartbeatTimer = setInterval(() => {
        if (obs.settled || obs.handedOff || obs.ac.signal.aborted || !obs.startedEmitted) return
        obs.emitTurnEvent({ type: 'heartbeat' })
      }, heartbeatIntervalMs)
      obs.heartbeatTimer.unref?.()
    }

    openTurns.set(sessionId, obs)
    return obs
  }

  const offSessionEvent = ctx.on('session/event', (session, ev) => {
    const sessionId = session?.id ?? session?.header?.id
    if (!sessionId || !ev || !sessions.isOwnedSession(session)) return
    const kind = ev.type
    const data = ev.data || {}
    const evSeq = Number.isSafeInteger(ev.seq) && ev.seq >= 0 ? ev.seq : null

    if (kind === 'agent/inbox/spliced') {
      const bridgeClaim = activeBridgeTurns.get(sessionId)
      if (bridgeClaim) {
        if (!bridgeClaim.claimed && data?.target === 'next-turn') {
          bridgeClaim.awaitingOwnTurnStart = true
        }
        foldBridgeClaimSplice(bridgeClaim, data)
      }
      return
    }

    if (kind === 'command/run') {
      if (openTurns.has(sessionId) || activeBridgeTurns.has(sessionId) || activeBridgeCommands.has(sessionId)) return
      const commandId = typeof data.commandId === 'string' && data.commandId ? data.commandId : ''
      const name = String(data.name || '').replace(/^\/+/, '').trim()
      const args = String(data.args || '').trim()
      if (commandId && name) {
        pendingHostCommands.set(`${sessionId}:${commandId}`, {
          name,
          args,
          dshCreatedAt: resolveCreatedAt(sessionId, session),
          dshStartSeq: evSeq,
        })
      }
      return
    }

    if (kind === 'command/done') {
      const commandId = typeof data.commandId === 'string' && data.commandId ? data.commandId : ''
      const key = `${sessionId}:${commandId}`
      const pending = pendingHostCommands.get(key)
      pendingHostCommands.delete(key)
      if (!pending || activeBridgeCommands.has(sessionId)) return
      const turnId = mintHexTurnId()
      const user = pending.args ? `/${pending.name} ${pending.args}` : `/${pending.name}`
      const command = { name: pending.name, args: pending.args, source: 'command' }
      const dshCreatedAt = pending.dshCreatedAt ?? resolveCreatedAt(sessionId, session)
      emitHostTurn(sessionId, turnId, 0, {
        type: 'started',
        user,
        origin: 'host',
        model: resolveActiveModel(sessionId),
        command,
        ...buildDshProvenance({ dshCreatedAt, dshStartSeq: pending.dshStartSeq }),
      })
      const endMeta = buildDshProvenance({
        dshCreatedAt,
        dshStartSeq: pending.dshStartSeq,
        dshEndSeq: evSeq,
      })
      if (data.kind === 'error') {
        emitHostTurn(sessionId, turnId, 1, {
          type: 'error',
          code: 'model_error',
          message: String(data.text || `/${pending.name} 执行失败`),
          ...endMeta,
        })
      } else {
        emitHostTurn(sessionId, turnId, 1, {
          type: 'done',
          message: String(data.text || `已执行 /${pending.name}`),
          ...endMeta,
        })
      }
      return
    }

    if (kind === 'turn/start') {
      const bridgeClaim = activeBridgeTurns.get(sessionId)
      if (bridgeClaim && !bridgeClaim.claimed) {
        const head = bridgeClaim.preQueue[0]
        const headIsForeign = bridgeClaim.preQueue.length > 0 && head?.source?.rpcId !== bridgeClaim.turnId
        if (headIsForeign) {
          bridgeClaim.preQueue.shift()
          bridgeClaim.pendingClaimDeleteSkip += 1
          bridgeClaim.awaitingOwnTurnStart = true
          if (typeof data.turn === 'number') bridgeClaim.skippedForeignTurns.add(data.turn)
        } else {
          if (bridgeClaim.preQueue.length > 0) {
            bridgeClaim.preQueue.shift()
            bridgeClaim.pendingClaimDeleteSkip += 1
          }
          bridgeClaim.claimed = true
          bridgeClaim.claimedTurnNumber = typeof data.turn === 'number' ? data.turn : null
          if (evSeq !== null) bridgeClaim.claimedStartSeq = evSeq
          return
        }
      } else if (bridgeClaim && bridgeClaim.claimed) {
        if (bridgeClaim.claimedTurnNumber === null && typeof data.turn === 'number') {
          bridgeClaim.claimedTurnNumber = data.turn
        }
        if (bridgeClaim.claimedStartSeq === null && evSeq !== null) {
          bridgeClaim.claimedStartSeq = evSeq
        }
        return
      }
      if (openTurns.has(sessionId)) {
        finalizeObservedTurn(openTurns.get(sessionId), { kind: 'aborted' })
      }
      openObservedTurn(sessionId, data.turn, {
        dshCreatedAt: resolveCreatedAt(sessionId, session),
        dshStartSeq: evSeq,
      })
      return
    }

    const obs = openTurns.get(sessionId)
    if (!obs || obs.settled || obs.handedOff) return
    if (obs.turnNumber !== null && typeof data.turn === 'number' && data.turn !== obs.turnNumber) return
    obs.ensureQuestionsBound()

    if (kind === 'user/message') {
      const classified = classifyUserMessage(ev, { stripStudioPrefix: false })
      if (!classified) return
      if (
        (classified.sourceKind === 'user' || classified.sourceKind === 'retry')
        && classified.rpcId
        && activeBridgeTurns.get(sessionId)?.turnId === classified.rpcId
      ) {
        const bridgeClaim = activeBridgeTurns.get(sessionId)
        if (bridgeClaim && !bridgeClaim.claimed) {
          bridgeClaim.claimed = true
          bridgeClaim.claimedTurnNumber = obs.turnNumber
          if (obs.turnNumber !== null) {
            bridgeClaim.skippedForeignTurns?.delete(obs.turnNumber)
          }
          if (obs.dshStartSeq !== null) {
            bridgeClaim.claimedStartSeq = obs.dshStartSeq
          }
        }
        obs.handedOff = true
        cleanupObservedTurn(obs, { notifyDrop: true })
        return
      }
      if (!obs.startedEmitted) {
        const liveOrigin = classified.origin === 'studio' ? 'host' : classified.origin
        obs.flushStarted(liveOrigin, classified.user, classified.command ?? null)
      }
      return
    }

    if (kind === 'turn/end') {
      obs.translator.handleSessionEvent(ev)
      finalizeObservedTurn(obs, data.reason, evSeq)
      return
    }

    obs.translator.handleSessionEvent(ev)
  })

  const offAssistantStream = ctx.on('agent/assistant-stream', (payload) => {
    const streamAgent = payload?.agent
    const frame = payload?.frame
    const sessionId = streamAgent?.id ?? streamAgent?.session?.header?.id ?? streamAgent?.session?.id
    if (!sessionId || !frame || !sessions.isOwnedAgent(streamAgent)) return
    const obs = openTurns.get(sessionId)
    if (!obs || obs.settled || obs.handedOff) return
    if (obs.turnNumber !== null && typeof frame.turn === 'number' && frame.turn !== obs.turnNumber) return
    obs.ensureQuestionsBound(streamAgent)
    obs.translator.handleAssistantStream(frame)
  })

  const offAgentError = ctx.on('agent/error', (payload) => {
    const errAgent = payload?.agent
    const sessionId = errAgent?.id ?? errAgent?.session?.header?.id ?? errAgent?.session?.id
    if (!sessionId || !sessions.isOwnedAgent(errAgent)) return
    const obs = openTurns.get(sessionId)
    if (!obs || obs.settled || obs.handedOff) return
    if (obs.turnNumber !== null && typeof payload?.turn === 'number' && payload.turn !== obs.turnNumber) return
    obs.translator.handleAgentError(payload?.error)
  })

  function forgetSession(sessionId) {
    const obs = openTurns.get(sessionId)
    if (obs) {
      obs.handedOff = true
      cleanupObservedTurn(obs, { notifyDrop: true })
    }
    for (const key of [...pendingHostCommands.keys()]) {
      if (key.startsWith(`${sessionId}:`)) pendingHostCommands.delete(key)
    }
  }

  function dispose() {
    offSessionEvent?.()
    offAssistantStream?.()
    offAgentError?.()
    for (const obs of [...openTurns.values()]) {
      obs.handedOff = true
      cleanupObservedTurn(obs, { notifyDrop: true })
    }
    openTurns.clear()
    pendingHostCommands.clear()
  }

  return {
    openTurns,
    forgetSession,
    dispose,
  }
}
