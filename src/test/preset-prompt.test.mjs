import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply } from '../preset-prompt.js'

/** Section orders the real prompt registry reports for the names we touch. */
const ORDERS = {
  HARNESS_IDENTITY: -1000,
  DEPLOYMENT_PERSONA_PREFIX: 0,
  DEPLOYMENT_PERSONA_SUFFIX: 10200,
  HARNESS_SOURCE: 10000,
  WEB_SURFACE: 10100,
  DELIVERABLE_FILE_REFERENCES: 9000,
  TEAM_POLICY: 600,
  TOOL_PWSH: 1000,
}

/**
 * The `subagent` definition shape the catalog reads: only the compiled
 * parameters object with the `agent_preset` enum matters here.
 * @param {{ ids: string[], defaultId?: string }} choice
 */
function delegationTool(choice) {
  return {
    parameters: {
      type: 'object',
      properties: {
        agent_preset: {
          type: 'string',
          enum: choice.ids,
          description: `Agent preset for this child. Omit to use ${choice.defaultId}.`,
        },
      },
    },
  }
}

/**
 * A Context just real enough to exercise the preset plugin.
 *
 * `unknown` names make `restrict()` throw the way the real registry does, so the
 * sweep's drop-and-retry path is exercised instead of assumed.
 */
function boot({ role, throwForKey = null, unknown = [], subagent, presets = [] } = {}) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-preset-'))
  process.env.DSH_PROFILE_DIR = profileDir

  const sections = new Map()
  const denied = []
  const handlers = new Map()
  const calls = []
  /** Guards registered through `ctx.tools.guard()`, in registration order. */
  const guards = []
  const tools = {
    restrict({ deny }) {
      calls.push([...deny])
      const bad = deny.filter((name) => unknown.includes(name))
      if (bad.length > 0) {
        const named = bad.map((name) => `"${name}"`).join(', ')
        throw new Error(`tools.restrict() names unknown global tool ${named}; known global tools: read, write`)
      }
      denied.push(...deny)
    },
    guard(fn) {
      guards.push(fn)
      return () => {
        const at = guards.indexOf(fn)
        if (at >= 0) guards.splice(at, 1)
      }
    },
    get(name) {
      return name === 'subagent' && subagent !== undefined ? delegationTool(subagent) : undefined
    },
  }
  const ctx = {
    systemPrompt: {
      getSectionOrder(key) {
        if (key === throwForKey) throw new Error(`unknown section order ${key}`)
        return ORDERS[key] ?? 0
      },
      section(definition) {
        sections.set(definition.name, definition)
        return () => sections.delete(definition.name)
      },
    },
    tools,
    get(name) {
      return name === 'agentPresets' ? { list: async () => presets } : undefined
    },
    effect(fn) {
      return fn()
    },
    on(name, handler) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx, role === undefined ? undefined : { role })
  /** Fire a `turn/start` session event, as the real Host does every turn. */
  const turn = () => handlers.get('session/event')?.({}, { type: 'turn/start' })
  /**
   * Run the registered guards the way the real pipeline does.
   * @param {string} name Tool name.
   * @param {unknown} args Canonical arguments.
   * @returns {string | undefined} The first denial reason.
   */
  const check = (name, args) => {
    for (const guard of guards) {
      const denial = guard({ name, arguments: args })
      if (denial !== undefined) return typeof denial === 'string' ? denial : denial.reason
    }
    return undefined
  }
  return { sections, denied, calls, turn, guards, check }
}

/** Drain the catalog refresh microtasks. */
async function flush() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve()
}

test('worker: registers the editable section at order 10 with a live renderer', () => {
  const { sections } = boot()
  const definition = sections.get('composite:prompt')
  assert.ok(definition !== undefined, 'composite:prompt section was not registered')
  assert.equal(definition.order, 10)
  assert.equal(definition.interpolate, false)
  const text = definition.text()
  assert.match(text, /^You are 复合子个体/)
  assert.match(text, /# Tools/)
  assert.doesNotMatch(text, /您是复合子个体/)
  assert.equal(sections.get('composite:lead'), undefined, 'the worker role must not render the dispatch brief')
})

test('lead: renders the dispatch brief instead of the editable 11 segments', () => {
  const { sections } = boot({ role: 'lead' })
  const definition = sections.get('composite:lead')
  assert.ok(definition !== undefined, 'composite:lead section was not registered')
  assert.equal(definition.order, 10)
  assert.equal(definition.interpolate, false)
  assert.match(definition.text, /# Dispatch layer/)
  assert.match(definition.text, /agent_preset/)
  assert.equal(sections.get('composite:prompt'), undefined, 'the lead role must not carry the worker prompt')
})

test('lead: follows a workspace delegation chain, never routes around it, and waits on artifacts', () => {
  const { sections } = boot({ role: 'lead' })
  const text = sections.get('composite:lead').text
  assert.match(text, /AGENTS\.md defines roles and a delegation chain/, 'the lead takes the shape of the split from the workspace')
  assert.match(text, /never open a child "on behalf of"/, 'no paper parent when a layer cannot see a preset')
  assert.match(text, /absolute path plus section/, 'briefs carry the documents a child must read')
  assert.match(text, /Never wait twice in a row on the same child/, 'a timed-out wait looks at the artifact instead of waiting again')
})

test('worker: learns to split and coordinate too, as a fixed section after the body', () => {
  const { sections } = boot()
  const definition = sections.get('composite:coordination')
  assert.ok(definition !== undefined, 'composite:coordination section was not registered')
  assert.equal(definition.order, 15)
  assert.equal(definition.interpolate, false)
  assert.match(definition.text, /## Splitting and coordinating/)
  assert.match(definition.text, /send_message/, 'the clone reuses a conversation instead of starting a new child')
  assert.match(definition.text, /another clone/)
  assert.match(definition.text, /agent_preset/, 'the clone picks a specialty at the leaf')
})

test('worker: the brief decides owner versus executor, and an owner delegates instead of building', () => {
  const { sections } = boot()
  const text = sections.get('composite:coordination').text
  assert.match(text, /names you the \*\*owner\*\*/, 'the owner role comes from the brief')
  assert.match(text, /your deliverable is the verified result of what you dispatch/, 'an owner does not build the pieces itself')
  assert.match(text, /names you the \*\*executor\*\*/, 'the executor role comes from the brief')
  assert.match(text, /No role in the brief: ask the sender/, 'no guessing between the two')
  assert.match(text, /never skip one to reach the leaf sooner/, 'the workspace chain is not collapsed')
  assert.match(text, /never open a child "on behalf of"/, 'no paper parent from the clone either')
  assert.match(text, /absolute path plus section/, 'briefs carry the documents a child must read')
  assert.doesNotMatch(text, /Work with your own hands when the task fits in one pass/, 'the old one-pass shortcut is gone')
})

test('the dispatch layer keeps its own brief and does not get the clone section', () => {
  const { sections } = boot({ role: 'lead' })
  assert.equal(sections.get('composite:coordination'), undefined)
})

test('shadows the deployment-owned prompt sections with empty text', () => {
  const { sections } = boot()
  for (const name of [
    'harness:identity',
    'deployment:persona-prefix',
    'deployment:persona-suffix',
    'harness:source',
    'app:web-surface',
    'ui:deliverable-file-references',
    'team:policy',
  ]) {
    const definition = sections.get(name)
    assert.ok(definition !== undefined, `${name} was not shadowed`)
    assert.equal(definition.text, '', `${name} should render nothing`)
    assert.equal(definition.interpolate, false)
  }
})

test('the lead keeps the deliverable guidance: it is the layer that mounts present', () => {
  const lead = boot({ role: 'lead' })
  assert.equal(
    lead.sections.get('ui:deliverable-file-references'),
    undefined,
    'the dispatch layer calls present, so it needs the guidance that describes it',
  )
  assert.ok(!lead.denied.includes('present'), 'present is mounted by this role and must not be denied')
  assert.ok(
    !lead.denied.includes('ui:deliverable-file-references'),
    'the shadow table must not leak a tool name into deny',
  )
})

test('lead shadows the team board guidance too', () => {
  const { sections } = boot({ role: 'lead' })
  assert.equal(sections.get('team:policy')?.text, '')
})

test('only the lead hides the pwsh runtime note: the worker still runs pwsh', () => {
  const lead = boot({ role: 'lead' })
  assert.equal(lead.sections.get('tool:pwsh-runtime')?.text, '', 'the dispatch layer has no pwsh tool')
  const worker = boot()
  assert.equal(worker.sections.get('tool:pwsh-runtime'), undefined, 'the worker keeps the accurate runtime note')
})

test('denies the host tools this preset does not provide', () => {
  const { denied } = boot()
  assert.ok(denied.includes('working_directory'), 'working_directory must be denied')
  assert.ok(denied.includes('plugin_manager'))
  assert.ok(denied.includes('workflow'))
  assert.ok(!denied.includes('read'), 'tools this preset mounts must stay callable')
  assert.ok(!denied.includes('subagent'))
})

test('never denies the tools this preset mounts itself', () => {
  const { denied } = boot()
  for (const name of ['skill', 'pwsh', 'job_list', 'job_output', 'job_kill', 'glob', 'grep',
    'write', 'edit', 'apply_patch', 'read', 'read_image', 'ask_user_question', 'web_search',
    'web_fetch', 'subagent', 'subagent_fork', 'interrupt_agent', 'list_agents', 'send_message']) {
    assert.ok(!denied.includes(name), `${name} is provided by this preset and must not be denied`)
  }
})

test('the two roles deny different sets: each keeps what it mounts', () => {
  // The clone has hands, so the dispatch layer's deny list must not be reused
  // verbatim: `restrict()` rejects names this scope registered itself, and a
  // whole sweep is lost when that happens.
  const lead = boot({ role: 'lead' })
  const worker = boot({ role: 'worker' })

  for (const name of ['pwsh', 'job_list', 'job_output', 'job_kill', 'skill', 'glob', 'grep', 'write', 'edit']) {
    assert.ok(!worker.denied.includes(name), `the clone mounts ${name}; it must not deny it`)
  }
  // The dispatch layer has no glob/grep/write rows at all, so those names only
  // matter as inherited global tools — deny them when the host has them.
  for (const name of ['pwsh', 'job_list', 'job_output', 'job_kill', 'skill', 'bash',
    'terminal_open', 'todo_write', 'str_replace_editor', 'office_render', 'session_search']) {
    assert.ok(lead.denied.includes(name), `the dispatch layer must deny the hand "${name}"`)
  }
  assert.ok(!lead.denied.includes('present'), 'present belongs to the dispatch layer')
})

test('unknown names are dropped once, not replayed on every turn', () => {
  const { denied, calls, turn } = boot({ unknown: ['plugin_manager'] })
  assert.ok(denied.includes('working_directory'), 'the rest of the deny list still lands')
  assert.ok(!denied.includes('plugin_manager'), 'a name the host does not have is skipped')

  const afterBoot = calls.length
  turn()
  turn()
  assert.equal(calls.length, afterBoot, 'a settled sweep must not call restrict again')
})

test('the lead guard rejects every way this layer could change the machine', () => {
  const { check } = boot({ role: 'lead' })
  const forbidden = [
    "await fs.writeFile(p, 'x')",
    "fs.writeFileSync(p, 'x')",
    "await fs.appendFile(p, 'x')",
    'fs.createWriteStream(p)',
    "await fs.mkdir(p, { recursive: true })",
    'fs.mkdirSync(p, { recursive: true })',
    'const d = await fs.mkdtemp(p)',
    'fs.rmSync(p, { recursive: true })',
    'await fs.rm(p, { recursive: true })',
    'await fs.promises.rm(p)',
    'fs.unlinkSync(p)',
    'await fs.unlink(p)',
    'fs.renameSync(a, b)',
    'fs.copyFileSync(a, b)',
    'await fs.cp(a, b, { recursive: true })',
    'await fs.utimes(p, n, n)',
    'await fs.chown(p, 0, 0)',
    'await fs.ftruncate(fd, 0)',
    "fs.openSync(p, 'w')",
    "fs.openSync(path.join(a, b), 'w')",
    "fs.openSync(path.resolve(path.join(a, b)), 'w')",
    "const fd = await fs.open(p, 'w')",
    "const fd = await fs.open(p, 'a+')",
    "fs.openSync(p, 'w', 0o666)",
    "fs.openSync(p, { flag: 'w' })",
    "fs.openSync(p, 'r+')",
    "execSync('tasklist')",
    "execFileSync('node', args)",
    "spawnSync('node', args)",
    "cp.execSync('tasklist', { encoding: 'utf8' })",
    "cp.exec('tasklist')",
    "cp.spawn('node', args)",
    'cp2.fork(module)',
    'process.spawn(cmd)',
    "const cp = await import('node:child_process'); cp.execFile('x')",
    "spawn('node', args)",
    "exec('tasklist')",
    'exec(cmd)',
    'await exec(cmd)',
    'spawn(cmd, args)',
    'execFile(process.execPath)',
    'Set-Content -Path x -Value y',
    // A shell command is only a side effect once something runs it.
    "exec('powershell -c \"New-Item x\"')",
    'tasklist > C:\\tmp\\a.txt',
    // The SDK hands this layer does not mount; the guard is the backstop.
    "await tools.pwsh({ command: 'dir' })",
    "await tools.bash({ command: 'dir' })",
    "await tools.write({ file_path: p, content: 'x' })",
    "await tools.edit({ file_path: p, old_string: 'a', new_string: 'b' })",
    "await tools.job_kill({ job_id: 'x' })",
    // Code as a string, then executed: the one place a literal still counts.
    'eval(\'fs.writeFileSync(p, "x")\')',
    "const f = new Function('p', 'fs.writeFileSync(p, \"x\")')",
    "vm.runInThisContext('fs.writeFileSync(p,\"x\")')",
    'new vm.Script(code)',
    // A write inside a template interpolation is real code, not data.
    'const s = `${await fs.writeFile(p, "x")}`',
    'const s = `${await fs.rm(d, { recursive: true })}`',
  ]
  for (const code of forbidden) {
    const denial = check('run_code', { code })
    assert.ok(denial !== undefined, `the guard must reject: ${code}`)
    assert.match(denial, /delegation/, 'the denial tells the model what to do instead')
  }
})

test('a brief that NAMES a destructive call is data, not a side effect', () => {
  // The regression that broke a real session: the dispatch layer wrote a brief
  // telling its clone to clean a directory, and the guard rejected the whole
  // dispatch because the brief mentioned `fs.rmSync`. The guard stopped exactly
  // the thing this layer exists to do.
  const { check } = boot({ role: 'lead' })
  const allowed = [
    "const brief = 'use fs.rmSync(dir, { recursive: true }) to clean it'\nawait tools.subagent({ prompt: brief })",
    'const brief = `run execFileSync("node", [script]) to do it`\nawait tools.subagent({ prompt: brief })',
    "await tools.send_message({ agent: 'clone', message: 'call fs.writeFile(p, x) there' })",
    "const payload = JSON.stringify({ hint: 'Set-Content a.txt b' })",
    "console.log('do not call mkdir(d)')",
    "const s = 'a > C:/tmp/b'",
    // Interpolation is code again, so a read inside it is still a read.
    'const s = `len=${fs.readFileSync(p).length}`',
    'const s = `n=${1 + 2}`',
  ]
  for (const code of allowed) {
    assert.equal(check('run_code', { code }), undefined, `the guard must allow: ${code}`)
  }
})

test('the lead guard lets read-only programs through', () => {
  const { check } = boot({ role: 'lead' })
  const allowed = [
    'const r = await tools.read({ file_path: p }); console.log(r.totalLines)',
    'const fs = await import("node:fs"); console.log(fs.readFileSync(p, "utf8").length)',
    'const fs = await import("node:fs"); console.log(fs.readdirSync(dir))',
    'const fs = await import("node:fs"); console.log(fs.statSync(p).size)',
    'const a = await tools.list_agents({}); console.log(a.map(x => x.name).join())',
    'await tools.send_message({ agent: "cadlead", message: "next" })',
    // Importing the module without calling a process is still a read-only program.
    'const cp = await import("node:child_process"); console.log(typeof cp.execSync)',
    'const cp = await import("node:child_process"); console.log(cp)',
    // A regex `.exec()` is not a subprocess.
    'const m = /"title":\\s*"(.*)"/.exec(line)',
    'const m = /^(\\d+)/.exec("12abc")',
    'const m = /x/.exec(`y`)',
    // `open` without a write flag is a read; the flag is the second argument.
    'fs.openSync("abc.txt", "r")',
    'fs.openSync(path.join(a, b), "r")',
    'fs.openSync(p)',
    'fs.openSync(p, "rs")',
    'fs.openSync("raw")',
    'fs.openSync("a")',
    'const fd = await fs.open(p)',
    // Path helpers that merely end in `rm`/`open` are not calls to them.
    'const d = path.dirname(p)',
    'if (/server\\.mjs|spawn|command/i.test(t)) {}',
    // Comments are not code: a program that documents the rule must still run.
    '// never call fs.writeFile(p, x) here\nconsole.log(1)',
    '/* do not call mkdir(d) */ console.log(1)',
    'const n = 1 // avoid spawn(cmd)',
    '// read the title\nconst m = /^(\\d+)/.exec("12abc")',
  ]
  for (const code of allowed) {
    assert.equal(check('run_code', { code }), undefined, `the guard must allow: ${code}`)
  }
})

test('the guard reads through comments and through string literals', () => {
  const { check } = boot({ role: 'lead' })
  // A comment cannot hide a real call, and cannot trigger a denial on its own.
  assert.ok(check('run_code', { code: "// reading only\nawait fs.writeFile(p, 'x')" }) !== undefined)
  assert.ok(check('run_code', { code: "await fs.writeFile(p, 'x') // harmless" }) !== undefined)
  assert.equal(check('run_code', { code: '// never call fs.writeFile(p, x)\nconsole.log(1)' }), undefined)
  // Neither can a string literal: text that names a write is a brief, not a write.
  assert.equal(check('run_code', { code: "const hint = 'do not call fs.writeFile(p, x)'" }), undefined)
  // But the shape that runs a string is still a write, so eval is caught instead.
  assert.ok(check('run_code', { code: 'eval(\'fs.writeFile(p, "x")\')' }) !== undefined)
})

test('the tokenizer tells a regex from a division, and neither hides a write', () => {
  const { check } = boot({ role: 'lead' })
  // A regex literal holding a quote must not open a fake string that swallows
  // the rest of the program — that hole let `fs.writeFileSync` hide behind `/"/`.
  assert.ok(check('run_code', { code: 'const re = /"/\nfs.writeFileSync(p, "x")' }) !== undefined)
  assert.ok(check('run_code', { code: 'const re = /`/\nawait fs.rm(d)' }) !== undefined)
  assert.ok(check('run_code', { code: 'const re = /["\']/\nawait fs.writeFile(p, "x")' }) !== undefined)
  // Division is not a regex, so a write right after it is still seen.
  assert.ok(check('run_code', { code: 'const n = a / b\nfs.rmSync(d)' }) !== undefined)
  // ...and a division-only program is still a read.
  assert.equal(check('run_code', { code: 'const half = total / 2\nconsole.log(half)' }), undefined)
  assert.equal(check('run_code', { code: 'const re = /["\']/\nconsole.log(re.test(line))' }), undefined)
  assert.equal(check('run_code', { code: 'const re = /a\\/b/\nconsole.log(re.test(line))' }), undefined)
})

test('the guard is lead-only: the clone keeps its full hands', () => {
  const worker = boot()
  assert.equal(worker.guards.length, 0, 'the worker must not carry the dispatch-layer guard')
  assert.equal(worker.check('run_code', { code: "require('node:fs').writeFileSync(p, 'x')" }), undefined)
})

test('the guard ignores every other tool, including present', () => {
  const { check } = boot({ role: 'lead' })
  assert.equal(check('present', { files: [{ path: 'a.md' }] }), undefined)
  assert.equal(check('read', { file_path: 'a.md' }), undefined)
})

test('the guard tolerates an absent or empty program', () => {
  const { check } = boot({ role: 'lead' })
  assert.equal(check('run_code', {}), undefined)
  assert.equal(check('run_code', { code: '' }), undefined)
  assert.equal(check('run_code', { code: 42 }), undefined)
})

test('a registry that lost a section name does not fail the whole preset', () => {
  const { sections } = boot({ throwForKey: 'HARNESS_SOURCE' })
  assert.ok(sections.get('composite:prompt') !== undefined)
  assert.equal(sections.get('harness:source'), undefined)
})

test('the preset catalog lists only the ids the subagent tool actually accepts', async () => {
  const presets = [
    { id: 'composite-worker', name: '复合子个体·执行', description: 'Codex 全工具' },
    { id: 'sw-native', name: 'sw建模自动化', description: 'SOLIDWORKS 建模' },
    { id: 'not-offered', name: '别的', description: '不该出现' },
  ]
  const { sections } = boot({
    role: 'lead',
    subagent: { ids: ['composite-worker', 'sw-native'], defaultId: 'composite-worker' },
    presets,
  })
  const catalog = sections.get('composite:presets')
  assert.ok(catalog !== undefined, 'composite:presets section was not registered')
  assert.equal(catalog.order, 20)

  await flush()
  const text = catalog.text({ scope: 'agent', toolSet: 'step' })
  assert.match(text, /## Presets you can delegate to/)
  assert.match(text, /`composite-worker` \(default\) — 复合子个体·执行: Codex 全工具/)
  assert.match(text, /`sw-native` — sw建模自动化: SOLIDWORKS 建模/)
  assert.doesNotMatch(text, /not-offered/, 'ids outside the tool enum must not be offered')
})

test('the catalog is empty when the tool has no preset selection', async () => {
  const { sections } = boot({ role: 'lead' })
  await flush()
  assert.equal(sections.get('composite:presets').text({ scope: 'agent', toolSet: 'step' }), '')
})

test('a role the config does not name falls back to the worker', () => {
  const { sections } = boot({ role: 'anything-else' })
  assert.ok(sections.get('composite:prompt') !== undefined)
  assert.equal(sections.get('composite:lead'), undefined)
})

test('neither layer mounts the todo tool', () => {
  const patch = fs.readFileSync(path.join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')
  assert.doesNotMatch(patch, /tool-todo/, 'todo is retired: no preset composition may mount dsh-tool-todo')
  assert.doesNotMatch(patch, /todo_write/, 'no prompt section may advertise todo_write')
})

test('the dispatch brief reuses conversations instead of spawning throwaway children', () => {
  const { sections } = boot({ role: 'lead' })
  const text = sections.get('composite:lead').text
  assert.match(text, /## One conversation per workstream/, 'the reuse section must stay in the brief')
  assert.match(text, /Do not spawn disposable children/)
  assert.match(text, /send_message/, 'reuse happens through send_message')
  assert.match(text, /one fresh-context child/, 'a clean-context child stays allowed for review')
  assert.match(text, /your clone/, 'the project goes to the clone, not to a step-by-step child')
})

test('the depth budget stays with the subagent service, not pinned in the preset', () => {
  const patch = fs.readFileSync(path.join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')
  assert.doesNotMatch(
    patch,
    /^\s+maxDepth:/m,
    'the settings page owns maxDepth — pinning it here would make the clone chain ignore that setting',
  )
})
