import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { validatePrBody } from '../.github/scripts/check-pr-body.mjs'

test('validatePrBody rejects the unedited PR template', () => {
  const template = readFileSync(new URL('../.github/pull_request_template.md', import.meta.url), 'utf8')
  const errors = validatePrBody(template)
  assert.equal(errors.length, 2)
})

test('validatePrBody accepts valid tool impact and ColabReel commit/PR links', () => {
  const validRefs = [
    'https://github.com/M1nt-Ch0c0/ColabReel/commit/d08535083ed7920807d777542395199f251e6d63',
    'https://github.com/M1nt-Ch0c0/ColabReel/pull/93',
    'https://github.com/M1nt-Ch0c0/ColabReel/compare/v0.11.4...dev',
    'M1nt-Ch0c0/ColabReel#93',
    'M1nt-Ch0c0/ColabReel@d085350',
  ]
  for (const ref of validRefs) {
    const body = `
## 变更说明
补充 PR 校验。

## 对工具的影响
无工具变更（仅补充仓库 PR 模板与 CI 校验）。

## 关联 ColabReel 仓提交
- ${ref}
`
    assert.deepEqual(validatePrBody(body), [], `Expected ${ref} to pass`)
  }
})

test('validatePrBody preserves nested subsections and fenced code blocks inside required sections', () => {
  const nestedBody = `
## 对工具的影响

### 工具参数
新增 \`timeout_ms\` 上限说明。

\`\`\`md
## 示例代码块里的标题不应截断章节
\`\`\`

## 关联 ColabReel 仓提交

### 相关 PR
- https://github.com/M1nt-Ch0c0/ColabReel/pull/93
`
  assert.deepEqual(validatePrBody(nestedBody), [])
})

test('validatePrBody stops at same-or-higher heading so links in later sections do not satisfy required section', () => {
  const leakedLink = `
## 对工具的影响
无工具变更（仅调整校验逻辑）。

## 关联 ColabReel 仓提交

## 其他说明
- https://github.com/M1nt-Ch0c0/ColabReel/pull/93
`
  assert.equal(validatePrBody(leakedLink).length, 1)
})

test('validatePrBody rejects missing sections, empty tool impact, or unrelated links', () => {
  assert.equal(validatePrBody('just a quick fix').length, 2)

  const emptyImpact = `
## 对工具的影响
-

## 关联 ColabReel 仓提交
- https://github.com/M1nt-Ch0c0/ColabReel/pull/93
`
  assert.equal(validatePrBody(emptyImpact).length, 1)

  const wrongRepo = `
## 对工具的影响
新增 studio_foo 参数支持。

## 关联 ColabReel 仓提交
- https://github.com/other/repo/commit/1234567
`
  assert.equal(validatePrBody(wrongRepo).length, 1)
})
