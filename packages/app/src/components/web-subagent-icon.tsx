import { createMemo } from "solid-js"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import glyphs from "./session-icons/subagents.png"

export function WebSubagentIcon(props: { seed: string; inline?: boolean }) {
  const count = 16
  const size = 24
  const index = createMemo(() => [...props.seed].reduce((hash, ch) => (hash * 31 + ch.charCodeAt(0)) >>> 0, 0) % count)
  if (props.inline) return <InterfaceIcon name="bot" class="web-subagents-avatar" size={14} data-glyph={index()} />
  return (
    <svg
      class="web-subagents-avatar"
      width="22"
      height="22"
      viewBox={`0 0 ${size} ${size}`}
      overflow="hidden"
      aria-hidden="true"
      data-glyph={index()}
    >
      <image href={glyphs} x={-size * index()} width={size * count} height={size} />
    </svg>
  )
}
