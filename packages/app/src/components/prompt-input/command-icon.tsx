const paths: Record<string, string> = {
  mcp: "m7.5 10 5-5a3 3 0 0 1 4.2 4.2l-7.1 7.1a4 4 0 0 1-5.7-5.7l7.1-7.1m-2.8 9.9 6.3-6.3",
  review: "m3 5 1.5 1.5L7 4m2 1h8M3 10h4m2 0h8M3 15h4m2 0h8",
  usage: "M4 15.5a7.5 7.5 0 1 1 12 0M10 10l4-3M7 15h6",
  chat: "M5 3.5h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H9l-4 3v-3H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z",
  new: "M10 6v8m-4-4h8m3.5 0a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z",
  share: "M10 12V2.5M6.5 6 10 2.5 13.5 6M5 9H3.5V17h13V9H15",
  fork: "M4 16 16 4M9 4h7v7M4 7v9h9",
  compact: "M10 3a7 7 0 1 1-7 7m0-4V3h3M3.5 3.5 7 7",
  archive: "M3 7h14V3.5H3V7Zm1 0v10h12V7M8 10h4",
  fast: "m11.5 2-8 10H9L8.5 18l8-10H11l.5-6Z",
  brain:
    "M9.5 4a3 3 0 0 0-5.4 1.8A3.5 3.5 0 0 0 3 12a3.4 3.4 0 0 0 6.5 2M10.5 4a3 3 0 0 1 5.4 1.8A3.5 3.5 0 0 1 17 12a3.4 3.4 0 0 1-6.5 2M10 3v14M5 9l2 1m8-1-2 1",
  plugin: "m10 2.5 6.5 3.7v7.6L10 17.5l-6.5-3.7V6.2L10 2.5Zm-6.5 3.7L10 10l6.5-3.8M10 10v7.5m-3.3-13 6.6 3.8",
  trash: "M3 5h14M7 5V2.5h6V5M5 5l1 12h8l1-12M8.5 8v6m3-6v6",
  goal: "M17 10a7 7 0 1 1-7-7m3 0h4v4m0-4-7 7m3 0a3 3 0 1 1-3-3",
  pin: "m11 2 7 7-4 1-2 4-2 1-5-5 1-2 4-2 1-4ZM8 12l-5 5",
  plan: "M7 13.5a5.5 5.5 0 1 1 6 0V16H7v-2.5ZM8 18h4",
  edit: "m13.5 3 3.5 3.5L7 16.5l-4 .5.5-4L13.5 3ZM11 5.5 14.5 9",
  files: "M5 2.5h7L16 7v10.5H5v-15ZM12 2.5V7h4M8 10h5m-5 3h5",
  keyboard: "M3 5h14v10H3V5Zm3 3h.01M9 8h.01M12 8h.01M15 8h.01M6 11h.01M9 11h.01M12 11h3M7 13h6",
  clock: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM10 5.5V10l3 2",
  chart: "M4 16V9m6 7V4m6 12v-5M2.5 18h15",
  settings: "M3 5h6m4 0h4M3 10h2m4 0h8M3 15h8m4 0h2M9 3v4M5 8v4m6 1v4",
  copy: "M7 3h9v11H7V3Zm-3 3H2.5v11.5H12V16",
  terminal: "m4 5 4 5-4 5m6 0h6",
  stop: "M4 4h12v12H4V4Z",
  undo: "M3 8h8a5 5 0 0 1 0 10M7 4 3 8l4 4",
  help: "M8 7a2.3 2.3 0 1 1 3.5 2c-1 .6-1.5 1-1.5 2M10 14h.01M17.5 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z",
  search: "M12.5 12.5 17 17M14 8a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z",
}

const kinds: Record<string, string> = {
  mcp: "mcp",
  resume: "search",
  sessions: "search",
  continue: "search",
  review: "review",
  stats: "usage",
  status: "usage",
  cost: "usage",
  context: "usage",
  ctx_viz: "usage",
  new: "new",
  share: "share",
  unshare: "share",
  fork: "fork",
  branch: "fork",
  compact: "compact",
  archive: "archive",
  fast: "fast",
  effort: "brain",
  memory: "brain",
  plan: "plan",
  goal: "goal",
  model: "plugin",
  models: "plugin",
  agents: "plugin",
  agent: "plugin",
  skills: "plugin",
  skill: "plugin",
  "reload-plugins": "plugin",
  workflow: "fork",
  subtask: "review",
  tasks: "review",
  rename: "edit",
  delete: "trash",
  pin: "pin",
  feedback: "chat",
  btw: "chat",
  files: "files",
  open: "files",
  "add-dir": "files",
  workspace: "files",
  keybindings: "keyboard",
  loop: "clock",
  insights: "chart",
  settings: "settings",
  permissions: "settings",
  hooks: "settings",
  doctor: "settings",
  copy: "copy",
  export: "share",
  terminal: "terminal",
  stop: "stop",
  undo: "undo",
  redo: "undo",
  rewind: "undo",
  help: "help",
}

export function CommandIcon(props: { name: string; source?: string }) {
  const kind = () =>
    props.source === "skill" ? "plugin" : props.source === "mcp" ? "mcp" : (kinds[props.name] ?? "plugin")
  return (
    <svg
      class="prompt-command-icon"
      data-command-icon={kind()}
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      stroke-width="1.2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={paths[kind()]} />
    </svg>
  )
}
