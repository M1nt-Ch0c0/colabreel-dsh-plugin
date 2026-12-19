import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const readLib = (name) => readFileSync(join(ROOT, 'lib', name), 'utf8')

test('A01: duplicate skills/ directory is removed and omitted from package.json files', () => {
  assert.equal(existsSync(join(ROOT, 'skills')), false, 'skills/ directory must not exist; ColabReel hello_ack.skills is SSOT')
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(Array.isArray(pkg.files), true)
  assert.equal(pkg.files.includes('skills'), false, 'package.json files must not include "skills"')
  const commandsSrc = readLib('commands.mjs')
  assert.doesNotMatch(commandsSrc, /\bbundledSkills\b/)
  assert.doesNotMatch(commandsSrc, /\bskillsDir\b/)
})

test('A02: lib/tools.mjs, lib/bridge-client.mjs, and scripts/sync-tool-schemas.mjs contain zero hardcoded studio_* tool names', () => {
  const checked = [
    ['lib/tools.mjs', readLib('tools.mjs')],
    ['lib/bridge-client.mjs', readLib('bridge-client.mjs')],
    ['scripts/sync-tool-schemas.mjs', readFileSync(join(ROOT, 'scripts', 'sync-tool-schemas.mjs'), 'utf8')],
  ]
  for (const [label, src] of checked) {
    assert.doesNotMatch(src, /['"`]studio_[a-z0-9_]+['"`]/, `${label} must not hardcode studio_* tool names`)
    assert.doesNotMatch(src, /\bstudio_rewrite_prompt\b/, `${label} must not reference studio_rewrite_prompt`)
  }
  const syncSrc = readFileSync(join(ROOT, 'scripts', 'sync-tool-schemas.mjs'), 'utf8')
  assert.doesNotMatch(syncSrc, /\bDEFAULT_BRIDGE_META\b/, 'sync-tool-schemas.mjs must not keep DEFAULT_BRIDGE_META')
})

test('A03: lib/handlers.mjs has zero per-turn ctx.on listeners, zero idle_timeout_seconds, zero bridgeClaim, and zero in-band prompt wrapper concatenation', () => {
  const handlersSrc = readLib('handlers.mjs')
  assert.doesNotMatch(handlersSrc, /ctx\.on\(\s*['"]session\/event['"]/, 'handlers.mjs must delegate session/event to SessionObserver')
  assert.doesNotMatch(handlersSrc, /ctx\.on\(\s*['"]agent\/assistant-stream['"]/, 'handlers.mjs must delegate agent/assistant-stream to SessionObserver')
  assert.doesNotMatch(handlersSrc, /ctx\.on\(\s*['"]agent\/error['"]/, 'handlers.mjs must delegate agent/error to SessionObserver')
  assert.doesNotMatch(handlersSrc, /\bidle_timeout_seconds\b/, 'handlers.mjs must not implement a duplicate idle timeout clock')
  assert.doesNotMatch(handlersSrc, /\bbridgeClaim\b/, 'handlers.mjs must not use bridgeClaim splice simulation')
  assert.doesNotMatch(handlersSrc, /\[当前界面上下文\]/, 'handlers.mjs must not concatenate [当前界面上下文] into sc.prompt')
  assert.doesNotMatch(handlersSrc, /本编辑器先前的对话记录/, 'handlers.mjs must not concatenate prior history into sc.prompt')
  assert.doesNotMatch(handlersSrc, /请使用技能|请按技能/, 'handlers.mjs must not rewrite skill commands into prose wrappers')
})

test('A04: lib/bridge-sessions.mjs uses systemPrompt.section for colabreel:studio and systemPrompt.context for colabreel:stage', () => {
  const sessionsSrc = readLib('bridge-sessions.mjs')
  assert.match(
    sessionsSrc,
    /ctx\.systemPrompt\.section\(\s*\{[\s\S]*?name:\s*'colabreel:studio'/,
    'colabreel:studio must be registered via ctx.systemPrompt.section',
  )
  assert.match(
    sessionsSrc,
    /ctx\.systemPrompt\.context\(\s*\{[\s\S]*?name:\s*'colabreel:stage'/,
    'colabreel:stage must be registered via ctx.systemPrompt.context',
  )
  assert.doesNotMatch(
    sessionsSrc,
    /ctx\.systemPrompt\.context\(\s*\{[\s\S]*?name:\s*'colabreel:studio'/,
    'colabreel:studio must not be registered via ctx.systemPrompt.context',
  )
  assert.doesNotMatch(sessionsSrc, /\bskillsDir\b/)
})

test('A05: lib/tool-schemas.mjs stays in sync with sibling ../ColabReel when present', (t) => {
  const colabReelDir = resolve(ROOT, '..', 'ColabReel')
  if (!existsSync(join(colabReelDir, 'draw_studio', 'workflows', 'tool_schema.py'))) {
    t.skip('Sibling ../ColabReel checkout not present')
    return
  }
  execFileSync(
    process.execPath,
    [join(ROOT, 'scripts', 'sync-tool-schemas.mjs'), '--colabreel', colabReelDir, '--check'],
    { cwd: ROOT, stdio: 'pipe', encoding: 'utf8' },
  )
})
