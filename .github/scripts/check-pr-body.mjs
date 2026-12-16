import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const TOOL_IMPACT_HEADING = /^#{2,3}\s*对工具的影响\s*$/im
const CR_LINK_HEADING = /^#{2,3}\s*关联\s*(?:ColabReel|CR)\s*仓提交\s*$/im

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

function extractSection(body, headingRegex) {
  const normalized = String(body ?? '').replace(/\r\n/g, '\n')
  const match = headingRegex.exec(normalized)
  if (!match) return null
  const afterHeading = normalized.slice(match.index + match[0].length)
  const nextHeading = /\n#{1,3}\s+/.exec(afterHeading)
  const raw = nextHeading ? afterHeading.slice(0, nextHeading.index) : afterHeading
  return stripHtmlComments(raw).trim()
}

function hasSubstantiveText(text) {
  const meaningful = text
    .replace(/[-*•_`~>#[\]()]/g, ' ')
    .replace(/\s+/g, '')
  return meaningful.length >= 4
}

export function validatePrBody(body) {
  const errors = []
  const impact = extractSection(body, TOOL_IMPACT_HEADING)
  if (impact === null) {
    errors.push('PR 正文缺少「## 对工具的影响」章节。请使用 PR 模板并说明对 studio_* 工具的影响（或写明“无工具变更”及原因）。')
  } else if (!hasSubstantiveText(impact)) {
    errors.push('「## 对工具的影响」内容不能为空。请说明本次改动对 studio_* 工具/schema/提示词的影响，或说明“无工具变更”及原因。')
  }

  const crSection = extractSection(body, CR_LINK_HEADING)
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
