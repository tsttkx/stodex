import { render } from "solid-js/web"
import { createSignal, ErrorBoundary, Show, type ComponentProps } from "solid-js"
import Share from "../../../src/components/Share"
import { AnchorIcon, ShareI18nProvider } from "../../../src/components/share/common"
import { CopyButton } from "../../../src/components/share/copy-button"
import { ContentBash } from "../../../src/components/share/content-bash"
import { ContentMarkdown } from "../../../src/components/share/content-markdown"
import { ContentDiff } from "../../../src/components/share/content-diff"
import { ContentCode } from "../../../src/components/share/content-code"
import { Part, ProviderIcon, TodoWriteTool } from "../../../src/components/share/part"

const params = new URLSearchParams(location.search)
const info = {
  id: "ses_fixture",
  slug: "fixture",
  projectID: "project",
  directory: "/project",
  title: "Fixture share",
  version: "1",
  time: { created: 1, updated: 1 },
}
const message = {
  id: "msg_fixture",
  sessionID: info.id,
  role: "user" as const,
  agent: "general",
  model: { providerID: "fixture", modelID: "fixture" },
  time: { created: 1 },
}
const messages = {
  locale: "en",
  copy: "Copy",
  copied: "Copied",
  link_to_message: "Copy link",
  show_more: "Show more",
  show_less: "Show less",
  error: "Error",
  waiting_for_messages: "Waiting",
  status_connected_waiting: "Connected",
  status_connecting: "Connecting",
  status_disconnected: "Disconnected",
  status_reconnecting: "Reconnecting",
  status_error: "Error",
  error_connection_failed: "Connection failed",
}
const text = Array.from({ length: 40 }, (_, i) => `Line ${i} with enough content for real overflow`).join("\n")
function App() {
  const [mounted, setMounted] = createSignal(true)
  const [model, setModel] = createSignal("gpt-4")
  const [size, setSize] = createSignal(16)
  return (
    <>
      <button onClick={() => setMounted(false)}>Unmount</button>
      <button
        onClick={() => {
          setModel("claude-sonnet-4")
          setSize(24)
        }}
      >
        Change provider
      </button>
      <ErrorBoundary fallback={<div>Fixture render error</div>}>
        <Show when={mounted()} fallback={<div>Unmounted</div>}>
          <Show
            when={params.get("mode") === "share"}
            fallback={
              <ShareI18nProvider messages={messages}>
                <div data-test="provider">
                  <ProviderIcon model={model()} size={size()} />
                </div>
                <div data-test="copy" style={{ position: "relative", height: "40px", width: "200px" }}>
                  Copy target
                  <CopyButton text="Fixture copy" />
                </div>
                <div data-test="anchor">
                  <AnchorIcon id="msg_fixture">Anchor</AnchorIcon>
                </div>
                <div data-test="part">
                  <Part
                    part={{
                      type: "text",
                      id: "prt_fixture",
                      messageID: message.id,
                      sessionID: info.id,
                      text: "Fixture text",
                    }}
                    message={message}
                    index={0}
                    last
                  />
                </div>
                <div data-test="bash">
                  <ContentBash command="echo fixture" output={text} />
                </div>
                <div data-test="markdown">
                  <ContentMarkdown text={text.split("\n").join("\n\n")} />
                </div>
                <div data-test="code">
                  <ContentCode code={"<safe> & fixture"} lang={params.get("lang") ?? "text"} />
                </div>
                <div data-test="diff">
                  <ContentDiff diff={"--- a.txt\n+++ b.txt\n@@ -1,2 +1,2 @@\n-\n-old\n+\n+new\n"} />
                </div>
                <Show when={params.get("todos")}>
                  <TodoWriteTool
                    {...{
                      id: "prt_todo",
                      tool: "todowrite",
                      message: {} as ComponentProps<typeof TodoWriteTool>["message"],
                      state: {
                        status: "completed",
                        input: { todos: JSON.parse(params.get("todos")!) },
                        output: "",
                        metadata: {},
                        title: "",
                        time: { start: 1, end: 2 },
                      },
                    }}
                  />
                </Show>
              </ShareI18nProvider>
            }
          >
            <Share
              id="shr_fixture"
              api={params.get("api") ?? "http://127.0.0.1:23101"}
              info={info}
              messages={messages}
            />
          </Show>
        </Show>
      </ErrorBoundary>
    </>
  )
}
render(() => <App />, document.getElementById("root")!)
