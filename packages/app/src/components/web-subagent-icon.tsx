import { createMemo } from "solid-js"
import glyphs from "./session-icons/subagents.png"

export function WebSubagentIcon(props: { seed: string }) {
  const index = createMemo(() => [...props.seed].reduce((hash, ch) => (hash * 31 + ch.charCodeAt(0)) >>> 0, 0) % 4)
  return (
    <svg
      class="web-subagents-avatar"
      width="22"
      height="22"
      viewBox="0 0 16 16"
      overflow="hidden"
      aria-hidden="true"
      data-glyph={index()}
    >
      <image href={glyphs} x={-16 * index()} width="64" height="16" />
    </svg>
  )
}
