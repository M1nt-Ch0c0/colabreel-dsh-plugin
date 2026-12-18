// Unified DSH stream/session event translator and permanent root SessionObserver.
// Projects autonomous `/goal` continuations, DSH Desktop/Web turns, and standalone host commands
// on bridge-owned sessions to ColabReel over `host_turn` frames with zero duplicate mapping logic.
import { randomBytes, randomUUID } from 'node:crypto'
import { getService } from './shared.mjs'

const SYNTHETIC_USER_SOURCE_KINDS = new Set([
  'runtime-context',
  'skill-catalog',
  'skill-invocation',
  'tool-goal',
  'user-approval',
  'user-question-reply',
])

const SYNTHETIC_USER_SOURCE_FORMS = new Set([
  'instructions',
  'catalog',
  'snapshot',
  'notice',
])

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
  if (!trimmed) return ''
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const key of ['summary', 'message', 'status']) {
        if (typeof parsed[key] === 'string' && parsed[key].trim()) {
          return parsed[key].trim().slice(0, 240)
        }
      }
    }
  } catch { /* non-JSON output */ }
  return trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed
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
  let failed = false
  let errorMessage = ''
  let turnEndReason = ''
  let segmentSeq = 0
  const pendingCalls = new Map()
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
    onActivity?.()
    if (kind === 'agent/error' || kind === 'session/error' || kind === 'turn/error') {
      failed = true
      errorMessage = String(data?.message || data?.error?.message || 'model_error')
    } else if (kind === 'turn/end') {
      turnEndReason = String(data?.reason?.kind || '')
      if (turnEndReason === 'error' && !errorMessage) {
        errorMessage = String(data?.reason?.error?.message || data?.reason?.message || 'model_error')
      }
    } else if (kind === 'assistant/message') {
      const message = data.message || {}
      const content = message.content
      const text = extractTextContent(content)
      const reasoningBlocks = extractReasoningBlocks(content)
      const hasToolCalls = Array.isArray(content) && content.some((part) => part?.type === 'tool-call')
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
        let args = data.args ?? data.arguments
        if (typeof args === 'string') {
          try { args = JSON.parse(args) } catch { args = null }
        }
        pendingCalls.set(callId, { name: toolName, args })
        onToolRunningChange?.(pendingCalls.size)
        emitEvent({ type: 'tool_call', name: toolName, call_id: callId, args })
      }
    } else if (kind === 'tool/result') {
      const msg = data.message || {}
      const callId = msg.toolCallId
      const tracked = pendingCalls.get(callId)
      if (tracked) {
        pendingCalls.delete(callId)
        onToolRunningChange?.(pendingCalls.size)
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
      failed,
      errorMessage,
      turnEndReason,
      pendingCallsCount: pendingCalls.size,
      pendingApprovalsCount: pendingApprovals.size,
    }
  }

  function dispose() {
    pendingApprovals.clear()
    pendingCalls.clear()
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

  function finalizeObservedTurn(obs, endReason) {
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
    if (obs.ac.signal.aborted || reasonKind === 'aborted' || reasonKind === 'cancelled') {
      obs.emitTurnEvent({ type: 'error', code: 'turn_stopped', message: '已停止生成' })
    } else if (reasonKind === 'blocked' || (state.failed && isArchived(obs.sessionId))) {
      const code = isArchived(obs.sessionId) ? 'session_archived' : 'session_blocked'
      obs.emitTurnEvent({ type: 'error', code, message: 'DSH 阻止了这轮对话' })
    } else if (state.failed || reasonKind === 'error') {
      const errMsg = String(endReason?.error?.message || endReason?.message || state.errorMessage || '助手未完成')
      obs.emitTurnEvent({ type: 'error', code: 'model_error', message: errMsg })
    } else {
      obs.emitTurnEvent({ type: 'done', message: state.answer })
    }
    obs.settled = true
    cleanupObservedTurn(obs, { notifyDrop: false })
  }

  function openObservedTurn(sessionId, turnNumber) {
    const turnId = mintHexTurnId()
    const ac = new AbortController()
    activeTurnAborts.set(sessionId, ac)

    const obs = {
      sessionId,
      turnId,
      turnNumber: typeof turnNumber === 'number' ? turnNumber : null,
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
        pendingHostCommands.set(`${sessionId}:${commandId}`, { name, args })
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
      emitHostTurn(sessionId, turnId, 0, {
        type: 'started',
        user,
        origin: 'host',
        model: resolveActiveModel(sessionId),
        command,
      })
      if (data.kind === 'error') {
        emitHostTurn(sessionId, turnId, 1, {
          type: 'error',
          code: 'model_error',
          message: String(data.text || `/${pending.name} 执行失败`),
        })
      } else {
        emitHostTurn(sessionId, turnId, 1, {
          type: 'done',
          message: String(data.text || `已执行 /${pending.name}`),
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
          return
        }
      } else if (bridgeClaim && bridgeClaim.claimed) {
        if (bridgeClaim.claimedTurnNumber === null && typeof data.turn === 'number') {
          bridgeClaim.claimedTurnNumber = data.turn
        }
        return
      }
      if (openTurns.has(sessionId)) {
        finalizeObservedTurn(openTurns.get(sessionId), { kind: 'aborted' })
      }
      openObservedTurn(sessionId, data.turn)
      return
    }

    const obs = openTurns.get(sessionId)
    if (!obs || obs.settled || obs.handedOff) return
    if (obs.turnNumber !== null && typeof data.turn === 'number' && data.turn !== obs.turnNumber) return
    obs.ensureQuestionsBound()

    if (kind === 'user/message') {
      if (ev.surfaceOp && ev.surfaceOp !== 'append') return
      const msg = (data.role === 'user' || data.source !== undefined || data.content !== undefined)
        ? data
        : (data.message || {})
      const source = msg.source
      if (isSyntheticUserMessageSource(source)) return
      if (
        (source?.kind === 'user' || source?.kind === 'retry')
        && source?.rpcId
        && activeBridgeTurns.get(sessionId)?.turnId === source.rpcId
      ) {
        const bridgeClaim = activeBridgeTurns.get(sessionId)
        if (bridgeClaim && !bridgeClaim.claimed) {
          bridgeClaim.claimed = true
          bridgeClaim.claimedTurnNumber = obs.turnNumber
        }
        obs.handedOff = true
        cleanupObservedTurn(obs, { notifyDrop: true })
        return
      }
      if (!obs.startedEmitted) {
        if (source?.kind === 'goal') {
          obs.flushStarted('goal', '继续执行目标')
        } else if (source?.kind === 'retry') {
          obs.flushStarted('retry', '继续生成')
        } else if (!source || source?.kind === 'user') {
          const rawContent = msg.content
          const cleanText = extractTextContent(rawContent).trim()
          const hasImageBlock = Array.isArray(rawContent) && rawContent.some((b) => b?.type === 'image')
          obs.flushStarted('host', cleanText || (hasImageBlock ? '发送了图片' : '继续对话'))
        } else {
          const cleanText = extractTextContent(msg.content).trim()
          obs.flushStarted('host', cleanText || '自动继续')
        }
      }
      return
    }

    if (kind === 'turn/end') {
      obs.translator.handleSessionEvent(ev)
      finalizeObservedTurn(obs, data.reason)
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
