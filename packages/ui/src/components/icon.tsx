import { onMount, splitProps, type ComponentProps } from "solid-js"

import { interfaceGlyphs } from "./interface-glyphs"

const icons = {
  "align-right": "arrow-right-to-line",
  "arrow-up": "arrow-up",
  "arrow-left": "arrow-left",
  "arrow-right": "arrow-right",
  archive: "archive",
  "bubble-5": "message-circle",
  prompt: "terminal",
  brain: "brain",
  fork: "git-fork",
  "bullet-list": "list",
  "check-small": "check",
  "chevron-down": "chevron-down",
  "chevron-left": "chevron-left",
  "chevron-right": "chevron-right",
  "chevron-grabber-vertical": "chevrons-up-down",
  "chevron-double-right": "chevrons-right",
  "circle-x": "circle-x",
  close: "x",
  "close-small": "x",
  checklist: "list-checks",
  console: "square-terminal",
  terminal: "square-terminal",
  "terminal-active": "terminal-square",
  review: "file-diff",
  "review-active": "clipboard-list",
  expand: "maximize-2",
  collapse: "minimize-2",
  code: "code-xml",
  "code-lines": "text-align-start",
  "circle-ban-sign": "ban",
  "edit-small-2": "pencil",
  eye: "eye",
  enter: "corner-down-left",
  folder: "folder",
  "file-tree": "folder-tree",
  "file-tree-active": "list-tree",
  "magnifying-glass": "search",
  "plus-small": "plus",
  plus: "plus",
  "new-session": "square-pen",
  "new-session-active": "square-pen",
  "pencil-line": "pencil-line",
  mcp: "mcp",
  glasses: "glasses",
  "magnifying-glass-menu": "list-filter",
  "window-cursor": "app-window-mac",
  task: "list-todo",
  stop: "stop",
  status: "activity",
  "status-active": "chart-no-axes-column",
  sidebar: "panel-left",
  "sidebar-active": "panel-left-close",
  "layout-left": "panel-left",
  "layout-left-partial": "panel-left-open",
  "layout-left-full": "panel-left-close",
  "layout-right": "panel-right",
  "layout-right-partial": "panel-right-open",
  "layout-right-full": "panel-right-close",
  "square-arrow-top-right": "external-link",
  "open-file": "file-input",
  "speech-bubble": "message-circle",
  comment: "message-square",
  "folder-add-left": "folder-plus",
  github: "github",
  discord: "discord",
  "layout-bottom": "panel-bottom",
  "layout-bottom-partial": "panel-bottom-open",
  "layout-bottom-full": "panel-bottom-close",
  "dot-grid": "grip",
  "circle-check": "circle-check",
  copy: "reply-copy",
  check: "check",
  photo: "image",
  share: "share",
  shield: "shield",
  download: "download",
  menu: "menu",
  server: "server",
  branch: "git-branch",
  edit: "square-pen",
  help: "circle-help",
  "settings-gear": "settings",
  dash: "minus",
  "cloud-upload": "cloud-upload",
  trash: "trash-2",
  sliders: "sliders-horizontal",
  keyboard: "keyboard",
  selector: "chevrons-up-down",
  "arrow-down-to-line": "arrow-down-to-line",
  warning: "triangle-alert",
  reset: "undo-2",
  link: "link",
  providers: "cpu",
  models: "sparkles",
  "arrow-undo-down": "corner-down-left",
} as const

const original = {
  mcp: `<g><path d="M0.972656 9.37176L9.5214 1.60019C10.7018 0.527151 12.6155 0.527151 13.7957 1.60019C14.9761 2.67321 14.9761 4.41295 13.7957 5.48599L7.3397 11.3552" stroke="currentColor" stroke-linecap="round"/><path d="M7.42871 11.2747L13.7957 5.48643C14.9761 4.41338 16.8898 4.41338 18.0702 5.48643L18.1147 5.52688C19.2951 6.59993 19.2951 8.33966 18.1147 9.4127L10.3831 16.4414C9.98966 16.7991 9.98966 17.379 10.3831 17.7366L11.9707 19.1799" stroke="currentColor" stroke-linecap="round"/><path d="M11.6587 3.54346L5.33619 9.29119C4.15584 10.3642 4.15584 12.1039 5.33619 13.177C6.51649 14.25 8.43019 14.25 9.61054 13.177L15.9331 7.42923" stroke="currentColor" stroke-linecap="round"/></g>`,
  stop: `<rect x="5" y="5" width="10" height="10" fill="currentColor"/>`,
  github: `<path d="M10.0001 1.62549C14.6042 1.62549 18.3334 5.35465 18.3334 9.95882C18.333 11.7049 17.785 13.4068 16.7666 14.8251C15.7482 16.2434 14.3107 17.3066 12.6563 17.8651C12.2397 17.9484 12.0834 17.688 12.0834 17.4692C12.0834 17.188 12.0938 16.2922 12.0938 15.1776C12.0938 14.3963 11.8334 13.8963 11.5313 13.6359C13.3855 13.4276 15.3334 12.7192 15.3334 9.52132C15.3334 8.60465 15.0105 7.86507 14.4792 7.28174C14.5626 7.0734 14.8542 6.21924 14.3959 5.0734C14.3959 5.0734 13.698 4.84424 12.1042 5.92757C11.4376 5.74007 10.7292 5.64632 10.0209 5.64632C9.31258 5.64632 8.60425 5.74007 7.93758 5.92757C6.34383 4.85465 5.64592 5.0734 5.64592 5.0734C5.18758 6.21924 5.47925 7.0734 5.56258 7.28174C5.03133 7.86507 4.70842 8.61507 4.70842 9.52132C4.70842 12.7088 6.64592 13.4276 8.50008 13.6359C8.2605 13.8442 8.04175 14.2088 7.96883 14.7505C7.48967 14.9692 6.29175 15.3234 5.54175 14.063C5.3855 13.813 4.91675 13.1984 4.2605 13.2088C3.56258 13.2192 3.97925 13.6047 4.27092 13.7609C4.62508 13.9588 5.03133 14.6984 5.12508 14.938C5.29175 15.4067 5.83342 16.3026 7.92717 15.9172C7.92717 16.6151 7.93758 17.2713 7.93758 17.4692C7.93758 17.688 7.78133 17.938 7.36467 17.8651C5.70491 17.3126 4.26126 16.2515 3.23851 14.8324C2.21576 13.4133 1.66583 11.7081 1.66675 9.95882C1.66675 5.35465 5.39592 1.62549 10.0001 1.62549Z" fill="currentColor"/>`,
  discord: `<path d="M16.0742 4.45014C14.9244 3.92097 13.7106 3.54556 12.4638 3.3335C12.2932 3.64011 12.1388 3.95557 12.0013 4.27856C10.6732 4.07738 9.32261 4.07738 7.99451 4.27856C7.85694 3.9556 7.70257 3.64014 7.53203 3.3335C6.28441 3.54735 5.06981 3.92365 3.91889 4.45291C1.63401 7.85128 1.01462 11.1652 1.32431 14.4322C2.6624 15.426 4.16009 16.1819 5.7523 16.6668C6.11082 16.1821 6.42806 15.6678 6.70066 15.1295C6.18289 14.9351 5.68315 14.6953 5.20723 14.4128C5.33249 14.3215 5.45499 14.2274 5.57336 14.136C6.95819 14.7907 8.46965 15.1302 9.99997 15.1302C11.5303 15.1302 13.0418 14.7907 14.4266 14.136C14.5463 14.2343 14.6688 14.3284 14.7927 14.4128C14.3159 14.6957 13.8152 14.9361 13.2965 15.1309C13.5688 15.669 13.8861 16.1828 14.2449 16.6668C15.8385 16.1838 17.3373 15.4283 18.6756 14.4335C19.039 10.645 18.0549 7.36145 16.0742 4.45014ZM7.09294 12.423C6.22992 12.423 5.51693 11.6357 5.51693 10.6671C5.51693 9.69852 6.20514 8.90427 7.09019 8.90427C7.97524 8.90427 8.68272 9.69852 8.66758 10.6671C8.65244 11.6357 7.97248 12.423 7.09294 12.423ZM12.907 12.423C12.0426 12.423 11.3324 11.6357 11.3324 10.6671C11.3324 9.69852 12.0206 8.90427 12.907 8.90427C13.7934 8.90427 14.4954 9.69852 14.4803 10.6671C14.4651 11.6357 13.7865 12.423 12.907 12.423Z" fill="currentColor"/>`,
} as const

const spriteID = "stodex-icon-sprite"
const symbol = (name: keyof typeof icons) => `stodex-icon-${name}`
let spriteInserted = false

function viewBox(name: keyof typeof icons) {
  return Object.hasOwn(original, name) ? "0 0 20 20" : "0 0 24 24"
}

function ensureSprite() {
  if (spriteInserted) return
  if (typeof document === "undefined") return
  if (document.getElementById(spriteID)) {
    spriteInserted = true
    return
  }
  const body = document.body as HTMLElement | null
  if (!body) return

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  svg.id = spriteID
  svg.setAttribute("aria-hidden", "true")
  svg.setAttribute("width", "0")
  svg.setAttribute("height", "0")
  svg.style.position = "absolute"
  svg.style.overflow = "hidden"
  svg.innerHTML = Object.entries(icons)
    .map(([name, glyph]) => {
      const key = name as keyof typeof icons
      const path = glyph in original ? original[glyph as keyof typeof original] : interfaceGlyphs[glyph as keyof typeof interfaceGlyphs]
      return `<symbol id="${symbol(key)}" viewBox="${viewBox(key)}" fill="none" stroke="${glyph in original ? "none" : "currentColor"}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${path}</symbol>`
    })
    .join("")
  body.insertBefore(svg, body.firstChild)
  spriteInserted = true
}

export interface IconProps extends ComponentProps<"svg"> {
  name: keyof typeof icons
  size?: "small" | "normal" | "medium" | "large"
}

export function Icon(props: IconProps) {
  const [local, others] = splitProps(props, ["name", "size", "class", "classList"])
  onMount(ensureSprite)

  return (
    <div data-component="icon" data-size={local.size || "normal"}>
      <svg
        data-slot="icon-svg"
        classList={{
          ...local.classList,
          [local.class ?? ""]: !!local.class,
        }}
        fill="none"
        viewBox={viewBox(local.name)}
        aria-hidden="true"
        {...others}
      >
        <use href={`#${symbol(local.name)}`} />
      </svg>
    </div>
  )
}
