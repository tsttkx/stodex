const mac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform)

export const workflowChords = {
  undo: ["Mod+Z"],
  redo: ["Mod+Shift+Z", "Mod+Y"],
  save: ["Mod+S"],
  run: ["Alt+R"],
  history: ["Mod+Shift+H"],
  pointer: ["V"],
  hand: ["H"],
  pan: ["Space"],
  organize: [mac ? "Mod+Shift+O" : "Mod+O"],
  fit: ["Mod+1"],
  zoomIn: ["Mod+=", "Mod+Plus"],
  zoomOut: ["Mod+-"],
  actual: ["Shift+1"],
  half: ["Shift+5"],
  focus: ["F"],
  copy: ["Mod+C"],
  paste: ["Mod+V"],
  duplicate: ["Mod+D"],
  remove: ["Delete", "Backspace"],
  escape: ["Escape"],
} as const

export type WorkflowShortcut = keyof typeof workflowChords
export const workflowShortcutText = (key: WorkflowShortcut) => workflowChords[key].map((chord) =>
  chord.replace("Mod", mac ? "⌘" : "Ctrl").replace("Alt", mac ? "⌥" : "Alt").replace("Plus", "+"),
).join(" / ")
export const workflowShortcutAria = (key: WorkflowShortcut) => workflowChords[key].map((chord) =>
  chord.replace("Mod", mac ? "Meta" : "Control"),
).join(" ")

const keys = new Map<string, WorkflowShortcut>(
  (Object.keys(workflowChords) as WorkflowShortcut[]).flatMap((action) =>
    workflowChords[action].map((chord) => [chord.toLowerCase(), action] as const),
  ),
)

export function workflowShortcut(event: KeyboardEvent) {
  if (event.getModifierState("AltGraph")) return
  const main = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  if (!main && (event.metaKey || event.ctrlKey)) return
  const physical = event.code.match(/^(Key|Digit)([A-Z0-9])$/)?.[2]
  const key = event.key === " " ? "Space" : event.key === "+" ? "Plus"
    : (event.shiftKey || event.altKey) && physical ? physical : event.key
  const shift = event.shiftKey && key !== "Plus"
  return keys.get(`${main ? "mod+" : ""}${event.altKey ? "alt+" : ""}${shift ? "shift+" : ""}${key.toLowerCase()}`)
}
