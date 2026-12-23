export * as WorkspaceReads from "./workspace-reads"

import { ToolDefinition } from "@stodex-ai/llm"
import { normalizeSearch } from "@stodex-ai/schema/library-search"
import type { SessionMessage } from "@stodex-ai/schema/session-message"
import { Workbench } from "@stodex-ai/schema/workbench"
import { Option, Schema } from "effect"

const isInput = Schema.is(Schema.Record(Schema.String, Schema.Unknown))
const isKind = Schema.is(Workbench.Kind)
const isID = Schema.is(Workbench.ID)
const selection = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  id: Workbench.ID,
  title: Schema.String,
  kind: Schema.optional(Workbench.Kind),
})))

// Only the UI's saved selection lines identify attachments. Never interpret titles,
// quoted tool results or ordinary message text as an item to retrieve.
function selected(user: Pick<SessionMessage.User, "system" | "text">) {
  if (!user.system?.includes(Workbench.SelectionPrefix)) return
  const text = user.text
  if (/查库|搜索|搜一|检索|查找|另查|找出其他|其他资料|其他文件|资料空间|工作经验|目录|文件夹|翻页|更新资料|查看链接|查阅|对照其他|\b(?:search|browse|look up|other sources?|library|folder|directory|follow links?)\b/i.test(text)) return
  const attached = /(?:依据|根据|基于|仅用|只用|只读|仅限|参照|按照|从)[^。！？\n]{0,12}(?:所附|附件|附上|所选|选中|上传|这份|这几份)|\b(?:based on|using|use|from|read)\s+(?:only\s+)?(?:the\s+)?(?:attached|selected|attachments?)\b/i
  const missing = /(?:缺少?|不足|没有|无依据|未提供|未提及)[^。！？\n]{0,20}(?:待定|未知|不确定|不详|未说明|不猜|不推断|null|n\/a)|\b(?:missing|unknown|unavailable|unsupported)\b[^.\n]{0,40}\b(?:null|unknown|n\/a)\b/i
  const restricted = attached.test(text) || missing.test(text)
  // An assessment against a standing rule is different from extracting facts
  // from the attachment. Never turn an explicit search into a closed lookup.
  const assess = /规则|口径|规范|按.{0,10}(?:标准|要求|规定|惯例)|审核|审查|复核|复审|核算|结算|核对|统计|达标|应付|应收|出勤率|报销|能否|可否|允许|合规|能.{0,8}吗|可以.{0,8}吗|\b(?:polic(?:y|ies)|rules?|rubrics?|standards?|criteria|audit|tally|reconcile|calculate|eligib(?:le|ility)|compliance|allowed)\b/i
  if (/(?:其他|其它|另(?:外)?一(?:份|个|篇|批|本|条)?|更多|所有|全部|相关)(?:的)?(?:资料|文件|文档|材料|来源)|外部|全库|全项目|跨文件|关联资料|搜集|去找|查一下|参考链接|联网|上网|(?:更新|保存|修改|删除|新建|导入|写入).{0,8}(?:资料|经验|页面|文件|工作流)|\b(?:find|compare with|across|external|related files?|other (?:files?|documents?)|write|save|update|delete|internet)\b/i.test(text)) return
  if (!restricted && !assess.test(text)) return

  const ids = new Set<string>()
  let rules = !restricted
  let typed = true
  for (const line of user.system.split(/\r?\n/)) {
    if (!line.startsWith(Workbench.SelectionPrefix)) continue
    const item = selection(line.slice(Workbench.SelectionPrefix.length))
    if (Option.isNone(item)) return
    ids.add(item.value.id)
    if (!item.value.kind) typed = false
    if (item.value.kind === "experience") rules = false
    if (item.value.kind === "folder" || item.value.kind === "space" || item.value.kind === "workflow") return
  }
  return ids.size ? { ids, rules, typed } : undefined
}

// Keep scopes, filters and cursors distinct. A bare list defaults to the project,
// whereas a query with no scope normally searches the library.
function key(input: Record<string, unknown>) {
  if (input.id) return JSON.stringify(["item", input.id, input.scope, input.kind])
  // Match the text normalization used by the library's full-text index.
  const query = typeof input.query === "string" ? normalizeSearch(input.query.trim()) : ""
  const shared = input.kind === "workflow" || input.kind === "experience"
  const filtered = input.parentID || input.kind || input.fileType || query || input.trash
  const scope = input.scope ?? (shared ? "shared" : filtered ? "library" : "project")
  return JSON.stringify(["list", scope, input.parentID, input.kind, input.fileType, input.trash ?? false, query, input.cursor])
}

export function prepare(
  user: Pick<SessionMessage.User, "system" | "text">,
  history: readonly SessionMessage.Message[],
  tools: readonly ToolDefinition[],
) {
  const tool = tools.find((item) => item.name === "workspace_read" && !item.isMcp)
  if (!tool) return
  if (/重新读|再读一|再次读取|前后对比|轮询|刷新|\b(?:re-?read|read again|refresh|poll)\b/i.test(user.text)) return
  const selection = selected(user)
  const seen = new Set<string>()
  const delivered = new Set<string>()
  const ready = new Set<string>()
  let cursor: string | undefined
  let listed = false
  let experience = false
  let container = false
  let file = false
  let repeated = false
  for (const message of history) {
    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool" || part.provider?.executed) continue
      // An edit (even a revision conflict) may have invalidated any previous read.
      if (part.name === "workspace_write" || /^canvas_workflow_(?:create|update|publish|save_result)$/.test(part.name)) {
        seen.clear()
        delivered.clear()
        ready.clear()
        cursor = undefined
        listed = false
        experience = false
        repeated = false
        container = false
        file = false
        continue
      }
      if (part.name !== tool.name || part.state.status !== "completed" || part.state.outputPaths?.length) continue
      const input = part.state.input
      const structured = part.state.structured
      if (structured.skipped === "already_read") {
        repeated = true
        continue
      }
      if (input.id !== undefined) {
        const data = structured.data
        if (typeof input.id !== "string" || input.id !== structured.id || !isInput(data)) continue
        if (data.kind === "page" && typeof data.content !== "string") continue
        if (data.kind === "file" && typeof data.path !== "string") continue
        if (data.kind === "experience" && !Array.isArray(data.steps)) continue
        if (!isKind(data.kind)) continue
        const attached = selection?.ids.has(input.id)
        if (attached) {
          if (data.kind === "folder" || data.kind === "space" || data.kind === "workflow") container = true
          if (data.kind === "file") file = true
          delivered.add(input.id)
        }
        if (data.kind === "experience" && (attached || (data.status === "ready" && ready.has(input.id)))) {
          experience = true
          // A linked document is a file reference, not another workspace selection.
          const linked = structured.linkedFile
          if (
            isID(data.fileID) && isInput(linked) && linked.id === data.fileID &&
            typeof linked.path === "string" && linked.path.trim() && !linked.path.includes("\0")
          ) file = true
        }
      } else {
        if (!Array.isArray(structured.items)) continue
        if (selection?.rules && input.kind === "experience" && input.cursor === cursor &&
          !input.scope && !input.query && !input.parentID && !input.fileType && !input.trash) {
          listed = true
          cursor = typeof structured.cursor === "string" && structured.cursor ? structured.cursor : undefined
          for (const item of structured.items) {
            if (isInput(item) && item.kind === "experience" && item.status === "ready" && isID(item.id))
              ready.add(item.id)
          }
        }
      }
      seen.add(key(input))
      repeated = false
    }
  }

  const pending = selection && !container ? [...selection.ids].filter((id) => !delivered.has(id)) : undefined
  const policy = selection?.rules && !experience && pending && (selection.typed || !pending.length)
    ? { listed, cursor, ready: [...ready].filter(id => !seen.has(key({ id }))) }
    : undefined
  const catalog = policy && (!policy.listed || !!policy.cursor)
  const available = pending && [...pending, ...(policy?.ready ?? [])]
  const complete = available?.length === 0 && !catalog
  const definitions = available
    ? tools.flatMap((item) => {
        if (item !== tool) return [item]
        if (complete) return []
        return [new ToolDefinition({
          ...item,
          deferLoading: undefined,
          description: policy
            ? "Read remaining attachments by id. To check a standing rule, list work experiences once with kind=experience, then read only relevant ready items by id. Use separate calls for listing and reading."
            : "Read the remaining selected items by ID, once each, together in this turn. Use each returned file path to read the actual file if needed.",
          inputSchema: {
            type: "object",
            properties: {
              ...(available.length ? { id: { type: "string", enum: available } } : {}),
              ...(catalog ? { kind: { type: "string", enum: ["experience"] } } : {}),
              ...(catalog && policy.cursor ? { cursor: { type: "string", enum: [policy.cursor] } } : {}),
            },
            required: catalog ? available.length ? [] : policy.cursor ? ["kind", "cursor"] : ["kind"] : ["id"],
            additionalProperties: false,
          },
        })]
      })
    : tools
  const guidance = complete
    ? [
        "The selected workspace items have already been returned.",
        file
          ? "For attached files and documents linked to work experiences, read the actual contents at data.path or linkedFile.path with an available file or media tool. A path alone is not file content."
          : "The selected content is in the tool results. No further lookup is needed.",
        ...(policy ? [
          "No applicable saved rule is available. Do not search again. Report facts the material actually establishes, but never turn a proposed choice into an approved requirement or use an item's position as its missing ID.",
          "When a decision needs an absent rule, mark that field unknown. Use the user's missing-value convention; for JSON without one use null where permitted, not a guess, false, zero or an empty list.",
        ] : []),
        "Use only rules stated in the provided sources. A draft cannot establish the rules for judging itself. When a rule, ID or calculation policy is missing, use the user's requested unknown value for each affected field or state what is missing. Do not search elsewhere.",
        "Preserve the requested field names, units and value types. Distinguish individual values from lists and amounts from rates. Apply the stated rounding rule after calculating.",
      ].join(" ")
    : policy
      ? ruleGuidance(policy, pending ?? [])
    : repeated
      ? "This workspace lookup has already been answered. Use its previous result. Only request a different item or next page if needed for the user's task."
      : undefined

  return {
    definitions,
    guidance,
    complete,
    // Reserve synchronously so two calls in the same provider batch cannot both
    // read the same item. The next turn rebuilds from successful results only.
    skip(input: unknown) {
      if (!isInput(input)) return
      const list = catalog && input.kind === "experience" && input.cursor === policy.cursor &&
        Object.keys(input).every(k => k === "kind" || k === "cursor")
      if (available && !list && (typeof input.id !== "string" || !available.includes(input.id) ||
        Object.keys(input).some(key => key !== "id")))
        return { skipped: "outside_selection", message: guidance ?? "Use only the remaining selected IDs.", remaining: available }
      const lookup = key(input)
      if (seen.has(lookup)) return { skipped: "already_read", message: "The same lookup was already requested. Use its result instead of repeating the request." }
      seen.add(lookup)
    },
  }
}

function ruleGuidance(policy: { listed: boolean; cursor?: string; ready: string[] }, pending: string[]) {
  return [
    ...(pending.length ? ["Read the remaining selected items by ID now: " + pending.join(", ") + "."] : []),
    ...(!policy.listed
      ? ['For this evaluation, also check the personal rules directory using workspace_read({"kind":"experience"}) once, in the same response as the attachment reads.']
      : []),
    ...(policy.ready.length
      ? ["Compare the saved experience titles and summaries with the task AND the document content. Read the matching ready rule(s) by id together before judging. A draft cannot establish its own rules. Do not treat a summary as full instructions."]
      : []),
    ...(policy.cursor ? ["If no match yet, request the next experience page using kind=experience and cursor=" + policy.cursor + "."] : []),
    "Use only applicable ready rules. If none match, report missing evidence in the requested format. Never use unrelated files, commands or repeated keyword searches to guess a missing rule.",
  ].join(" ")
}
