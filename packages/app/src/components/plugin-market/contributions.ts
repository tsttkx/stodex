export type Contribution = { name: string; description?: string }
export type Contributions = Partial<Record<"mcp" | "skills" | "prompts" | "commands" | "agents", Contribution[]>>

// Declarations from the npm releases in catalog.ts. Plugin hooks and ordinary
// tools are not slash commands; primary agents do not belong in the subagent list.
export function publishedContributions(spec: string, zh: boolean): Contributions {
  const row = (name: string, chinese: string, english: string) => ({ name, description: zh ? chinese : english })
  switch (spec) {
    case "@plannotator/opencode":
      return {
        skills: [row("plannotator", "在浏览器中审阅计划、代码变更和文档。", "Review plans, code changes and documents in the browser.")],
        commands: [
          row("plannotator-review", "在审阅界面中批注代码变更。", "Open a code change for annotation."),
          row("plannotator-annotate", "打开文件、文件夹或网址并添加批注。", "Annotate a file, folder or URL."),
          row("plannotator-last", "批注当前会话的上一条回复。", "Annotate the last reply in this conversation."),
          row("plannotator-inbox", "在浏览器中打开审阅收件箱。", "Open the review inbox in your browser."),
        ],
      }
    case "micode":
      return {
        mcp: [{ name: "context7" }],
        commands: [
          row("init", "生成项目文档。", "Initialize the project documentation."),
          row("ledger", "记录当前进度，供下次会话接续。", "Record progress for the next session."),
          row("search", "查找以前保存的计划和进度记录。", "Find previous plans and progress notes."),
        ],
        agents: [
          row("bootstrapper", "将需求拆成可分别探索的问题。", "Break a request into independent questions."),
          row("codebase-locator", "查找相关实现所在的文件。", "Locate relevant files in the codebase."),
          row("codebase-analyzer", "分析现有实现并标出对应代码。", "Trace an implementation to the relevant code."),
          row("pattern-finder", "从项目中找到可复用的写法。", "Find established patterns in the project."),
          row("planner", "将实现计划拆成可并行的任务。", "Plan tasks that can run in parallel."),
          row("implementer", "实现单个任务并补上对应测试。", "Implement and test one task."),
          row("reviewer", "核对任务实现和测试结果。", "Review a task and its tests."),
          row("executor", "协调一批任务的实现与审阅。", "Coordinate implementation and review across tasks."),
          row("ledger-creator", "保存会话进度记录。", "Save a session progress record."),
          row("artifact-searcher", "查找已有计划和交接记录。", "Find earlier plans and handoffs."),
          row("project-initializer", "整理项目的初始文档。", "Prepare the initial project documentation."),
          row("probe", "判断一个探索问题是否需要继续追问。", "Decide which exploration questions need follow-up."),
          row("mm-stack-detector", "识别项目技术栈。", "Identify the project stack."),
          row("mm-pattern-discoverer", "识别项目中反复出现的模式。", "Identify recurring project patterns."),
          row("mm-example-extractor", "提取典型代码示例。", "Extract representative code examples."),
          row("mm-orchestrator", "协调项目模式分析。", "Coordinate project pattern analysis."),
          row("mm-dependency-mapper", "梳理项目依赖关系。", "Map project dependencies."),
          row("mm-convention-extractor", "提取命名与代码组织惯例。", "Identify naming and organization conventions."),
          row("mm-domain-extractor", "梳理项目的业务术语。", "Identify business terminology."),
          row("mm-code-clusterer", "按相似性整理代码模式。", "Group similar code patterns."),
          row("mm-anti-pattern-detector", "查找不一致的实现。", "Find inconsistent implementation patterns."),
          row("mm-constraint-writer", "编写项目约束说明。", "Document project constraints."),
          row("mm-constraint-reviewer", "核对代码是否遵循项目约束。", "Check code against project constraints."),
        ],
      }
    case "octto":
      return { agents: [
        row("bootstrapper", "将需求拆成几个探索方向。", "Split the request into topics for exploration."),
        row("probe", "判断每个方向还需要确认哪些问题。", "Identify follow-up questions for a topic."),
      ] }
    case "opencode-pty":
      return { commands: [
        row("pty-open-background-spy", "在浏览器中查看后台终端。", "Inspect background terminals in the browser."),
        row("pty-show-server-url", "显示终端管理界面的网址。", "Show the terminal monitor URL."),
      ] }
    case "opencode-devcontainers":
      return { commands: [
        row("devcontainer", "创建、切换或查看开发容器。", "Create, select or inspect a development container."),
        row("worktree", "创建或切换 Git 工作树。", "Create or select a Git worktree."),
        row("workspaces", "列出或清理已有工作区。", "List or clean up workspaces."),
      ] }
    case "@tarquinen/opencode-dcp":
      return { commands: [
        row("dcp", "打开上下文与压缩统计面板。", "View context usage and pruning statistics."),
        row("dcp-compress", "按指定重点压缩一次上下文。", "Compress the context with an optional focus."),
      ] }
    case "opencode-supermemory":
      return { commands: [
        row("supermemory-index", "为项目建立记忆索引。", "Index project information for future sessions."),
        row("supermemory-init", "初始化项目记忆索引。", "Initialize the project memory index."),
        row("supermemory-login", "登录 Supermemory。", "Sign in to Supermemory."),
        row("supermemory-logout", "退出 Supermemory。", "Sign out of Supermemory."),
        row("supermemory-status", "查看连接状态。", "Check the Supermemory connection."),
      ] }
    default:
      return {}
  }
}
