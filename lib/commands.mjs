// Shared skill/command discovery helpers for DSH host reporting and turn dispatch.
import { getBridgeBus, getService } from './shared.mjs'

export function resolveStudioSkills(remoteSkills = getBridgeBus().getSkills()) {
  const merged = []
  const seen = new Set()
  if (Array.isArray(remoteSkills)) {
    for (const skill of remoteSkills) {
      if (!skill?.name || seen.has(skill.name)) continue
      seen.add(skill.name)
      merged.push(skill)
    }
  }
  return merged
}

export async function collectSkills(ctx) {
  const skills = resolveStudioSkills().map(({ name, description, source }) => ({ name, description, source }))
  const agents = getService(ctx, 'agents')
  const agentList = agents ? agents.list() : []
  for (const agent of agentList) {
    const registry = agent?.ctx?.get?.('skills')
    if (!registry?.list) continue
    try {
      for (const sk of await registry.list({ scope: agent })) {
        if (!sk?.name || skills.some((item) => item.name === sk.name)) continue
        skills.push({
          name: sk.name,
          description: String(sk.description || ''),
          source: String(sk.source || sk.provider || 'host'),
        })
      }
    } catch { /* ignore */ }
  }
  return skills
}

export function collectCommands(ctx, skills = []) {
  const seen = new Map()
  const addCommand = (raw, fallbackSource = 'host') => {
    const cmdName = String(raw?.name || '').replace(/^\/+/, '').trim()
    if (!cmdName || seen.has(cmdName)) return
    const hint = raw?.input?.hint ?? raw?.args_hint ?? raw?.argsHint ?? null
    const src = String(raw?.source || fallbackSource)
    seen.set(cmdName, {
      name: cmdName,
      description: String(raw?.description || ''),
      args_hint: typeof hint === 'string' && hint.trim() ? hint.trim() : null,
      source: src,
    })
  }

  const rootCommands = getService(ctx, 'commands')
  if (rootCommands && typeof rootCommands.list === 'function') {
    try {
      for (const item of rootCommands.list() || []) addCommand(item, 'host')
    } catch { /* ignore */ }
  }

  const agents = getService(ctx, 'agents')
  for (const agent of agents ? agents.list() : []) {
    try {
      const scoped = agent?.ctx?.get?.('commands')
      if (scoped && typeof scoped.list === 'function') {
        for (const item of scoped.list(agent) || []) addCommand(item, 'host')
      } else if (rootCommands && typeof rootCommands.list === 'function') {
        for (const item of rootCommands.list(agent) || []) addCommand(item, 'host')
      }
    } catch { /* ignore */ }
  }

  for (const sk of skills) {
    if (!sk?.name || seen.has(sk.name)) continue
    seen.set(sk.name, {
      name: sk.name,
      description: String(sk.description || ''),
      args_hint: null,
      source: 'skill',
    })
  }

  return [...seen.values()]
}
