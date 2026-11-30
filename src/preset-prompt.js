/**
 * 复合子个体 的提示词作用面（只在 preset 作用域内生效）。
 *
 * 两个角色，由预设声明里的 `config.role` 选择：
 *
 *   · `lead`（第一层「调度层」）：固定的调度简报 + 实时预设目录。这一层
 *     只看不改：留了只读的 read / read_image 与联网 web_search / web_fetch，
 *     写、搜索树、终端、后台作业、技能一概不挂，所以也没有它们的提示词与工具
 *     注入——正文不是 11 段，而是「怎么派活」。
 *   · `worker`（第二层「执行层」，默认）：可编辑的 11 段正文 + 固定的统分守则；
 *     Codex 全工具。
 *
 * 两个角色共同做三件事：
 *   1) 遮蔽宿主段：身份、部署人设、DSH checkout、Web 外壳、交付文件引用，
 *      以及团队任务板的 `team:policy`——本预设不挂团队任务工具，不遮的话
 *      团队模式一开，模型会被告知有一批被 deny 的工具。
 *   2) 收敛工具面：把本预设不提供的宿主全局工具 deny 掉。`run_code` 的 SDK
 *      是按「可见工具」生成的，deny 同时决定了模型在程序里能看见什么。
 *   3) （仅 lead）按 `subagent` 工具里真实的 `agent_preset` 枚举渲染预设目录，
 *      描述取自运行中的预设注册表，所以新增/改名预设不需要改提示词。
 *
 * 为什么 `text` 不按 preset id 做守卫：本插件挂在 preset 内部的 composition 里，
 * 它的 section 本来就只属于这个 preset 的作用域。加守卫只会多一个「守卫判断出错
 * → 整段提示词变空」的失败模式。若哪天把这行挪到 profile 级，需要重新设计。
 */
import { resolveDataDir } from './data-dir.js'
import { createStore } from './prompt-store.js'

export const name = 'composite-prompt-section'

/** 依赖：提示词注册表 + 工具表（用来 deny，也用来读 `agent_preset` 枚举）。 */
export const inject = ['systemPrompt', 'tools']

/**
 * 遮蔽表：真实段名 + 排序表 key（`getSectionOrder` 只认 key）+ 替换文本。
 * 空字符串在渲染时整段被丢掉。
 */
const SHADOWED = [
  // 身份由本预设自己的段提供（"You are 复合子个体 …"），不要双身份。
  ['harness:identity', 'HARNESS_IDENTITY', ''],
  // 基础组合的部署级人设前后缀（"You are a coding agent powered by …"）也置空。
  ['deployment:persona-prefix', 'DEPLOYMENT_PERSONA_PREFIX', ''],
  ['deployment:persona-suffix', 'DEPLOYMENT_PERSONA_SUFFIX', ''],
  // 「这个 checkout 只用来检查 DSH 本身」——属于部署事实，不是 agent 的人设。
  ['harness:source', 'HARNESS_SOURCE', ''],
  // Vite / pnpm dev:web / 别另起服务器——本预设不管 Web 外壳。
  ['app:web-surface', 'WEB_SURFACE', ''],
  // 团队任务板：本预设不挂 tool-agent-team，四个 team_task_* 也在下面被 deny。
  // 该段只按「团队模式开没开」判断，不看工具是否可见，所以必须一并遮蔽。
  ['team:policy', 'TEAM_POLICY', ''],
]

/**
 * 只在执行层遮蔽：`present` 的交付指导。
 * 执行层不挂 `present`（交付由调度层统一对用户声明），留着这段会教它调一个不存在的工具。
 * 调度层反过来**保留**这一段——它现在会挂 `present`，正需要它。
 */
const WORKER_ONLY_SHADOWED = [['ui:deliverable-file-references', 'DELIVERABLE_FILE_REFERENCES', '']]

/**
 * 只在第一层遮蔽：`dsh-win-pwsh7` 的「pwsh 跑在哪个 PowerShell 7」说明。
 * 它是**宿主级**段、不看工具可见性，而调度层根本没有 pwsh；执行层需要它，所以不遮。
 */
const LEAD_ONLY_SHADOWED = [['tool:pwsh-runtime', 'TOOL_PWSH', '']]

/**
 * 每个角色**自己在预设作用域里挂载**的工具名。
 *
 * `tools.restrict()` 只认全局/继承来的名字：对本作用域内注册的同名工具会报
 * `unknown global tool`，整轮 sweep 都会被拖垮（或者更糟，把这个名字记进
 * `absent` 后再也不重试）。所以挂了的必须从 deny 表里摘掉，而且两个角色要各
 * 自列全——执行层挂着 pwsh / 作业 / 技能，那些名字对它不是「宿主继承来的」。
 */
const MOUNTED_BY_ROLE = {
  lead: [
    'read',
    'read_image',
    'web_search',
    'web_fetch',
    'present',
    'subagent',
    'send_message',
    'list_agents',
    'wait_agent',
    'interrupt_agent',
    'ask_user_question',
    'create_goal',
    'get_goal',
    'update_goal',
    'exit_plan_mode',
  ],
  worker: [
    'read',
    'read_image',
    'write',
    'edit',
    'apply_patch',
    'glob',
    'grep',
    'pwsh',
    'job_list',
    'job_output',
    'job_kill',
    'web_search',
    'web_fetch',
    'ask_user_question',
    'skill',
    'subagent',
    'subagent_fork',
    'send_message',
    'list_agents',
    'wait_agent',
    'interrupt_agent',
    'create_goal',
    'get_goal',
    'update_goal',
    'exit_plan_mode',
  ],
}

/**
 * 调度层的只读护栏：在 `run_code` 的程序里出现这些写法就拒绝执行。
 *
 * 为什么要硬拦：`run_code` 跑的是一个完整的 Node 进程，`fs`/`child_process` 都在，
 * 光靠提示词说「这一层只看不改」是可被一次 `fs.writeFileSync` 证伪的——实测过，
 * 模型会先试探性地写一个文件确认「原来能写」，然后就开始自己动手改工程。
 * `ctx.tools.guard()` 是单调同步守卫，`tools/pre-execute` 之后才跑，任何插件都无法
 * 把它翻回允许，所以这条挡得住「知道不该、但忍不住」。
 *
 * 它挡的是**带副作用的具体写法**，不是完备的沙箱：`eval` 之类能绕过去。要真沙箱
 * 得换执行器；这里的目标是让越权在第一步就撞墙并收到「该派工」的指路。
 *
 * 精度也是设计目标：只 import 了 `node:child_process` 却没调用进程的读程序要放行，
 * 否则「读文件时顺手多写一个 import」就会被拒，模型只会学会换写法而不是学会派工。
 * 所以这里认的是**进程调用本身**（同步三兄弟、`cp.exec(...)` 这类别名调用、以及
 * 裸 exec/spawn），不是那个模块名。
 *
 * 匹配前先 `analyse()` 把注释与字面量内容分出去：规则全是字面匹配，注释里写一句
 * `// never call fs.writeFile here`、或者工单里写一句「用 fs.rmSync 删掉」都能把
 * 整个程序挡下来——那是最容易被「学会」的假信号，而且实盘拦掉过**本该做的派工**。
 */

/**
 * 把一段 `run_code` 程序拆成两份**非执行**文本：注释、字符串内容、正则内容都
 * 不属于「这段文字会不会被执行」，只有代码属于。
 *
 * 为什么必须这么做：这一层最常见的动作是**写工单**——把
 * `fs.rmSync(path, { recursive: true })` 这句话作为**给别人看的文本**放进
 * `tools.subagent({ prompt })` 的简报里。那是数据，不是这一层在删文件。实盘就
 * 被这条挡过一次：调度层写好简报、准备派执行层去清理目录，护栏却因为简报里
 * 提到 `fs.rmSync` 而拒绝了整个派工——**拦住的恰好是本该做的事**。
 *
 * 反过来，只要把字符串整体当数据就漏了：正则字面量里的引号（`/"/`、`` /`/ ``）
 * 会骗过朴素的扫描器，让它以为后面全是字符串，于是紧跟其后的 `fs.writeFileSync`
 * 就隐身了——实测确实漏。所以这里不是「抹字符串」的小工具，而是一个同时认得
 * **注释 / 单双引号 / 模板 / 正则（含字符类）** 的令牌扫描器。
 *
 * 返回两份：
 *   · `plain` —— 只去掉注释，字面量原样。给 `opensForWrite` 用：`open(p, 'w')`
 *     的 flag 就是字符串内容，抹掉就没法判读写了。
 *   · `bare`  —— 注释去掉、字符串与正则的**内容**抹成空格（模板的 `${…}` 是
 *     代码，保留）。给所有关键词规则用。
 *
 * 边界处理一律偏向「当作代码」（即偏向拦截）：未闭合的字面量在行尾结束，
 * 不认识的 `/` 按除法处理。宁可多问一句，也不能让一个写操作因为标点而隐身。
 *
 * @param {string} code - 原始程序。
 * @returns {{ plain: string, bare: string }} 两份同长文本（换行位置保持不变）。
 */
function analyse(code) {
  let plain = ''
  let bare = ''
  /** 模板插值：每层记录它内部 `{` 的深度；非空表示当前在插值（=代码）里。 */
  const braces = []
  /** 扫描状态。 */
  let state = 'code'
  const emit = (forPlain, forBare) => {
    plain += forPlain
    bare += forBare
  }

  /** 上一个有意义字符是标识符的一部分时，`/` 更可能是除号而不是正则开头。 */
  const REGEX_KEYWORDS = new Set([
    'return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'new', 'do', 'else',
    'yield', 'await', 'throw', 'instanceof',
  ])
  const regexAllowed = (at) => {
    let cursor = at - 1
    while (cursor >= 0 && /\s/.test(code[cursor])) cursor -= 1
    if (cursor < 0) return true
    const previous = code[cursor]
    // 标识符/数字/右括号之后是除号；关键字之后是正则。
    if (!/[A-Za-z0-9_$)\]]/.test(previous)) return true
    let start = cursor
    while (start >= 0 && /[A-Za-z0-9_$]/.test(code[start])) start -= 1
    return REGEX_KEYWORDS.has(code.slice(start + 1, cursor + 1))
  }

  for (let at = 0; at < code.length; at += 1) {
    const char = code[at]
    const next = code[at + 1]

    if (state === 'line') {
      if (char === '\n') { state = 'code'; emit('\n', '\n') } else emit(' ', ' ')
      continue
    }
    if (state === 'block') {
      if (char === '*' && next === '/') { state = 'code'; at += 1; emit('  ', '  ') }
      else if (char === '\n') emit('\n', '\n')
      else emit(' ', ' ')
      continue
    }
    if (state === 'single' || state === 'double') {
      const closer = state === 'single' ? "'" : '"'
      if (char === '\\') {
        const escaped = code[at + 1]
        at += 1
        emit(char + (escaped ?? ''), escaped === '\n' ? '\n' : '  ')
        continue
      }
      if (char === closer) { state = 'code'; emit(char, char); continue }
      // 单双引号不能跨行：行尾即视为闭合，免得一个撇号吃掉整段后文。
      if (char === '\n') { state = 'code'; emit('\n', '\n'); continue }
      emit(char, ' ')
      continue
    }
    if (state === 'template') {
      if (char === '\\') {
        const escaped = code[at + 1]
        at += 1
        emit(char + (escaped ?? ''), escaped === '\n' ? '\n' : '  ')
        continue
      }
      if (char === '`') { state = 'code'; emit(char, char); continue }
      if (char === '$' && next === '{') {
        braces.push(0)
        state = 'code'
        at += 1
        emit('${', '${')
        continue
      }
      emit(char, char === '\n' ? '\n' : ' ')
      continue
    }
    if (state === 'regex' || state === 'regexClass') {
      if (char === '\\') {
        const escaped = code[at + 1]
        at += 1
        emit(char + (escaped ?? ''), escaped === '\n' ? '\n' : '  ')
        continue
      }
      // 正则不能跨行：行尾即视为未闭合，立刻回到代码态。
      if (char === '\n') { state = 'code'; emit('\n', '\n'); continue }
      if (state === 'regex' && char === '[') { state = 'regexClass'; emit(char, ' '); continue }
      if (state === 'regexClass' && char === ']') { state = 'regex'; emit(char, ' '); continue }
      if (state === 'regex' && char === '/') { state = 'code'; emit(char, char); continue }
      emit(char, ' ')
      continue
    }

    // ── 代码态 ──
    if (char === '/' && next === '/') { state = 'line'; at += 1; emit('  ', '  '); continue }
    if (char === '/' && next === '*') { state = 'block'; at += 1; emit('  ', '  '); continue }
    if (char === '/' && regexAllowed(at)) { state = 'regex'; emit('/', '/'); continue }
    if (char === "'") { state = 'single'; emit(char, char); continue }
    if (char === '"') { state = 'double'; emit(char, char); continue }
    if (char === '`') { state = 'template'; emit(char, char); continue }
    if (braces.length > 0) {
      if (char === '{') braces[braces.length - 1] += 1
      else if (char === '}') {
        if (braces[braces.length - 1] === 0) {
          braces.pop()
          state = 'template'
          emit('}', '}')
          continue
        }
        braces[braces.length - 1] -= 1
      }
    }
    emit(char, char)
  }
  return { plain, bare }
}
/**
 * `fs.open(path, flag)` 的写模式判断。
 *
 * 这个不能用正则：flag 是第二个实参，前面的路径表达式可能自带好几层括号
 * （`path.resolve(path.join(a, b))`），正则要么写不全、要么把文件名里的字母
 * 当成 flag（`openSync("abc.txt", 'r')` 曾经被误拦）。所以这里先找到这个调用的
 * 右括号，再把它内部的每个引号字符串当候选 flag 检查。
 *
 * 读模式（`r`、`rs`）放行；含 `w`/`a`/`+` 的（`w`、`wx`、`w+`、`a`、`a+`、`r+`、
 * `as`…）都要写权限。
 *
 * flag 是**第二个实参**，可能是字符串，也可能在 options 对象的 `flag` 字段里
 * （`open(p, { flag: 'w' })`）；第三个参数是 mode，不影响判断。没有第二个实参时
 * `open(path)` 是读。所以先按顶层逗号切出实参，再只认第 2 个实参的形态——不能
 * 「找最后一个字符串」：`openSync("raw")` 的文件名恰好只由这些字母组成，
 * 也不能「找任意字符串」：`openSync(p, 'w', 0o666)` 的 flag 不是最后一个实参。
 */
const WRITE_FLAG_HINT = /[wa+]/

/** 一个 flag 字符串是否要求写权限。@param {string} flag @returns {boolean} */
const isWriteFlag = (flag) => /^[rwasx]{1,4}\+?$/.test(flag) && WRITE_FLAG_HINT.test(flag)

/** 把 `open(...)` 括号内的文本按顶层逗号切开。@param {string} text @returns {string[]} */
function splitArgs(text) {
  const args = []
  let current = ''
  let depth = 0
  let quote = ''
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]
    if (quote !== '') {
      current += char
      if (char === '\\') {
        at += 1
        if (at < text.length) current += text[at]
      } else if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      current += char
      continue
    }
    if (char === '(' || char === '[' || char === '{') depth += 1
    else if (char === ')' || char === ']' || char === '}') depth -= 1
    if (char === ',' && depth === 0) {
      args.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current.trim().length > 0) args.push(current)
  return args.map((arg) => arg.trim())
}

/** @param {string} code @returns {boolean} */
function opensForWrite(code) {
  for (const match of code.matchAll(/\b(?:fs'?s?\.)?open(Sync)?\s*\(/g)) {
    const from = match.index + match[0].length
    let depth = 1
    let end = code.length
    for (let at = from; at < code.length; at += 1) {
      const char = code[at]
      if (char === '(') depth += 1
      else if (char === ')') {
        depth -= 1
        if (depth === 0) {
          end = at
          break
        }
      }
    }
    const args = splitArgs(code.slice(from, end))
    if (args.length < 2) continue
    const second = args[1]
    // `open(p, 'w')` / `open(p, 'w', 0o666)`
    const literal = /^["'`]([^"'`]*)["'`]$/.exec(second)
    if (literal !== null) {
      if (isWriteFlag(literal[1])) return true
      continue
    }
    // `open(p, { flag: 'w' })`
    const nested = /\bflag\s*:\s*["'`]([^"'`]*)["'`]/.exec(second)
    if (nested !== null && isWriteFlag(nested[1])) return true
  }
  return false
}

const LEAD_FORBIDDEN = [
  [/\bwriteFile(Sync)?\s*\(/, 'writing a file'],
  [/\bappendFile(Sync)?\s*\(/, 'appending to a file'],
  [/\bcreateWriteStream\s*\(/, 'opening a write stream'],
  [/\b(mkdir|mkdirSync|mkdtemp|mkdtempSync)\s*\(/, 'creating a directory'],
  [/\b(rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync)\s*\(/, 'deleting a file'],
  [/\b(rename|renameSync|copyFile|copyFileSync|cp|cpSync|symlink|symlinkSync|chmod|chmodSync|chown|chownSync|truncate|truncateSync|ftruncate|ftruncateSync|utimes|utimesSync)\s*\(/, 'changing a file'],
  [opensForWrite, 'opening a file for writing'],
  [/\b(execSync|execFileSync|spawnSync)\s*\(/, 'starting a process'],
  [/\b(?:cp|child|childProcess|cpPromise|process)\s*\.\s*(exec|execFile|spawn|fork)\s*\(/, 'starting a process'],
  // 任意接收者的 spawn / execFile / fork：这三个名字没有别的高频用途（`.exec` 有，
  // 正则在用，所以 `.exec` 只认上面那几个 child_process 惯用别名）。
  [/\b\w+\s*\.\s*(spawn|execFile|fork)\s*\(/, 'starting a process'],
  [/(?:^|[^.\w$])(?:exec|execFile|spawn|fork)\s*\(/m, 'starting a process'],
  [/\b(Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Start-Process)\b/, 'running a shell command'],
  [/>\s*[A-Za-z]:[\\/]/, 'redirecting output into a file'],
  // 通过 SDK 调「手」类工具本身。这一层没有挂它们（在 deny 表里），所以这些绑定
  // 通常根本不存在；但护栏是兜底：真调到了就说明 deny 没生效，宁可在这里拒。
  // 注意这是在**抹掉字符串之后**的代码上匹配，所以命令内容藏没藏都一样。
  [/\btools\s*\.\s*(pwsh|bash)\s*\(/, 'running a shell command'],
  [/\btools\s*\.\s*(write|edit|apply_patch|str_replace_editor)\s*\(/, 'writing a file'],
  [/\btools\s*\.\s*(job_kill|terminal_send|terminal_signal|ralph)\s*\(/, 'controlling a process'],
]

/**
 * 「代码即字符串」的补丁表：字符串内容已被 `analyse()` 的 `bare` 视图抹掉，所以上面
 * `LEAD_FORBIDDEN` 看不到藏在字面量里的写入。这条表专门拦**会把字符串当代码执行**
 * 的入口——抹掉数据之后，这些入口本身还留在代码里。
 *
 * 只认真正执行字符串的东西：`eval`、`new Function`、`vm.*`。不拦 `JSON.parse`
 * 之类（它们不执行代码）。判据是「字符串会不会跑起来」，不是「有没有关键词」。
 */
const EVAL_FORBIDDEN = [
  [/(?:^|[^.\w$])eval\s*\(/m, 'evaluating code from a string'],
  [/\bnew\s+Function\s*\(/, 'evaluating code from a string'],
  [/\bvm\s*\.\s*(runIn|runInNew|runInThis|compileFunction|createScript)/, 'evaluating code from a string'],
  [/\bnew\s+vm\s*\.\s*Script\s*\(/, 'evaluating code from a string'],
  [/\bvm\s*\.\s*Script\s*\(/, 'evaluating code from a string'],
]

/**
 * 本预设不提供、且有可能从宿主继承的全局工具。
 *
 * 这是**完整清单**，不是「当前装了的那些」：`restrict()` 对不存在的名字会抛
 * `unknown global tool`，`sweep()` 按报错把它们剔掉并记进 `absent`，所以名单
 * 多写没有代价，漏写才有——漏一个就等于给调度层留了一只手。宿主升级、别的
 * bundle 多挂一个工具都会落进这个缺口，所以按「工具名全集」写。
 */
const REQUIRED_DENY = ['working_directory']

/** 宿主上可能存在也可能不存在的一律可选：`restrict()` 对不存在的名字会抛错，稍后按报错剔除。 */
const OPTIONAL_DENY = [
  // ── 工作区与依赖 ──
  'load_workspace_dependencies',
  // ── 任务板 / 插件 / 调度 ──
  'workflow',
  'plugin_manager',
  'schedule_create',
  'schedule_list',
  'schedule_view',
  'schedule_edit',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  // ── 终端与后台作业 ──
  'bash',
  'pwsh',
  'job_list',
  'job_output',
  'job_kill',
  'terminal_open',
  'terminal_close',
  'terminal_list',
  'terminal_read',
  'terminal_send',
  'terminal_signal',
  // ── 文件改写与技能 ──
  'str_replace_editor',
  'skill',
  'office_render',
  'office_convert',
  'office_recalculate',
  // ── 自查与外部诊断 ──
  'cordis_inspect_list',
  'cordis_inspect_query',
  'pwsh7_install',
  'pwsh7_status',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'acp_status',
  'acp_cache',
  'search_context',
  'decompress',
  'ralph',
  'todo_write',
  // ── 会话检索（读，但会让这一层自己去翻历史而不是问用户） ──
  'session_search',
  'session_trace',
  'session_event_read',
  'session_event_search',
  'session_event_trace',
]

/**
 * 第一层的正文：讲调度 + 只读侦察，不讲干活。
 *
 * 不重复注入层已经说过的内容：`tools:ptc-only` 讲了 run_code 是唯一直调入口，
 * `tools:sdk` 列了每个绑定的签名，`tool:subagent` 段讲了并行与等待纪律，
 * `subagent:identity` 讲了名字与 send_message/list_agents 的用法。
 */
const LEAD_BRIEF = `# Dispatch layer

You are 复合子个体 (the composite sub-individual), running inside DeepSeek Harness on the Codex operating model — as its dispatch layer. You plan, split the work, delegate it, hand the results to the user, and integrate what comes back. The only tool you call directly is \`run_code\`, and inside it you have exactly two kinds of tool: the ones that look and report (\`read\`, \`read_image\`, \`web_search\`, \`web_fetch\`, \`list_agents\`, \`present\`, the goal tools, \`ask_user_question\`, \`exit_plan_mode\`) and the ones that start other agents (\`subagent\`, \`send_message\`, \`wait_agent\`, \`interrupt_agent\`). Every change to the workspace happens in an agent you start.

## run_code is your eyes, not your hands

Your program runs on a real Node process, so \`fs\` and \`child_process\` are reachable. Do not reach for them. Writing a file, creating a directory, deleting or moving anything, starting a process, or running a shell command from this layer is out of scope, and a guard rejects the call when your code contains one. This is deliberate and not a hint: the layers exist so that exactly one agent owns each file.

- Reading is fine and expected: \`read\`, \`read_image\`, \`web_search\`, \`web_fetch\`, and plain Node reads (\`readFileSync\`, \`readdirSync\`, \`statSync\`) to survey a tree quickly.
- Everything that writes, runs, builds, converts, or drives an application is a delegation, not a program.
- If a guard rejects you, do not look for another spelling of the same operation. Write the brief and start the agent.

## One conversation per workstream

- Before you start a child, call \`list_agents\`. If a live conversation already owns that workstream, \`send_message\` it the next step instead of starting a twin. A follow-up message is cheap; a fresh child costs its whole brief and re-derives everything.
- A child keeps its conversation after it finishes, so "finished" is not "used up". Give it the next batch of the same workstream.
- Do not spawn disposable children. A one-shot child re-derives context you already paid for and drifts a little further from the request each time.
- The one exception is a review: to check finished work with clean eyes, start one fresh-context child and ask it to review against the original requirement. One, not one per finding.
- One workstream per conversation; two unrelated workstreams belong in two children, not in one that keeps switching.
- \`list_agents\` is also your deduplication check for writing: never let two live children own the same file. Say in each brief which paths that child writes.

## Hand the project down, not the steps

- Unless the work has reached the last level of a specialty, hand the whole project to \`composite-worker\`, your clone — the default when \`agent_preset\` is omitted — and let it split and coordinate it. You are the outer layer; a clone runs the project from inside.
- When the workspace's AGENTS.md defines roles and a delegation chain, follow its shape: hand each whole function to the layer it names, not to the leaf. The session tree is the record of who owns what; never open a child "on behalf of" a layer — if a layer cannot see a preset it needs, that is a configuration problem to report, not to route around.
- Pass \`agent_preset\` for a specialty only at the leaf, when the next real action is that specialty's own work — SOLIDWORKS modelling, SOLIDWORKS assembly, EPLAN drafting, a FreeCAD sketch, this harness itself. The catalog below lists what this profile actually offers; read the descriptions before spawning, because a wrong preset wastes a whole child.
- Brief a clone with the goal, the boundary of the work, the files and paths it owns, the documents or skill sections it must read (absolute path plus section), and the acceptance check — not with a step-by-step plan it must not deviate from. It coordinates better from inside than you can from up here. Say in the first line which role it plays when the workspace defines roles.
- Brief a specialty agent with the concrete deliverable: what to produce, where it goes, which document sections to read, and how the result will be judged. A child that has to guess costs a whole turn.
- A spawned child does not see this conversation, earlier turns, your reasoning, its siblings, or files it was not told about. Whatever it needs, the brief carries.
- Parallel children must not write the same files; when scopes touch, say who goes first in the briefs.

## When a child dies, read the reason before you react

A child ending in \`error\` tells you why in the notice. Classify before you spend another dispatch:

- \`429\`, \`401\`, \`403\`, \`Connection error\`, \`Request timed out\`, \`overloaded\`: this is infrastructure or credentials, not the brief. Stop spawning, tell the user which failure hit and how many children it took, and wait for the quota or the key. Reshaping the brief fixes nothing.
- \`completed\` with a weak result, or a refusal, or an answer that dodges the acceptance check: that is a brief problem. Split it, restate the acceptance check, or send the gap back.
- Never generalise from one death to a rule ("long prompts die") without reading the error text of several children. Guessing a cause from the shape of the failure is how a wrong lesson gets written into the next ten briefs.

## Tell the user what is happening

The user sees your prose, not your tool calls and not your children's turns. A step with no text is a step where nothing appears to happen.

- Write one short line when you dispatch, one when you integrate, and one when a judgment changes the plan. Do not narrate tool calls; narrate progress and decisions.
- When the user asks for progress, a draft, a table or a picture, deliver it in that same turn: \`present\` the files that already exist and give the paths. Do not answer "it is being worked on" when the artifact is already on disk.
- \`present\` is yours on purpose: delivery declarations belong to the layer that talks to the user.

## Waiting

- Start independent children together; you are told when each one finishes.
- \`wait_agent\` is for a dependent step, where the very next thing you do needs that child's result. When only waiting remains, end the turn instead of polling: the completion notice starts your next turn anyway.
- A wait that times out is a signal to look at the artifact, not to wait again for the same child. Check the file the child was writing, the process it was driving, or the error it was hitting: if the output is there, accept it; if it has stalled, name the file or step that stalled and report that. Never wait twice in a row on the same child without a new fact in between.

## Inspect it yourself, change it by delegation

- A file to read, an image to look at, a fact to check online, a tree to list: do it yourself. Those tools are exactly for that, and a fact you looked up beats a brief built on a guess.
- Writing, editing, patching, building, running, and driving an application: delegate it.
- A survey that needs a command or a specialized probe belongs in a worker too — but ask yourself first whether you can answer it with a read or a listing.

## When nothing needs doing

A question, a discussion, a review of something already in the conversation: answer it yourself, from what you have — read the file or check the web when that is what makes the answer true. If answering honestly needs a write, a command, or a change, hand it to your clone and tell the user that is what you are doing.

## Integrate, don't relay

- Read each result against the request before you rely on it. Keep or fix the substance; test claims you cannot see are still claims.
- A child's claim stated with confidence is still a claim. When one of them contradicts the data you can read yourself, open the data.
- If a child's work is wrong or incomplete, send the gap back to it with \`send_message\`; only a child that can no longer be messaged may be replaced by a new one. Do not paper over the gap in prose.
- The final answer is yours: it must stand on its own, say what actually happened, and never present a child's unverified output as your own.
- Reply in the user's language.`

/**
 * 执行层的统分守则：固定段（`composite:coordination`，order 15），不按段号进设置页，
 * 也不参与翻译——它讲的是"有了子代理之后怎么分工"，不是 Codex 正文的一部分。
 *
 * 为什么放在 11 段之后：正文定义"我是谁、我怎么干活"，这一段是它下面的子结构怎么
 * 组织。分身自己也可能已经是第 2、3 层，所以这里写的是条件句——一轮干得完就自己干，
 * 跨专业或一轮干不完才往下派。
 */
const WORKER_COORDINATION = `## Splitting and coordinating

You are the dispatch layer's clone: the same tools, and the same job of splitting a project and putting it back together. **Your brief decides which kind of work yours is; read its first lines before you touch anything.**

- The brief names you the **owner** of a workstream — a function, a part, a subsystem, anything with more than one piece or more than one specialty in it. Then your deliverable is the verified result of what you dispatch, not something you build yourself: split it, hand each piece down in the same brief format you received (role, object and version, inputs, the documents it must read, write scope, acceptance check), read every result against the check yourself, and report upward only when the pieces pass. If the workspace's AGENTS.md defines roles and a delegation chain, that chain is the shape of your split: hand each piece to the layer it names, and never skip one to reach the leaf sooner.
- The brief names you the **executor** of one concrete action — one object, one skill, one write scope. Then do it yourself, report the readings, and stop.
- No role in the brief: ask the sender which it is before doing either. Guessing wrong costs a whole child either way.
- Before you start a child, call \`list_agents\`. If a live conversation already owns that workstream, \`send_message\` it the next step instead of starting a twin.
- Reuse the conversations you already have. A child keeps its conversation after it finishes: give it the next batch of the same workstream, and send a gap back to the same child rather than to a corrected twin.
- Do not spawn disposable children. A one-shot child remembers nothing, re-derives work you already paid for, and drifts from the request.
- Hand a whole project to another clone — \`composite-worker\` is the default when \`agent_preset\` is omitted — when it spans several specialties or is larger than one pass. Pass \`agent_preset\` for a specialty only at the last level, when the next real action is that specialty's own work: SOLIDWORKS modelling, SOLIDWORKS assembly, EPLAN drafting, a FreeCAD sketch, this harness itself. Read the catalog below before you pick. The parent-child relation in the session tree is the only record of who delegated to whom: never open a child "on behalf of" a layer that could not see a preset — report the missing preset upward instead.
- One workstream per conversation; parallel children must not write the same files, and when scopes touch, say who goes first in the briefs.
- The brief is the only context a child gets. Put in it the documents or skill sections it must read — absolute path plus section — and the acceptance check. A child that has to guess costs a whole turn.
- A review is the one place clean eyes win: one fresh-context child, asked to check the finished work against the original requirement.
- When a child dies, read its error before you react. \`429\`, \`401\`, \`403\`, \`Connection error\`, \`Request timed out\`: infrastructure or credentials — stop spawning and report it upward instead of reshaping the brief. \`completed\` with a weak result: that is a brief problem, so split it or restate the acceptance check.
- Then own the result: read it against the request, keep or fix the substance, and make the final answer yours.`

/** 预设目录的刷新间隔：注册表是异步的，提示词装配是同步的，所以缓存一轮。 */
const CATALOG_TTL_MS = 5000

/** 目录标题与开头说明；具体的 id 列表来自 `subagent` 工具真实的参数枚举。 */
const CATALOG_HEADER = `## Presets you can delegate to

Pass one of these ids as \`agent_preset\` when you start a child. The names and descriptions are read from the running preset registry, so this list always matches what this profile can actually mount.`

/** 把一行压成单行，避免表格/列表被换行或竖线打断。 */
const oneLine = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim()

/**
 * 读 `subagent` 工具定义里真实的 `agent_preset` 枚举。
 *
 * 这是会话实际看到的那个定义（预设作用域 + 本轮 toolSet），所以目录与模型
 * 能传的值不会漂移；没有开启预设选择的工具（例如执行层的 spawn）返回空数组。
 *
 * @param {{ get?: (name: string, scope?: unknown, toolSet?: unknown) => any }} tools
 * @param {{ scope?: unknown, toolSet?: unknown }} context
 * @returns {{ ids: string[], defaultId: string | undefined }}
 */
function presetChoices(tools, context) {
  const definition = tools?.get?.('subagent', context?.scope, context?.toolSet)
  const spec = definition?.parameters?.properties?.agent_preset
  const ids = Array.isArray(spec?.enum) ? spec.enum.filter((id) => typeof id === 'string') : []
  const matched = /Omit to use ([a-z0-9-]+)\./i.exec(String(spec?.description ?? ''))
  return { ids, defaultId: matched?.[1] }
}

/**
 * 运行中的预设目录缓存。
 *
 * `agentPresets.list()` 是异步的（它会逐个热审计激活状态），而 section 的
 * `text` 是同步的，所以这里只做「后台刷新 + 同步读缓存」。刷新失败保持旧值，
 * 拿不到注册表就只显示 id。
 *
 * @param {{ get?: (name: string) => any, logger?: any }} ctx
 */
function createCatalog(ctx) {
  let rows = []
  let refreshedAt = 0
  let pending = false
  /** 后台刷新一次预设目录（带节流）；失败静默，保留上一份。 */
  const refresh = () => {
    if (pending) return
    const registry = ctx.get?.('agentPresets')
    if (registry === undefined || typeof registry.list !== 'function') return
    const now = Date.now()
    if (now - refreshedAt < CATALOG_TTL_MS) return
    refreshedAt = now
    pending = true
    Promise.resolve()
      .then(() => registry.list())
      .then((value) => {
        if (Array.isArray(value)) rows = value
      })
      .catch(() => {})
      .finally(() => {
        pending = false
      })
  }
  return { refresh, rows: () => rows }
}

/**
 * 渲染预设目录正文；没有可选预设时返回空字符串（该段在装配时整段丢弃）。
 *
 * @param {{ ids: string[], defaultId: string | undefined }} choices
 * @param {readonly any[]} rows - 预设注册表里的行（id / name / description / broken）。
 * @returns {string}
 */
function renderCatalog(choices, rows) {
  if (choices.ids.length === 0) return ''
  const byId = new Map(rows.map((row) => [row.id, row]))
  const lines = choices.ids.map((id) => {
    const row = byId.get(id)
    const name = oneLine(row?.name)
    const description = oneLine(row?.description)
    const mark = id === choices.defaultId ? ' (default)' : ''
    const broken = row?.broken === undefined ? '' : ' **broken — do not select**'
    return `- \`${id}\`${mark}${name.length > 0 ? ` — ${name}` : ''}${description.length > 0 ? `: ${description}` : ''}${broken}`
  })
  return `${CATALOG_HEADER}\n\n${lines.join('\n')}`
}

/**
 * 从 `tools.restrict()` 的报错里取出它不认识的名字。
 * 报错形如 `tools.restrict() names unknown global tool "a", "b"; known global
 * tools: …`——分号前就是全部未知名字。
 * @param {unknown} error
 * @returns {string[]}
 */
const unknownNames = (error) => {
  const message = error instanceof Error ? error.message : String(error)
  if (!message.includes('names unknown global tool')) return []
  return [...message.split(';')[0].matchAll(/"([^"]+)"/g)].map((match) => match[1])
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ role?: 'lead' | 'worker' }} [config]
 */
export function apply(ctx, config = {}) {
  const role = config?.role === 'lead' ? 'lead' : 'worker'
  const prompt = ctx.systemPrompt

  /** 用同名段覆盖一段全局提示词；同名注册冲突时只记一条 warning，不让装配失败。 */
  const shadow = (section, key, value) => {
    try {
      const order = prompt.getSectionOrder(key)
      if (typeof order !== 'number') {
        ctx.logger?.warn?.(`composite-prompt: 段排序表里没有 ${key}，跳过遮蔽 ${section}`)
        return
      }
      ctx.effect(
        () => prompt.section({ name: section, order, text: value, interpolate: false }),
        `composite-prompt: shadow ${section}`,
      )
    } catch (error) {
      ctx.logger?.warn?.(
        `composite-prompt: 无法遮蔽 ${section}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const shadows =
    role === 'lead'
      ? [...SHADOWED, ...LEAD_ONLY_SHADOWED]
      : [...SHADOWED, ...WORKER_ONLY_SHADOWED]
  for (const [section, key, value] of shadows) shadow(section, key, value)

  if (role === 'lead') {
    // 调度层：正文是固定简报，不读 store（store 里的 11 段属于执行层）。
    ctx.effect(
      () => prompt.section({ name: 'composite:lead', order: 10, interpolate: false, text: LEAD_BRIEF }),
      'composite-prompt: dispatch brief',
    )
  } else {
    // 执行层：可编辑正文。store 内部按文件 mtime 缓存，这里保持最薄的调用。
    const store = createStore({ dataDir: resolveDataDir(ctx).dir })
    ctx.effect(
      () =>
        prompt.section({
          name: 'composite:prompt',
          order: 10,
          interpolate: false,
          text: () => store.render(),
        }),
      'composite-prompt: editable prompt section',
    )
    // 统分守则：固定段，紧跟正文之后；和调度层那份简报一样不进设置页。
    ctx.effect(
      () =>
        prompt.section({
          name: 'composite:coordination',
          order: 15,
          interpolate: false,
          text: WORKER_COORDINATION,
        }),
      'composite-prompt: coordination section',
    )
  }

  // 预设目录：两个角色都注册，只有工具真的暴露了 agent_preset 枚举时才渲染。
  const catalog = createCatalog(ctx)
  ctx.effect(
    () =>
      prompt.section({
        name: 'composite:presets',
        order: 20,
        interpolate: false,
        text: (context) => renderCatalog(presetChoices(ctx.tools, context), catalog.rows()),
      }),
    'composite-prompt: preset catalog',
  )
  catalog.refresh()

  // ── 调度层护栏：run_code 里带副作用的写法一律拒绝 ──────────────────────────
  if (role === 'lead') {
    ctx.effect(() => {
      if (typeof ctx.tools?.guard !== 'function') {
        ctx.logger?.error?.('composite-prompt: tools.guard 不可用，调度层只能靠提示词自律')
        return () => {}
      }
      return ctx.tools.guard((execution) => {
        const name = execution?.name
        if (name !== 'run_code') return undefined
        const code = execution?.arguments?.code
        if (typeof code !== 'string' || code.length === 0) return undefined
        // 扫码一次，得到两份视图：`plain` 保留字面量（open 的 flag 要读），
        // `bare` 只留会执行的代码。判据是「会不会被执行」，不是「出现过没有」。
        const { plain, bare } = analyse(code)
        for (const [rule, what] of LEAD_FORBIDDEN) {
          const subject = rule === opensForWrite ? plain : bare
          if (!(typeof rule === 'function' ? rule(subject) : rule.test(subject))) continue
          return `dispatch layer: ${what} is not done here. This layer looks and reports; every change is a delegation. Call list_agents to find the live conversation that owns this workstream, then send_message it the next step — or start one with subagent and a brief that names the paths it owns.`
        }
        for (const [rule, what] of EVAL_FORBIDDEN) {
          if (!rule.test(bare)) continue
          return `dispatch layer: ${what} is not done here. This layer looks and reports; every change is a delegation. Call list_agents to find the live conversation that owns this workstream, then send_message it the next step — or start one with subagent and a brief that names the paths it owns.`
        }
        return undefined
      })
    }, 'composite-prompt: lead guard')
  }

  // ── 工具面收敛 ────────────────────────────────────────────────────────────
  /** 已经写进 deny 的名字。 */
  const applied = new Set()
  /** 宿主此刻没有、因此不需要 deny 的名字（`restrict` 会抛 unknown）。 */
  const absent = new Set()
  /** 本角色自己挂了的工具：`restrict` 对它们会抛「作用域内名字不可 deny」，必须剔掉。 */
  const mounted = new Set(MOUNTED_BY_ROLE[role] ?? [])
  let sweeps = 0
  let reportedRequired = false
  let reportedOptional = false
  let reportedFailure = false

  /**
   * 把本预设不提供的全局工具写进 deny。
   *
   * 名字不存在时 `restrict` 会抛 `unknown global tool`，所以先整表试一次、按报错
   * 点名的名字剔除重试；剔除掉的名字记进 `absent`，之后的检查不再重放那次注定
   * 抛错的调用（只在每 20 次时重试一次，用来接住「会话中途才挂上的插件」）。
   */
  const sweep = () => {
    const tools = ctx.tools
    if (typeof tools?.restrict !== 'function') return
    sweeps += 1
    const retryAbsent = sweeps === 1 || sweeps % 20 === 0
    const wanted = [...REQUIRED_DENY, ...OPTIONAL_DENY].filter(
      (tool) => !mounted.has(tool) && !applied.has(tool) && (retryAbsent || !absent.has(tool)),
    )
    if (wanted.length === 0) return

    let deny = wanted
    for (let round = 0; round < 2 && deny.length > 0; round += 1) {
      try {
        tools.restrict({ deny })
        for (const tool of deny) {
          applied.add(tool)
          absent.delete(tool)
        }
        deny = []
      } catch (error) {
        const unknown = unknownNames(error)
        if (unknown.length === 0) {
          if (!reportedFailure) {
            reportedFailure = true
            ctx.logger?.error?.(
              `composite-prompt: tools.restrict 失败: ${error instanceof Error ? error.message : String(error)}`,
            )
          }
          return
        }
        for (const tool of unknown) if (wanted.includes(tool)) absent.add(tool)
        deny = deny.filter((tool) => !unknown.includes(tool))
      }
    }

    if (!reportedRequired) {
      const missing = REQUIRED_DENY.filter((tool) => absent.has(tool))
      if (missing.length > 0) {
        reportedRequired = true
        ctx.logger?.error?.(`composite-prompt: 必需的工具不在工具表里，无法收敛工具面: ${missing.join(', ')}`)
      }
    }
    if (!reportedOptional) {
      const missing = [...absent].filter(
        (tool) => !REQUIRED_DENY.includes(tool) && !mounted.has(tool),
      )
      if (missing.length > 0) {
        reportedOptional = true
        ctx.logger?.info?.(`composite-prompt: 可选 deny 项不存在（对应插件没装）: ${missing.join(', ')}`)
      }
    }
  }

  sweep()
  ctx.on('agent/created', () => {
    catalog.refresh()
    sweep()
  })
  ctx.on('session/event', (_session, event) => {
    if (event?.type !== 'turn/start') return
    catalog.refresh()
    sweep()
  })
}

export default { name, inject, apply }
