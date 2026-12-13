import { WebLoading } from "@/components/web-loading"
import { For, Show, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { WebCommandDialog } from "./web-command-dialog"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import type { ContextData } from "@stodex-ai/schema/context-report"
import type { DirectorySDK } from "@/context/sdk"
import { formatContextTokens, groupContextSources } from "@/utils/web-context-format"
import { generateContextSuggestions } from "@/utils/web-context-suggestions"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import "./dialog-web-context.css"

const categoryLabels = new Map([
  ["System prompt & tools", "系统提示词与工具"],
  ["System prompt", "系统提示词"],
  ["System tools", "系统工具"],
  ["MCP tools", "MCP 工具"],
  ["Custom agents", "自定义智能体"],
  ["Memory files", "记忆文件"],
  ["Skills", "技能"],
  ["Messages", "会话消息"],
  ["Free space", "可用空间"],
  ["Autocompact buffer", "自动压缩预留空间"],
])

// CCB ContextVisualization grid/categories/source groups, with the CLI's server-side report.
export function DialogWebContext(props: {
  sdk: DirectorySDK
  sessionID?: string
  providerID?: string
  modelID?: string
  detailed: boolean
  active: () => boolean
}) {
  const sdk = props.sdk
  const language = useLanguage()
  const l = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const label = (name: string) => l(categoryLabels.get(name) ?? name, name)
  const controller = new AbortController()
  const [state, setState] = createStore({
    loading: true,
    error: "",
    data: undefined as ContextData | undefined,
    detailed: props.detailed,
  })
  onCleanup(() => controller.abort())
  onMount(() => {
    void sdk.client.webSession
      .context(
        { sessionID: props.sessionID, providerID: props.providerID, modelID: props.modelID },
        { signal: controller.signal, throwOnError: true },
      )
      .then(
        (result) => {
          if (!controller.signal.aborted) setState({ data: result.data, loading: false })
        },
        (error: unknown) => {
          if (!controller.signal.aborted)
            setState({
              error:
                error && typeof error === "object" && "message" in error && typeof error.message === "string"
                  ? error.message
                  : formatServerError(error, language.t, language.t("common.requestFailed")),
              loading: false,
            })
        },
      )
  })
  return (
    <WebCommandDialog title={l("上下文使用情况", "Context Usage")} size="large">
      <div data-component="web-context-report">
        <Show when={state.loading}>
          <p>
            <WebLoading fill />
          </p>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <Show when={!props.active()}>
          <p role="status">{l("这是上一个会话的报告。", "Report for the previously selected session.")}</p>
        </Show>
        <Show when={state.data}>
          {(data) => (
            <>
              <div data-slot="context-overview">
                <div data-slot="context-grid" aria-label={l("上下文用量分布", "Context token distribution")}>
                  <For each={data().gridRows}>
                    {(row) => (
                      <div data-slot="context-grid-row" style={{ "--context-columns": row.length }}>
                        <For each={row}>
                          {(square) => (
                            <span
                              data-slot="context-cell"
                              data-color={square.color}
                              data-state={
                                square.categoryName === "Free space"
                                  ? "free"
                                  : square.categoryName === "Autocompact buffer"
                                    ? "reserved"
                                    : "used"
                              }
                              style={{ "--context-fill": `${Math.max(0, Math.min(1, square.squareFullness)) * 100}%` }}
                              title={`${label(square.categoryName)} · ${formatContextTokens(square.tokens)} tokens`}
                            />
                          )}
                        </For>
                      </div>
                    )}
                  </For>
                </div>
                <div data-slot="context-summary">
                  <p data-slot="context-model">{data().model}</p>
                  <Show when={data().modelID}>
                    <p data-slot="context-model-id">{data().modelID}</p>
                  </Show>
                  <p data-slot="context-usage">
                    {data().rawMaxTokens > 0
                      ? `${!data().apiUsage || data().previousUsageModel ? "~" : ""}${formatContextTokens(data().totalTokens)}/${formatContextTokens(data().rawMaxTokens)} tokens (${data().percentage}%)`
                      : l("上下文容量：未知", "Context window: unknown")}
                  </p>
                  <Show when={data().previousUsageModel}>
                    {(model) => (
                      <p>
                        {l("上次输入计量使用模型：", "Last input measured on ")}
                        {model()}
                      </p>
                    )}
                  </Show>
                  <Show when={data().cacheHitRate !== undefined}>
                    <p>
                      {l("缓存命中率：", "Cache hit rate: ")}
                      {data().cacheHitRate?.toFixed(0)}%
                      {data().cacheHitRate! < (data().cacheThreshold ?? 0)
                        ? l(`（低于 ${data().cacheThreshold}% 阈值）`, ` (below ${data().cacheThreshold}% threshold)`)
                        : ""}
                    </p>
                  </Show>
                  <Show when={data().autoCompactThreshold}>
                    {(threshold) => (
                      <p>
                        {l("自动压缩阈值：", "Auto-compact threshold: ")}
                        {threshold().toLocaleString()} tokens
                      </p>
                    )}
                  </Show>
                  <Show when={data().lastCompaction} keyed>
                    {(decision) => (
                      <div class="text-text-weak">
                        <p>
                          {l("上次自动压缩原因：", "Last auto-compact: ")}
                          {decision.trigger === "overflow"
                            ? l("供应商报告上下文超限", "provider reported context overflow")
                            : l("输入超过阈值", "input crossed the threshold")}
                        </p>
                        <p>
                          {l("下次输入", "Next input ")}
                          {decision.source === "provider-count"
                            ? l("供应商计数", "provider count")
                            : l("估算", "estimate")}
                          : {decision.projectedInput.toLocaleString()} · {l("阈值", "threshold")}{" "}
                          {decision.threshold.toLocaleString()}
                        </p>
                        {decision.previousInput === undefined ? null : (
                          <p>
                            {l("上次输入：", "Previous input: ")}
                            {decision.previousInput.toLocaleString()} · {l("变化", "change")}{" "}
                            {(decision.projectedInput - decision.previousInput).toLocaleString(undefined, {
                              signDisplay: "always",
                            })}
                          </p>
                        )}
                      </div>
                    )}
                  </Show>
                  <p data-slot="context-category-heading">{l("各类内容的估算用量", "Estimated usage by category")}</p>
                  <dl data-slot="context-categories">
                    <For each={data().categories.filter((category) => category.tokens > 0 && !category.isDeferred && category.name !== "Autocompact buffer" && category.name !== "Free space")}>
                      {(category) => (
                        <div>
                          <dt><span data-slot="context-category-marker" data-color={category.color} aria-hidden="true" />{label(category.name)}</dt>
                          <dd>
                            {formatContextTokens(category.tokens)} tokens (
                            {((category.tokens / Math.max(1, data().rawMaxTokens)) * 100).toFixed(1)}%)
                          </dd>
                        </div>
                      )}
                    </For>
                  </dl>
                  <Show when={data().categories.filter((category) => category.tokens > 0 && (category.name === "Autocompact buffer" || category.name === "Free space"))}>
                    {(capacity) => <Show when={capacity().length > 0}>
                      <p data-slot="context-category-heading">{l("可用与预留空间（未计入已用）", "Available and reserved space (excluded from usage)")}</p>
                      <dl data-slot="context-categories" data-capacity>
                        <For each={capacity()}>
                          {(category) => (
                            <div>
                              <dt>{label(category.name)}</dt>
                              <dd>{formatContextTokens(category.tokens)} tokens</dd>
                            </div>
                          )}
                        </For>
                      </dl>
                    </Show>}
                  </Show>
                </div>
              </div>
              <Show when={data().mcpTools.length}>
                <section>
                  <h3>{l("MCP 工具 · /mcp", "MCP tools · /mcp")}</h3>
                  <Show
                    when={state.detailed}
                    fallback={
                      <p>
                        {data().mcpTools.length} {l("个工具", "tools")} ·{" "}
                        {formatContextTokens(data().mcpTools.reduce((sum, tool) => sum + tool.tokens, 0))} tokens
                      </p>
                    }
                  >
                    <Show
                      when={data().mcpTools.some((tool) => tool.isLoaded === false)}
                      fallback={
                        <For each={data().mcpTools}>
                          {(tool) => (
                            <p>
                              {tool.name}: {formatContextTokens(tool.tokens)} tokens
                            </p>
                          )}
                        </For>
                      }
                    >
                      <h4>{l("已加载", "Loaded")}</h4>
                      <For each={data().mcpTools.filter((tool) => tool.isLoaded)}>
                        {(tool) => (
                          <p>
                            {tool.name}: {formatContextTokens(tool.tokens)} tokens
                          </p>
                        )}
                      </For>
                      <h4>{l("可用（按需加载）", "Available (loaded on-demand)")}</h4>
                      <For each={data().mcpTools.filter((tool) => !tool.isLoaded)}>{(tool) => <p>{tool.name}</p>}</For>
                    </Show>
                  </Show>
                </section>
              </Show>
              <Show when={data().agents.length}>
                <section>
                  <h3>{l("自定义智能体 · /agents", "Custom agents · /agents")}</h3>
                  <Show
                    when={state.detailed}
                    fallback={
                      <p>
                        {data().agents.length} {l("个智能体", "agents")} ·{" "}
                        {formatContextTokens(data().agents.reduce((sum, item) => sum + item.tokens, 0))} tokens
                      </p>
                    }
                  >
                    <For each={groupContextSources(data().agents)}>
                      {(group) => (
                        <>
                          <h4>{group.source}</h4>
                          <For each={group.items}>
                            {(item) => (
                              <p>
                                {item.agentType}: {formatContextTokens(item.tokens)} tokens
                              </p>
                            )}
                          </For>
                        </>
                      )}
                    </For>
                  </Show>
                </section>
              </Show>
              <Show when={data().memoryFiles.length}>
                <section>
                  <h3>{l("记忆文件 · /memory", "Memory files · /memory")}</h3>
                  <Show
                    when={state.detailed}
                    fallback={
                      <p>
                        {data().memoryFiles.length} {l("个文件", "files")} ·{" "}
                        {formatContextTokens(data().memoryFiles.reduce((sum, item) => sum + item.tokens, 0))} tokens
                      </p>
                    }
                  >
                    <For each={data().memoryFiles}>
                      {(item) => (
                        <p class="break-all">
                          {item.path}: {formatContextTokens(item.tokens)} tokens
                        </p>
                      )}
                    </For>
                  </Show>
                </section>
              </Show>
              <Show when={data().skills}>
                {(skills) => (
                  <section>
                    <h3>{l("技能 · /skills", "Skills · /skills")}</h3>
                    <Show
                      when={state.detailed}
                      fallback={
                        <p>
                          {skills().skillFrontmatter.length} {l("个技能", "skills")} · {formatContextTokens(skills().tokens)} tokens
                        </p>
                      }
                    >
                      <For each={groupContextSources(skills().skillFrontmatter)}>
                        {(group) => (
                          <>
                            <h4>{group.source}</h4>
                            <For each={group.items}>
                              {(item) => (
                                <p>
                                  {item.name}: ~{formatContextTokens(item.tokens)} tokens
                                </p>
                              )}
                            </For>
                          </>
                        )}
                      </For>
                    </Show>
                  </section>
                )}
              </Show>
              <Show when={!state.detailed}>
                <ButtonV2 variant="ghost" onClick={() => setState("detailed", true)}>
                  {l("展开全部详情", "Expand all details")}
                </ButtonV2>
              </Show>
              <Show when={generateContextSuggestions(data()).length}>
                <section>
                  <h3>{l("建议", "Suggestions")}</h3>
                  <For each={generateContextSuggestions(data())}>
                    {(item) => (
                      <div class="mb-2">
                        <p>
                          {item.title}
                          {item.savingsTokens ? ` → save ~${formatContextTokens(item.savingsTokens)}` : ""}
                        </p>
                        <p class="text-text-weak">{item.detail}</p>
                      </div>
                    )}
                  </For>
                </section>
              </Show>
            </>
          )}
        </Show>
      </div>
    </WebCommandDialog>
  )
}
