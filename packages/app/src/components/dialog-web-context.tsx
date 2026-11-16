import { WebLoading } from "@/components/web-loading"
import { For, Show, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Button } from "@stodex-ai/ui/button"
import type { ContextData } from "@stodex-ai/schema/context-report"
import type { DirectorySDK } from "@/context/sdk"
import { formatContextTokens, groupContextSources } from "@/utils/web-context-format"
import { generateContextSuggestions } from "@/utils/web-context-suggestions"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import "./dialog-web-context.css"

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
    <Dialog title="Context Usage" size="large">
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
          <p role="status">Report for the previously selected session.</p>
        </Show>
        <Show when={state.data}>
          {(data) => (
            <>
              <div data-slot="context-overview">
                <div data-slot="context-grid" aria-label="Context token distribution">
                  <For each={data().gridRows}>
                    {(row) => (
                      <div>
                        <For each={row}>
                          {(square) => (
                            <span
                              data-color={square.color}
                              title={`${square.categoryName}: ${formatContextTokens(square.tokens)} tokens`}
                            >
                              {square.categoryName === "Free space"
                                ? "⛶ "
                                : square.categoryName === "Autocompact buffer"
                                  ? "⛝ "
                                  : square.squareFullness >= 0.7
                                    ? "⛁ "
                                    : "⛀ "}
                            </span>
                          )}
                        </For>
                      </div>
                    )}
                  </For>
                </div>
                <div class="space-y-1 min-w-0">
                  <p>{data().model}</p>
                  <Show when={data().modelID}>
                    <p class="text-text-weak break-all">{data().modelID}</p>
                  </Show>
                  <p>
                    {data().rawMaxTokens > 0
                      ? `${!data().apiUsage || data().previousUsageModel ? "~" : ""}${formatContextTokens(data().totalTokens)}/${formatContextTokens(data().rawMaxTokens)} tokens (${data().percentage}%)`
                      : "Context window: unknown"}
                  </p>
                  <Show when={data().previousUsageModel}>{(model) => <p>Last input measured on {model()}</p>}</Show>
                  <Show when={data().cacheHitRate !== undefined}>
                    <p>
                      Cache hit rate: {data().cacheHitRate?.toFixed(0)}%
                      {data().cacheHitRate! < (data().cacheThreshold ?? 0)
                        ? ` (below ${data().cacheThreshold}% threshold)`
                        : ""}
                    </p>
                  </Show>
                  <Show when={data().autoCompactThreshold}>
                    {(threshold) => <p>Auto-compact threshold: {threshold().toLocaleString()} tokens</p>}
                  </Show>
                  <Show when={data().lastCompaction} keyed>
                    {(decision) => (
                      <div class="text-text-weak">
                        <p>
                          Last auto-compact:{" "}
                          {decision.trigger === "overflow"
                            ? "provider reported context overflow"
                            : "input crossed the threshold"}
                        </p>
                        <p>
                          Next input {decision.source === "provider-count" ? "provider count" : "estimate"}:{" "}
                          {decision.projectedInput.toLocaleString()} · threshold {decision.threshold.toLocaleString()}
                        </p>
                        {decision.previousInput === undefined ? null : (
                          <p>
                            Previous input: {decision.previousInput.toLocaleString()} · change{" "}
                            {(decision.projectedInput - decision.previousInput).toLocaleString(undefined, {
                              signDisplay: "always",
                            })}
                          </p>
                        )}
                      </div>
                    )}
                  </Show>
                  <p class="text-text-weak italic">Estimated usage by category</p>
                  <For each={data().categories.filter((category) => category.tokens > 0 && !category.isDeferred)}>
                    {(category) => (
                      <p data-color={category.color}>
                        {category.name}: {formatContextTokens(category.tokens)} tokens (
                        {((category.tokens / Math.max(1, data().rawMaxTokens)) * 100).toFixed(1)}%)
                      </p>
                    )}
                  </For>
                </div>
              </div>
              <Show when={data().mcpTools.length}>
                <section>
                  <h3>MCP tools · /mcp</h3>
                  <Show
                    when={state.detailed}
                    fallback={
                      <p>
                        {data().mcpTools.length} tools ·{" "}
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
                      <h4>Loaded</h4>
                      <For each={data().mcpTools.filter((tool) => tool.isLoaded)}>
                        {(tool) => (
                          <p>
                            {tool.name}: {formatContextTokens(tool.tokens)} tokens
                          </p>
                        )}
                      </For>
                      <h4>Available (loaded on-demand)</h4>
                      <For each={data().mcpTools.filter((tool) => !tool.isLoaded)}>{(tool) => <p>{tool.name}</p>}</For>
                    </Show>
                  </Show>
                </section>
              </Show>
              <Show when={data().agents.length}>
                <section>
                  <h3>Custom agents · /agents</h3>
                  <Show
                    when={state.detailed}
                    fallback={
                      <p>
                        {data().agents.length} agents ·{" "}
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
                  <h3>Memory files · /memory</h3>
                  <Show
                    when={state.detailed}
                    fallback={
                      <p>
                        {data().memoryFiles.length} files ·{" "}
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
                    <h3>Skills · /skills</h3>
                    <Show
                      when={state.detailed}
                      fallback={
                        <p>
                          {skills().skillFrontmatter.length} skills · {formatContextTokens(skills().tokens)} tokens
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
                <Button variant="ghost" onClick={() => setState("detailed", true)}>
                  /context all to expand
                </Button>
              </Show>
              <Show when={generateContextSuggestions(data()).length}>
                <section>
                  <h3>Suggestions</h3>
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
    </Dialog>
  )
}
