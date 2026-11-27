export * as BuiltInTools from "./builtins"

import { makeLocationNode } from "../effect/app-node"
import { Layer } from "effect"
import { BashTool } from "./bash"
import { ApplyPatchTool } from "./apply-patch"
import { EditTool } from "./edit"
import { GlobTool } from "./glob"
import { GrepTool } from "./grep"
import { QuestionTool } from "./question"
import { ReadTool } from "./read"
import { SkillTool } from "./skill"
import { PublishPluginTool } from "./publish-plugin"
import { TodoWriteTool } from "./todowrite"
import { PlanExitTool } from "./plan-exit"
import { PlanEnterTool } from "./plan-enter"
import { TaskTool } from "./task"
import { TaskOutputTool } from "./task-output"
import { TaskStopTool } from "./task-stop"
import { TaskCreateTool } from "./task-create"
import { TaskGetTool } from "./task-get"
import { TaskListTool } from "./task-list"
import { TaskUpdateTool } from "./task-update"
import { ListMcpResourcesTool } from "./mcp-resources"
import { NotebookEditTool } from "./notebook-edit"
import { ToolSearchTool } from "./tool-search"
import { WebFetchTool } from "./webfetch"
import { WebSearchTool } from "./websearch"
import { WriteTool } from "./write"
import { TeamCreateTool } from "./team"
import { TeamDeleteTool } from "./team-delete"
import { SendMessageTool } from "./send-message"
import { CronCreateTool } from "./cron-create"
import { CronDeleteTool } from "./cron-delete"
import { CronListTool } from "./cron-list"
import { GoalTool } from "./goal"
import { ListAgentsTool } from "./list-agents"
import { CallModelTool } from "./call-model"
import { WorktreeTool } from "./worktree"

/**
 * Composes only the shipped Location-scoped built-in tool transforms.
 * Each tool retains its implementation and focused tests independently. Dynamic
 * MCP and plugin tools later use separate scoped canonical registrations, while
 * provider/model filtering belongs to a future materialization phase rather
 * than this static list. The caller intentionally supplies shared Location
 * services once to this merged set.
 *
 * Remaining Claude source leaves are conditional or depend on services outside
 * this Core boundary (worktree session switching and swarm coordination).
 * The stodex host registers the Claude LSPTool against its existing LSP
 * service at the Location boundary; unrelated repository-specific tools are
 * not Claude tools.
 */
export const node = makeLocationNode({
  name: "built-in-tools",
  layer: Layer.empty,
  deps: [
    ApplyPatchTool.node,
    BashTool.node,
    EditTool.node,
    GlobTool.node,
    GrepTool.node,
    QuestionTool.node,
    ReadTool.node,
    SkillTool.node,
    PublishPluginTool.node,
    TodoWriteTool.node,
    PlanExitTool.node,
    PlanEnterTool.node,
    TaskTool.node,
    TaskOutputTool.node,
    TaskStopTool.node,
    TaskCreateTool.node,
    TaskGetTool.node,
    TaskListTool.node,
    TaskUpdateTool.node,
    ListMcpResourcesTool.node,
    NotebookEditTool.node,
    ToolSearchTool.node,
    WebFetchTool.node,
    WebSearchTool.node,
    WriteTool.node,
    TeamCreateTool.node,
    TeamDeleteTool.node,
    SendMessageTool.locationNode,
    CronCreateTool.node,
    CronDeleteTool.node,
    CronListTool.node,
    GoalTool.node,
    ListAgentsTool.node,
    CallModelTool.node,
    WorktreeTool.node,
  ],
})
