// 一次性自检：读基线 asset，检查重复句、工具名、禁用措辞与关键规则唯一性。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const asset = JSON.parse(readFileSync(join(HERE, '..', 'assets', 'prompt.default.json'), 'utf8'))
const entries = asset.order.map((id) => ({ id, en: asset.segments[id].en, zh: asset.segments[id].zh }))
const problems = []

// 1. 跨段重复行（>=40 字符、去空白后比较）
const seen = new Map()
for (const { id, en } of entries) {
  for (const raw of en.split('\n')) {
    const line = raw.trim().replace(/^[-*\d.]+\s*/, '')
    if (line.length < 40) continue
    if (seen.has(line)) problems.push(`duplicate line in ${seen.get(line)} and ${id}: ${line.slice(0, 70)}…`)
    else seen.set(line, id)
  }
}

// 2. 提到的工具名必须都在预设工具面内
const SURFACE = new Set([
  'run_code', 'read', 'write', 'edit', 'apply_patch', 'read_image', 'glob', 'grep', 'pwsh',
  'job_list', 'job_output', 'job_kill', 'web_search', 'web_fetch', 'skill',
  'ask_user_question', 'exit_plan_mode', 'subagent', 'subagent_fork', 'send_message', 'wait_agent',
  'list_agents', 'interrupt_agent', 'create_goal', 'get_goal', 'update_goal', 'list_subagent_models',
])
const NAMES = /(?:^|[\s`(])([a-z][a-z0-9_]{2,})(?=[`(]|\s|$)/gu
const mentioned = new Set()
for (const { en } of entries) for (const m of en.matchAll(NAMES)) if (m[1].includes('_') || m[1] === 'pwsh') mentioned.add(m[1])
for (const name of mentioned) {
  if (!SURFACE.has(name) && !['file_path', 'old_string', 'new_string', 'timeout_ms', 'timeoutms'].includes(name)) {
    problems.push(`unknown tool-ish name: ${name}`)
  }
}

// 3. 每个工具最多在一处被"教怎么调用"，机制措辞不得复述注入层
for (const banned of ['TypedDict', 'docstring', 'asyncio', 'Program-only SDK bindings', 'only tool you can call directly']) {
  for (const { id, en } of entries) if (en.includes(banned)) problems.push(`${id} repeats injected-layer wording: ${banned}`)
}

// 4. 同一条规则只出现一次
const count = (needle) => entries.reduce((n, e) => n + (e.en.split(needle).length - 1), 0)
for (const [needle, max] of [['never repurpose', 1], ['Promise.all', 2], ['60 seconds', 1], ['exit_plan_mode', 1]]) {
  const n = count(needle)
  if (n > max) problems.push(`"${needle}" appears ${n} times (max ${max})`)
}

// 5. 链接语法与中文一致性
const final = asset.segments.final
for (const [label, text] of [['final.en', final.en], ['final.zh', final.zh]]) {
  if (!text.includes('#L12')) problems.push(`${label} lost the #L line suffix`)
  if (text.includes(':12)')) problems.push(`${label} still uses the colon line suffix`)
}
// 6. en/zh 段落数一致（每段的粗结构）
for (const { id, en, zh } of entries) {
  const enBlocks = en.split('\n\n').length
  const zhBlocks = zh.split('\n\n').length
  if (Math.abs(enBlocks - zhBlocks) > 1) problems.push(`${id}: en has ${enBlocks} blocks, zh has ${zhBlocks}`)
}

console.log(problems.length === 0 ? 'SELF-CHECK OK' : `SELF-CHECK FAILED (${problems.length})`)
for (const p of problems) console.log(' -', p)
console.log(`segments=${asset.order.length} chars=${asset.order.reduce((n, id) => n + asset.segments[id].en.length, 0)}`)
