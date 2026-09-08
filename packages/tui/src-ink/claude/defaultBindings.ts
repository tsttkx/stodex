import type { KeybindingBlock } from "@anthropic/ink"

// Claude Code's terminal-aware image-paste shortcut. Stodex uses the same
// shortcut boundary; the image handling itself remains in PromptInput.
const IMAGE_PASTE_KEY = process.platform === "win32" ? "alt+v" : "ctrl+v"

// Modifier-only chords are unreliable on old Windows terminals. Keep the
// source behavior while using the runtime versions available to Stodex.
const supportsTerminalVtMode = process.platform !== "win32" || (() => {
  const bunVersion = process.versions.bun
  if (bunVersion) return compareVersion(bunVersion, "1.2.23") >= 0
  const nodeVersion = process.versions.node
  return compareVersion(nodeVersion, "22.17.0") >= 0
})()

const MODE_CYCLE_KEY = supportsTerminalVtMode ? "shift+tab" : "meta+m"

export const DEFAULT_BINDINGS: KeybindingBlock[] = [
  {
    context: "Global",
    bindings: {
      "ctrl+c": "app:interrupt",
      "ctrl+d": "app:exit",
      "ctrl+l": "app:redraw",
      "ctrl+t": "app:toggleTodos",
      "ctrl+o": "app:toggleTranscript",
      "ctrl+shift+o": "app:toggleTeammatePreview",
      "ctrl+r": "history:search",
      "ctrl+shift+f": "app:globalSearch",
      "cmd+shift+f": "app:globalSearch",
      "ctrl+shift+p": "app:quickOpen",
      "cmd+shift+p": "app:quickOpen",
      "meta+j": "app:toggleTerminal",
    },
  },
  {
    context: "Chat",
    bindings: {
      escape: "chat:cancel",
      "ctrl+x ctrl+k": "chat:killAgents",
      [MODE_CYCLE_KEY]: "chat:cycleMode",
      "meta+p": "chat:modelPicker",
      "meta+o": "chat:fastMode",
      "meta+t": "chat:thinkingToggle",
      enter: "chat:submit",
      up: "history:previous",
      down: "history:next",
      "ctrl+_": "chat:undo",
      "ctrl+shift+-": "chat:undo",
      "ctrl+x ctrl+e": "chat:externalEditor",
      "ctrl+g": "chat:externalEditor",
      "ctrl+s": "chat:stash",
      [IMAGE_PASTE_KEY]: "chat:imagePaste",
      "shift+up": "chat:messageActions",
    },
  },
  {
    context: "Autocomplete",
    bindings: {
      tab: "autocomplete:accept",
      escape: "autocomplete:dismiss",
      up: "autocomplete:previous",
      down: "autocomplete:next",
    },
  },
  {
    context: "Settings",
    bindings: {
      escape: "confirm:no",
      up: "select:previous",
      down: "select:next",
      k: "select:previous",
      j: "select:next",
      "ctrl+p": "select:previous",
      "ctrl+n": "select:next",
      space: "select:accept",
      enter: "settings:close",
      "/": "settings:search",
      r: "settings:retry",
    },
  },
  {
    context: "Confirmation",
    bindings: {
      y: "confirm:yes",
      n: "confirm:no",
      enter: "confirm:yes",
      escape: "confirm:no",
      up: "confirm:previous",
      down: "confirm:next",
      tab: "confirm:nextField",
      space: "confirm:toggle",
      "shift+tab": "confirm:cycleMode",
      "ctrl+e": "confirm:toggleExplanation",
      "ctrl+d": "permission:toggleDebug",
    },
  },
  {
    context: "Tabs",
    bindings: {
      tab: "tabs:next",
      "shift+tab": "tabs:previous",
      right: "tabs:next",
      left: "tabs:previous",
    },
  },
  {
    context: "Transcript",
    bindings: {
      "/": "transcript:search",
      n: "transcript:nextMatch",
      "shift+n": "transcript:prevMatch",
      "ctrl+e": "transcript:toggleShowAll",
      "ctrl+c": "transcript:exit",
      escape: "transcript:exit",
      q: "transcript:exit",
    },
  },
  {
    context: "HistorySearch",
    bindings: {
      "ctrl+r": "historySearch:next",
      escape: "historySearch:accept",
      tab: "historySearch:accept",
      "ctrl+c": "historySearch:cancel",
      enter: "historySearch:execute",
    },
  },
  {
    context: "Task",
    bindings: {
      "ctrl+b": "task:background",
    },
  },
  {
    context: "ThemePicker",
    bindings: {
      "ctrl+t": "theme:toggleSyntaxHighlighting",
    },
  },
  {
    context: "Scroll",
    bindings: {
      pageup: "scroll:pageUp",
      pagedown: "scroll:pageDown",
      wheelup: "scroll:lineUp",
      wheeldown: "scroll:lineDown",
      "ctrl+home": "scroll:top",
      "ctrl+end": "scroll:bottom",
      "ctrl+shift+c": "selection:copy",
      "cmd+c": "selection:copy",
    },
  },
  {
    context: "Help",
    bindings: {
      escape: "help:dismiss",
    },
  },
  {
    context: "Attachments",
    bindings: {
      right: "attachments:next",
      left: "attachments:previous",
      backspace: "attachments:remove",
      delete: "attachments:remove",
      down: "attachments:exit",
      escape: "attachments:exit",
    },
  },
  {
    context: "Footer",
    bindings: {
      up: "footer:up",
      "ctrl+p": "footer:up",
      down: "footer:down",
      "ctrl+n": "footer:down",
      right: "footer:next",
      left: "footer:previous",
      enter: "footer:openSelected",
      escape: "footer:clearSelection",
    },
  },
  {
    context: "MessageSelector",
    bindings: {
      up: "messageSelector:up",
      down: "messageSelector:down",
      k: "messageSelector:up",
      j: "messageSelector:down",
      "ctrl+p": "messageSelector:up",
      "ctrl+n": "messageSelector:down",
      "ctrl+up": "messageSelector:top",
      "shift+up": "messageSelector:top",
      "meta+up": "messageSelector:top",
      "shift+k": "messageSelector:top",
      "ctrl+down": "messageSelector:bottom",
      "shift+down": "messageSelector:bottom",
      "meta+down": "messageSelector:bottom",
      "shift+j": "messageSelector:bottom",
      enter: "messageSelector:select",
    },
  },
  {
    context: "MessageActions",
    bindings: {
      up: "messageActions:prev",
      down: "messageActions:next",
      k: "messageActions:prev",
      j: "messageActions:next",
      "meta+up": "messageActions:top",
      "meta+down": "messageActions:bottom",
      "super+up": "messageActions:top",
      "super+down": "messageActions:bottom",
      "shift+up": "messageActions:prevUser",
      "shift+down": "messageActions:nextUser",
      escape: "messageActions:escape",
      "ctrl+c": "messageActions:ctrlc",
      enter: "messageActions:enter",
      c: "messageActions:c",
      p: "messageActions:p",
    },
  },
  {
    context: "DiffDialog",
    bindings: {
      escape: "diff:dismiss",
      left: "diff:previousSource",
      right: "diff:nextSource",
      up: "diff:previousFile",
      down: "diff:nextFile",
      enter: "diff:viewDetails",
    },
  },
  {
    context: "ModelPicker",
    bindings: {
      left: "modelPicker:decreaseEffort",
      right: "modelPicker:increaseEffort",
    },
  },
  // Effort panel (slash /effort without args)
  {
    context: "EffortPanel",
    bindings: {
      left: "effortPanel:decrease",
      right: "effortPanel:increase",
      h: "effortPanel:decrease",
      l: "effortPanel:increase",
      home: "effortPanel:home",
      end: "effortPanel:end",
      enter: "effortPanel:confirm",
      escape: "effortPanel:cancel",
      q: "effortPanel:cancel",
      "ctrl+c": "effortPanel:cancel",
    },
  },
  {
    context: "Select",
    bindings: {
      up: "select:previous",
      down: "select:next",
      j: "select:next",
      k: "select:previous",
      "ctrl+n": "select:next",
      "ctrl+p": "select:previous",
      enter: "select:accept",
      escape: "select:cancel",
    },
  },
  {
    context: "Plugin",
    bindings: {
      space: "plugin:toggle",
      i: "plugin:install",
    },
  },
]

function compareVersion(left: string, right: string) {
  const a = left.split(".").map(Number)
  const b = right.split(".").map(Number)
  for (let index = 0; index < 3; index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}
