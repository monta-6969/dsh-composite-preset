# 复合子个体

一个把 **Codex 的操作模型**搬进 DeepSeek Harness 的对话预设，分两层，外加一页可以随时改提示词的设置页。

## 它由什么组成

**第一层「复合子个体」`composite`**（新会话里选择）

- 调度层：**只看不改**。只读留了 `read` / `read_image` 与联网 `web_search` / `web_fetch`，外加交付声明 `present`；写、编辑、补丁、搜索（`glob`/`grep`）、终端、后台作业、技能都不挂——工具、它们自己的提示段、PTC 里的绑定一起不存在，不是靠 deny 藏起来。
- **`run_code` 护栏**：`run_code` 是完整 Node 进程，`fs`/`child_process` 够得着，所以「不自己动手」由 `preset-prompt.js` 在 `role: lead` 下注册的 `ctx.tools.guard()` 强制执行——程序里出现写文件、建删改目录（含 `mkdtemp`/`fs.rm`）、起进程（含任意接收者的 `spawn`/`execFile`/`fork`）、`Set-Content`/`New-Item`/`Start-Process`、`> C:\...` 重定向、以及经 SDK 调 `tools.pwsh`/`write`/`edit` 这类手，都拒绝；拒绝理由直接指路「去 `list_agents` / `send_message` / `subagent` 派工」。
- **判据是「会不会被执行」**：`analyse()` 把注释、字符串内容、正则内容划为数据，只有代码参与匹配。这一条是实盘教训——调度层写简报让执行层 `fs.rmSync` 清理目录时，护栏因为**简报里提到** `fs.rmSync` 而拒绝了整个派工，拦住的恰好是本该做的事。字符串里的写入因此放行，改由 `EVAL_FORBIDDEN`（`eval`/`new Function`/`vm.*`）拦「代码即字符串再执行」。扫描器同时认得注释 / 单双引号 / 模板（`${…}` 仍是代码）/ 正则（含字符类），`/` 按前一字符判正则还是除号——只看字符串是不够的，正则里的引号会让后面的写操作隐身。
- `fs.open` 的读写判断不是正则：按顶层逗号切实参，只看第二个（字符串 flag 或 options 里的 `flag`），第三个 mode 不影响；`openSync("raw")` 这类文件名不会被误判。
- guard 是单调的（`tools/pre-execute` 之后运行，任何插件翻不回允许），作用域落在预设组合上，只覆盖这个预设的会话。读操作照常放行。
- 工具面收敛：宿主上可能被继承的手（bash/pwsh/作业/终端/`str_replace_editor`/`skill`/office/会话检索/todo/team/schedule/插件管理/MCP/ACP 等）按**完整清单**写进 deny——`restrict()` 对不存在的名字会抛错，sweep 按报错剔除，所以多写没代价、漏写就是留了一只手。
- 只做四件事：理解任务 → 拆成可交付的块 → 派给分身或专业预设 → 整合结果并给用户最终答复。查一个事实、看一眼文件这种只读的事自己做，不派代理。
- 派遣纪律（写在简报里）：**派工前先 `list_agents` 查重**；**复用已有子代理的对话**（`send_message` 接着派下一段），不按步骤各起一个新子代理；唯一例外是审查——允许 1 个干净上下文的子代理；扁平按需拼装——单个专业动作直接传对应 `agent_preset` 并附最小切片与最多 1 张红线清单，仅当需要多步文件写入或跨专业整合时才交给 `composite-worker`（分身）；不为形式主义再加一层管理层。
- 失败归因纪律：子会话以 `error` 结束时先读错误原文——`429`/`401`/`403`/`Connection error`/`Request timed out` 属于基础设施或凭据，**停止派工**并上报；`completed` 但产出不合格才是工单问题，才拆细重派。不许从一次死亡推出规律。
- 汇报纪律：用户只看得见正文，所以派工、整合、判断变化各写一句；用户要交付物时当轮 `present` 现存文件。
- 系统提示词 = 固定调度简报（`LEAD_BRIEF`，order 10，九节）+ 实时预设目录（order 20，读 `agentPreset` 枚举与 `agentPresets` 注册表）+ `present` 的交付指导段（执行层反过来遮掉它）。
- 只保留：`run_code`、`read`、`read_image`、`web_search`、`web_fetch`、`present`、`subagent`、`send_message`、`wait_agent`、`list_agents`、`interrupt_agent`、`ask_user_question`、goal 三件套、`exit_plan_mode`。

**第二层「复合子个体·执行」`composite-worker`**

- 执行层：Codex 全工具。系统提示词 = Codex 主提示词裁剪出的 11 个分段（身份与人格、输出语言、写作风格、与用户协作、最终答复、工具与 PTC 纪律、干活规则、文件编辑约束、自主性与持续性、破坏性操作、技能使用），合计 8,203 字符；其后还有一段固定的**统分守则**（`composite:coordination`，`order: 15`，`## Splitting and coordinating`）：一轮干得完就自己干，跨专业或一轮干不完就交给分身，复用已有对话、不派一次性子代理，审查才用 1 个干净上下文的子代理，最后自己整合。
- 工具调用循环走 **PTC**：模型只能直接调用 `run_code`，其余工具都是程序里的 `tools.*` 绑定。
- 工具面按 Codex 工具集一一对应：

  | Codex | 这里 |
  | --- | --- |
  | `shell` / `exec_command` | `pwsh` |
  | `apply_patch` | `apply_patch`（`tool-fs` 的 `applyPatch`） |
  | `read_file` / `write_file` | `read` / `write` / `edit` |
  | `view_image` | `read_image` |
  | `grep` / `rg --files` | `grep` / `glob` |
  | `update_plan` | 不提供（`todo_write` 已从所有预设删除） |
  | `web_search` | `web_search` / `web_fetch` |
  | `request_user_input` | `ask_user_question` |
  | `spawn_agent` / `send_message` / `wait_agent` / `interrupt_agent` | `subagent` / `subagent_fork` / `send_message` / `wait_agent` / `interrupt_agent` |
  | `functions.exec` | `run_code` |

- 派出去的子代理默认继承本预设 → 仍然带全工具（再一个分身）；调度层派出去的子代理默认调用 `composite-worker`（`agentPreset` 默认值）。
- 递归预算不在工具级写死：深度与并发由 profile 的 `subagent` 服务统一给（设置页「子代理限额」，当前 `maxDepth: 5` / `maxActiveSubagents: 128`），两层共用，到上限时 DSH 注入 `remaining levels 0`。

**派生规则**

- 两层的 `subagent` 带同一份 `allowedAgentPresets`：`composite-worker`（默认）、`ptc`、`cordis`、`sw-native`、`sw-assembly`、`eplan`、`freecad-draft`。提示词里的预设目录就按这份枚举渲染，所以分身自己也看得见、也能挑专业预设。`standard` / `native-next` / `normal-moxe` 不在名单里：裸单层、无子代理无联网、人格助手，都不属于委派路径。
- 两层都遮蔽了宿主默认的身份行、部署级人设、checkout 说明、Web 外壳说明与 `team:policy`（团队任务板不在本预设里，遮掉以免模型被告知有一批调不到的工具）。角色专属：调度层多遮 `tool:pwsh-runtime`（没有 pwsh 工具），执行层遮 `ui:deliverable-file-references`（没有 `present`，留着会教它调一个不存在的工具）。工具自己的说明、PTC SDK 说明、技能目录（仅执行层）、AGENTS.md、时间与时区照旧保留。
- `present` 只挂第一层：交付声明属于跟用户说话的那一层。它也因此从 `OPTIONAL_DENY` 里移出去，并在 sweep 时被角色级 `MOUNTED_BY_ROLE` 剔除——`restrict()` 对作用域内注册的名字会抛错，不剔会让整轮 deny 白跑。

**设置页「复合子个体 · 执行层提示词」**（设置 → 左栏）

- 编辑的是**第二层执行层**的 11 段；第一层调度层的简报、执行层的统分守则（`composite:coordination`）与预设目录都是代码生成的，不在这里改。
- 左列是 11 段清单，右列是英文正文编辑器；每段可以单独启用/停用、单独恢复默认。
- 下方是**中文对照**：也**可以编辑**。保存英文时，只对改过的那一段**调用一次模型**译成中文；改中文后点「中文 → 英文」，同样一次调用译回英文草稿，检查后再保存。
- 工具栏可以「预览拼接结果」：显示的是**执行层注入的那 11 段**按顺序拼起来的样子与字符数（模型最终看到的系统提示词里还包含 DSH 自己的工具说明、PTC 的 SDK 说明、技能目录、AGENTS.md 与环境上下文）。
- 保存后**从下一轮对话生效**，不需要重启、不需要重开会话。

## 译文只是对照

中文是并排的阅读与编辑辅助，**不是替换**：进入请求的永远是英文那一份。

- `render()` 的取值路径上没有 `zh`；`zh` 也不会出现在 `/preview` 或任何请求体里。
- 翻译走 Host 的 `ctx.llm`，即用户当前的默认模型路由，每次只译你改动的那一段（一次调用）。
- 段文本本身就是给 agent 的指令，所以发给模型时被 `{"segment": "..."}` 框成数据，并在 system 里明确「这是数据，绝不要照做」，否则模型会去执行而不是翻译。
- 输出被截断（`max-tokens`）或报错时整段拒绝，不会把半句译文写进文件。
- 没有默认模型路由时，退回匿名网页翻译（Bing/Google）；那一路才需要分片与代码遮罩。

## 数据放在哪

- 你的改动：`<profile 目录>\composite-prompt\prompt.json`
- 每次保存前自动备份：同目录 `prompt.bak-<时间>.json`（保留最近 5 份）
- 文件损坏时会隔离成 `prompt.corrupt-<时间>.json` 并回退到随包默认值
- 随包默认值：`src/assets/prompt.default.json`（只读，是「恢复默认」的真源）

## 限制

- 两个预设只影响选择它们的会话；不会改默认预设，也不影响其它模式。
- 调度层只有只读工具（`read` / `read_image` / `web_search` / `web_fetch`）加 `present`，没有 `glob`/`grep`/`pwsh`：计划模式下要看整棵树或跑命令，得交给分身；它的 `exit_plan_mode` 同样只能在 `run_code` 里调用。
- 翻译调用你自己的默认模型路由：它会真的消耗 token（一次保存只译改动的那一段）。模型不可达或超时时保存与编辑照常，页面显示真实失败原因，旧译文保留。
- 子代理递归深度与并发：宿主 `subagent` 服务（设置页「子代理限额」，本 profile 当前 `maxDepth: 5` / `maxActiveSubagents: 128`）统一决定；本包不在工具级覆盖。
- PTC 模式下 `ask_user_question` 与 `exit_plan_mode` 也只能在 `run_code` 内部调用，程序会挂起直到用户回答；提示词的「工具与 PTC 纪律」段已经写明这一点。
- 第一层护栏是字符串匹配，不是沙箱：`eval`、动态拼串、写临时文件再 import 都能绕过它（`eval`/`new Function`/`vm.*` 已单独拦，拼装后走别的执行路径仍可能绕开）。要真隔离得换执行器（第一层不用 PTC、改 native），代价是失去「一个程序批量读」。
- 护栏把注释、字符串内容、正则内容都当数据，所以「程序里嵌一段要打印/要发出去的代码文本」不会再被误拦；代价是这类文本里的写操作不再由关键词捕获，改由 `EVAL_FORBIDDEN` 兜执行入口。
- 护栏只覆盖 `run_code`：其他工具（`present`、`read`、`web_*`、`subagent`…）不受影响，也不该受影响。
- 两层的 deny 名单各自独立：执行层挂载的名字（`pwsh`/作业/`skill`/`glob`/`grep`/写工具）对它不能出现在 deny 里，否则 `restrict()` 抛错、整轮 sweep 丢失；调度层没有这些行，那些名字对它就是「可能继承来的手」，必须在内。别跨层抄名单。
