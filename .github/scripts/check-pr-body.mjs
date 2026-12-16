import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const TOOL_IMPACT_TITLE = /^对工具的影响$/i
const CR_LINK_TITLE = /^关联\s*(?:ColabReel|CR)\s*仓提交$/i

const CR_REF_PATTERNS = [
  /https?:\/\/github\.com\/M1nt-Ch0c0\/ColabReel\/commit\/[0-9a-f]{7,40}\b/i,
  /https?:\/\/github\.com\/M1nt-Ch0c0\/ColabReel\/pull\/\d+\b/i,
  /https?:\/\/github\.com\/M1nt-Ch0c0\/ColabReel\/compare\/[^\s)]+/i,
  /\bM1nt-Ch0c0\/ColabReel#\d+\b/i,
  /\bM1nt-Ch0c0\/ColabReel@[0-9a-f]{7,40}\b/i,
]

function stripHtmlComments(text) {
  return String(text ?? '').replace(/<!--[\s\S]*?-->/g, '')
}

function extractSection(body, titleRegex) {
  const cleaned = stripHtmlComments(String(body ?? '').replace(/\r\n/g, '\n'))
  const lines = cleaned.split('\n')

  let matchedLevel = 0
  let sectionLines = null
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  for (const line of lines) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fenceMatch) {
      const [, marker, rest] = fenceMatch
      if (!inFence) {
        if (!(marker[0] === '`' && rest.includes('`'))) {
          inFence = true
          fenceChar = marker[0]
          fenceLen = marker.length
        }
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && rest.trim() === '') {
        inFence = false
        fenceChar = ''
        fenceLen = 0
      }
      if (sectionLines !== null) sectionLines.push(line)
      continue
    }

    if (!inFence) {
      const headingMatch = /^\s{0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/.exec(line)
      if (headingMatch) {
        const level = headingMatch[1].length
        const title = headingMatch[2].trim()
        if (sectionLines === null) {
          if (level >= 2 && level <= 3 && titleRegex.test(title)) {
            matchedLevel = level
            sectionLines = []
          }
          continue
        }
        // Only terminate on headings of the same or higher level, preserving nested subsections.
        if (level <= matchedLevel) break
      }
    }

    if (sectionLines !== null) sectionLines.push(line)
  }

  return sectionLines === null ? null : sectionLines.join('\n').trim()
}

function hasSubstantiveText(text) {
  const meaningful = text
    .replace(/[-*•_`~>#[\]()]/g, ' ')
    .replace(/\s+/g, '')
  return meaningful.length >= 4
}

export function validatePrBody(body) {
  const errors = []
  const impact = extractSection(body, TOOL_IMPACT_TITLE)
  if (impact === null) {
    errors.push('PR 正文缺少「## 对工具的影响」章节。请使用 PR 模板并说明对 studio_* 工具的影响（或写明“无工具变更”及原因）。')
  } else if (!hasSubstantiveText(impact)) {
    errors.push('「## 对工具的影响」内容不能为空。请说明本次改动对 studio_* 工具/schema/提示词的影响，或说明“无工具变更”及原因。')
  }

  const crSection = extractSection(body, CR_LINK_TITLE)
  if (crSection === null) {
    errors.push('PR 正文缺少「## 关联 ColabReel 仓提交」章节。请附上对应的 M1nt-Ch0c0/ColabReel commit 或 PR 链接。')
  } else if (!CR_REF_PATTERNS.some((pattern) => pattern.test(crSection))) {
    errors.push(
      '「## 关联 ColabReel 仓提交」必须包含有效的 ColabReel 仓提交或 PR 链接' +
      '（如 https://github.com/M1nt-Ch0c0/ColabReel/commit/<sha>、.../pull/<num> 或 M1nt-Ch0c0/ColabReel#<num>）。',
    )
  }

  return errors
}

function readBodyFromEnv() {
  if (typeof process.env.PR_BODY === 'string') return process.env.PR_BODY
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (eventPath) {
    const payload = JSON.parse(readFileSync(eventPath, 'utf8'))
    return payload?.pull_request?.body ?? ''
  }
  return ''
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const errors = validatePrBody(readBodyFromEnv())
  if (errors.length > 0) {
    for (const err of errors) console.error(`::error::${err}`)
    process.exit(1)
  }
  console.log('PR body policy passed (tool impact + ColabReel reference verified).')
}
