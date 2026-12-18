// Shared skill/command discovery helpers for DSH host reporting and turn dispatch.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getBridgeBus, getService } from './shared.mjs'

export function bundledSkills(skillsDir) {
  if (!skillsDir || !existsSync(skillsDir)) return []
  const items = []
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const file = join(skillsDir, entry.name, 'SKILL.md')
    if (!existsSync(file)) continue
    try {
      const raw = readFileSync(file, 'utf8')
      const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
      let skillName = entry.name
      let description = ''
      if (match) {
        for (const line of match[1].split(/\r?\n/)) {
          const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/)
          if (!kv) continue
          const val = kv[2].trim().replace(/^['"]|['"]$/g, '')
          if (kv[1] === 'name') skillName = val
          if (kv[1] === 'description') description = val
        }
      }
      items.push({
        name: skillName,
        description: description || skillName,
        source: 'colabreel',
        path: file,
        content: raw.slice(match?.[0].length ?? 0).trim(),
        resourceBase: { kind: 'directory', path: join(skillsDir, entry.name) },
      })
    } catch { /* ignore unreadable skill */ }
  }
  return items
}

export function resolveStudioSkills(skillsDir, remoteSkills = getBridgeBus().getSkills()) {
  const merged = []
  const seen = new Set()
  if (Array.isArray(remoteSkills)) {
    for (const skill of remoteSkills) {
      if (!skill?.name || seen.has(skill.name)) continue
      seen.add(skill.name)
      merged.push(skill)
    }
  }
  for (const skill of bundledSkills(skillsDir)) {
    if (!skill?.name || seen.has(skill.name)) continue
    seen.add(skill.name)
    merged.push(skill)
  }
  return merged
}

export async function collectSkills(ctx, skillsDir) {
  const skills = resolveStudioSkills(skillsDir).map(({ name, description, source }) => ({ name, description, source }))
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
