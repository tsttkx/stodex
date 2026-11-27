import { onMount, type ComponentProps, splitProps } from "solid-js"

import { interfaceGlyphs } from "../../components/interface-glyphs"

const icons = {
  edit: "square-pen",
  "folder-add-left": "folder-plus",
  folder: "folder",
  branch: "git-branch",
  "grid-plus": "layout-grid",
  help: "circle-help",
  "sidebar-right": "panel-right",
  status: "activity",
  "status-active": "chart-no-axes-column",
  "magnifying-glass": "search",
  menu: "menu",
  plus: "plus",
  "settings-gear": "settings",
  "chevron-down": "chevron-down",
  collapse: "minimize-2",
  check: "check",
  monitor: "monitor",
  "workspace-new": "folder-plus",
  "workspace-isolated": "boxes",
  workspace: "folder-open",
  close: "x",
  "xmark-small": "x",
  "outline-chevron-down": "chevron-down",
  "outline-dots": "ellipsis",
  expand: "maximize-2",
  filetree: "folder-tree",
  split: "columns-2",
  unified: "rows-2",
  review: "file-diff",
  "outline-sliders": "sliders-horizontal",
  "outline-copy": "reply-copy",
  "outline-square-arrow": "external-link",
  reset: "undo-2",
  archive: "archive",
} as const

const spriteID = "stodex-v2-icon-sprite"
const symbol = (name: keyof typeof icons) => `stodex-v2-icon-${name}`
let spriteInserted = false

function ensureSprite() {
  if (spriteInserted) return
  if (typeof document === "undefined") return
  if (document.getElementById(spriteID)) {
    spriteInserted = true
    return
  }

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  svg.id = spriteID
  svg.setAttribute("aria-hidden", "true")
  svg.setAttribute("width", "0")
  svg.setAttribute("height", "0")
  svg.style.position = "absolute"
  svg.style.overflow = "hidden"
  svg.innerHTML = Object.entries(icons)
    .map(
      ([name, icon]) =>
        `<symbol id="${symbol(name as keyof typeof icons)}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${interfaceGlyphs[icon]}</symbol>`,
    )
    .join("")
  document.body.insertBefore(svg, document.body.firstChild)
  spriteInserted = true
}

export interface IconProps extends ComponentProps<"svg"> {
  name: keyof typeof icons | (string & {})
  size?: "small" | "normal" | "large"
}

export function Icon(props: IconProps) {
  const [split, rest] = splitProps(props, ["name", "size"])
  const iconName = () => (Object.hasOwn(icons, split.name) ? (split.name as keyof typeof icons) : "plus")
  const pixelSize = () => (split.size === "small" ? 14 : split.size === "large" ? 20 : 16)
  onMount(ensureSprite)

  return (
    <svg
      {...rest}
      data-slot="icon-svg"
      width={pixelSize()}
      height={pixelSize()}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden={rest["aria-hidden"] ?? "true"}
    >
      <use href={`#${symbol(iconName())}`} />
    </svg>
  )
}
