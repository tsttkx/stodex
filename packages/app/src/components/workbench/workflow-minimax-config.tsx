import { MediaGeneration } from "@stodex-ai/schema/media-generation"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { SelectV2 } from "@stodex-ai/ui/v2/select-v2"
import { Index, Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { WorkflowSourceSelect } from "./workflow-source-select"

export function WorkflowMiniMaxConfig(props: {
  id: string
  inputs: readonly string[]
  node: Workbench.Node
  startID?: string
  disabled?: boolean
  variables: ReadonlyMap<string, Workbench.Field["type"] | undefined>
  sourceLabel: (key: string) => string
  patch: (change: Partial<Workbench.NodeConfig>) => void
}) {
  const language = useLanguage()
  const l = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const config = () => props.node.config ?? {}
  const media = () => config().media ?? {}
  const change = (value: Partial<MediaGeneration.Options>) => props.patch({ media: { ...media(), ...value } })
  const image = () => props.node.kind === "image-generation"
  const legacy = () => (image() ? MediaGeneration.legacyImage(props.id) : MediaGeneration.legacyVideo(props.id))
  const roles = () =>
    MediaGeneration.availableRoles(props.id, image() ? "image" : "video").filter((role) =>
      props.inputs.includes(MediaGeneration.roleKind(role)),
    )
  const label = (role: MediaGeneration.Role) =>
    ({
      reference_image: l("参考图", "Reference image"),
      first_frame: l("首帧", "First frame"),
      last_frame: l("尾帧", "Last frame"),
      reference_video: l("参考视频", "Reference video"),
      reference_audio: l("参考音频", "Reference audio"),
    })[role]
  const refs = () =>
    config().mediaInputs ??
    (config().input
      ? [
          {
            role: (image() || props.id === "S2V-01" ? "reference_image" : "first_frame") as MediaGeneration.Role,
            source: config().input!,
          },
        ]
      : [])
  const update = (items: (typeof MediaGeneration.Input.Type)[]) => props.patch({ input: undefined, mediaInputs: items })
  const frame = () => refs().some((r) => r.role === "first_frame" || r.role === "last_frame")
  const nextRole = () => {
    const current = refs()
    const remaining = roles().filter((role) => {
      const isFrame = role === "first_frame" || role === "last_frame"
      if (current.length && !image() && frame() !== isFrame) return false
      const max = isFrame || legacy() ? 1 : image() ? 16 : role === "reference_image" ? 9 : 3
      return current.filter((r) => r.role === role).length < max
    })
    return !current.length && remaining.includes("first_frame") ? "first_frame" : remaining[0]
  }
  const error = () =>
    MediaGeneration.checkMiniMax(
      props.id,
      image() ? "image" : "video",
      media(),
      refs().map((r) => r.role),
      config().size,
      config().seconds,
    )
  const select = (
    name: string,
    values: readonly string[],
    current: string,
    set: (key: string) => void,
    display?: (key: string) => string,
  ) => (
    <div class="wb-choice-field">
      <span>{name}</span>
      <SelectV2
        class="wb-node-select"
        aria-label={name}
        options={[...values]}
        current={current}
        label={display ?? ((key) => key)}
        disabled={props.disabled}
        allowDuplicateSelectionEvents={false}
        onSelect={(key) => key && set(key)}
      />
    </div>
  )
  const toggle = (title: string, current: boolean, set: (value: boolean) => void) => (
    <label class="wb-minimax-toggle">
      <span>{title}</span>
      <input
        type="checkbox"
        checked={current}
        disabled={props.disabled}
        onChange={(e) => set(e.currentTarget.checked)}
      />
    </label>
  )
  const auto = (key: string) => (key === "auto" || key === "adaptive" ? l("自动", "Automatic") : key)
  return (
    <div class="wb-minimax">
      <Show when={roles().length}>
        <div class="wb-minimax-heading">
          <span>{l("参考素材", "Reference media")}</span>
          <button
            type="button"
            class="wb-secondary"
            disabled={props.disabled || !nextRole()}
            onClick={() => {
              const role = nextRole()
              if (role) update([...refs(), { role, source: "" }])
            }}
          >
            <InterfaceIcon name="plus" size={14} />
            {l("添加素材", "Add reference")}
          </button>
        </div>
        <Index each={refs()}>
          {(ref, i) => (
            <div class="wb-minimax-ref">
              <SelectV2
                class="wb-node-select"
                aria-label={l("素材用途", "Reference role")}
                options={[...roles()]}
                current={ref().role}
                label={label}
                disabled={props.disabled}
                allowDuplicateSelectionEvents={false}
                onSelect={(role) =>
                  role &&
                  update(
                    refs().map((r, n) =>
                      n === i
                        ? {
                            role,
                            source: MediaGeneration.roleKind(role) === MediaGeneration.roleKind(r.role) ? r.source : "",
                          }
                        : r,
                    ),
                  )
                }
              />
              <WorkflowSourceSelect
                node={props.node.id + "-" + i}
                startID={props.startID}
                label={l("素材来源", "Source")}
                value={ref().source}
                sources={[...props.variables]
                  .filter(
                    ([, type]) =>
                      !type || type === "object" || type === "string" || type === MediaGeneration.roleKind(ref().role),
                  )
                  .map(([key]) => key)}
                sourceLabel={props.sourceLabel}
                disabled={props.disabled}
                onChange={(source) => update(refs().map((r, n) => (n === i ? { ...r, source } : r)))}
              />
              <button
                type="button"
                aria-label={l("移除素材", "Remove reference")}
                disabled={props.disabled}
                onClick={() => update(refs().filter((_, n) => i !== n))}
              >
                <InterfaceIcon name="x" size={14} />
              </button>
            </div>
          )}
        </Index>
      </Show>
      <div class="wb-media-options">
        <Show
          when={image()}
          fallback={
            <>
              <Show when={MediaGeneration.resolutions(props.id, config().seconds).length}>
                {select(
                  l("分辨率", "Resolution"),
                  MediaGeneration.resolutions(
                    props.id,
                    config().seconds,
                    refs().some((r) => r.role === "last_frame"),
                  ),
                  media().resolution ?? "768P",
                  (key) => change({ resolution: key as MediaGeneration.Options["resolution"] }),
                )}
                {select(
                  l("时长（秒）", "Duration (seconds)"),
                  legacy()
                    ? ["6", "10"]
                    : Array.from({ length: props.id === "MiniMax-H3-Max" ? 11 : 12 }, (_, i) =>
                        String(i + (props.id === "MiniMax-H3-Max" ? 5 : 4)),
                      ),
                  String(config().seconds ?? 6),
                  (value) => props.patch({ seconds: Number(value) }),
                )}
              </Show>
              <Show when={!legacy()}>
                {select(
                  l("宽高比", "Aspect ratio"),
                  frame()
                    ? ["adaptive"]
                    : refs().length && props.id !== "MiniMax-H3-Lite"
                      ? ["adaptive", ...MediaGeneration.videoRatios]
                      : MediaGeneration.videoRatios,
                  media().ratio ?? (frame() || (refs().length && props.id !== "MiniMax-H3-Lite") ? "adaptive" : "16:9"),
                  (ratio) => change({ ratio }),
                  auto,
                )}
              </Show>
            </>
          }
        >
          <label>
            {l("生成张数", "Image count")}
            <input
              type="number"
              min="1"
              max={legacy() ? 9 : 10}
              value={media().count ?? 1}
              disabled={props.disabled}
              onChange={(e) => change({ count: e.currentTarget.valueAsNumber || 1 })}
            />
          </label>
          <Show when={!config().size}>
            {select(
              l("宽高比", "Aspect ratio"),
              legacy()
                ? MediaGeneration.imageRatios.filter((r) => r !== "21:9" || props.id !== "image-01-live")
                : [...new Set(["auto", ...MediaGeneration.imageRatios, ...(media().ratio ? [media().ratio!] : [])])],
              media().ratio ?? (legacy() ? "1:1" : "auto"),
              (ratio) => change({ ratio }),
              auto,
            )}
          </Show>
          <Show when={!legacy() && !config().size}>
            {select(l("画面面积", "Image area"), ["1K", "2K", "4K"], media().area ?? "4K", (key) =>
              change({ area: key as MediaGeneration.Options["area"] }),
            )}
          </Show>
        </Show>
      </div>
      <details class="wb-minimax-advanced">
        <summary>{l("高级参数", "Advanced options")}</summary>
        <Show when={image()}>
          <Show when={!legacy() && !config().size}>
            <label>
              {l("自定义宽高比", "Custom aspect ratio")}
              <input
                placeholder="5:4"
                value={media().ratio === "auto" ? "" : (media().ratio ?? "")}
                disabled={props.disabled}
                onChange={(e) => change({ ratio: e.currentTarget.value.trim() || undefined })}
              />
            </label>
          </Show>
          <Show when={props.id !== "image-01-live"}>
            <label>
              {l("指定像素尺寸", "Exact dimensions")}
              <input
                placeholder={l("例如 1024x1024", "e.g. 1024x1024")}
                value={config().size ?? ""}
                disabled={props.disabled}
                onChange={(e) => {
                  const size = e.currentTarget.value.trim()
                  props.patch({
                    size: size || undefined,
                    media: { ...media(), ...(size ? { area: undefined, ratio: undefined } : {}) },
                  })
                }}
              />
            </label>
          </Show>
          <div class="wb-media-options">
            <Show when={!legacy()}>
              {select(
                l("图片格式", "Image format"),
                ["png", "jpeg", "webp"],
                media().format ?? "png",
                (key) => change({ format: key as MediaGeneration.Options["format"] }),
                (key) => key.toUpperCase(),
              )}
            </Show>
            {select(
              l("返回方式", "Response format"),
              ["url", "base64"],
              media().response ?? "url",
              (key) =>
                change({
                  response: key as MediaGeneration.Options["response"],
                  ...(key === "base64" ? { stream: false } : {}),
                }),
              (key) => (key === "url" ? "URL" : "Base64"),
            )}
          </div>
          <Show when={!legacy() && media().response !== "base64"}>
            {toggle(l("流式接收图片", "Stream images"), media().stream ?? false, (stream) => change({ stream }))}
          </Show>
          <Show when={legacy()}>
            <label>
              {l("随机种子", "Seed")}
              <input
                type="number"
                value={media().seed ?? ""}
                disabled={props.disabled}
                onChange={(e) => change({ seed: e.currentTarget.value ? e.currentTarget.valueAsNumber : undefined })}
              />
            </label>
          </Show>
          <Show when={props.id === "image-01-live"}>
            {select(
              l("画风", "Style"),
              ["auto", ...MediaGeneration.liveStyles],
              media().style ?? "auto",
              (key) => change(key === "auto" ? { style: undefined, styleWeight: undefined } : { style: key }),
              auto,
            )}
            <Show when={media().style}>
              <label>
                {l("风格强度", "Style weight")}
                <input
                  type="number"
                  step="0.1"
                  min="0.1"
                  max="1"
                  value={media().styleWeight ?? ""}
                  placeholder="0.8"
                  disabled={props.disabled}
                  onChange={(e) =>
                    change({ styleWeight: e.currentTarget.value ? e.currentTarget.valueAsNumber : undefined })
                  }
                />
              </label>
            </Show>
          </Show>
        </Show>
        <Show when={!image() && !legacy()}>
          {toggle(l("生成音轨", "Generate audio"), media().audio ?? true, (audio) => change({ audio }))}
        </Show>
        <Show when={props.id === "MiniMax-H3-Max"}>
          {select(
            l("提示词扩写", "Prompt expansion"),
            ["disabled", "balanced", "quality"],
            media().expansion ?? "balanced",
            (key) => change({ expansion: key as MediaGeneration.Options["expansion"] }),
            (key) =>
              key === "balanced"
                ? l("均衡", "Balanced")
                : key === "quality"
                  ? l("质量优先", "Quality")
                  : l("关闭", "Off"),
          )}
        </Show>
        <Show when={legacy() || (image() && !refs().length)}>
          {toggle(l("提示词优化", "Enhance prompt"), media().enhance ?? (!image() || !legacy()), (enhance) =>
            change({ enhance }),
          )}
        </Show>
        <Show when={!image() || legacy()}>
          {toggle(l("AIGC 水印", "AIGC watermark"), media().watermark ?? false, (watermark) => change({ watermark }))}
        </Show>
      </details>
      <Show when={error()}>
        <small class="wb-minimax-error" role="status">
          {error()}
        </small>
      </Show>
    </div>
  )
}
