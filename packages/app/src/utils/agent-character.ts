import coordinator from "@/assets/agent-characters/coordinator.webp"
import intake from "@/assets/agent-characters/intake.webp"
import architect from "@/assets/agent-characters/architect.webp"
import scheduler from "@/assets/agent-characters/scheduler.webp"
import worker from "@/assets/agent-characters/worker.webp"
import reviewer from "@/assets/agent-characters/reviewer.webp"
import title from "@/assets/agent-characters/title.webp"
import summary from "@/assets/agent-characters/summary.webp"
import buddy from "@/assets/agent-characters/buddy.webp"
import scout from "@/assets/agent-characters/scout.webp"
import planner from "@/assets/agent-characters/planner.webp"
import keeper from "@/assets/agent-characters/keeper.webp"

export const agentCharacters = {
  buddy: { image: buddy, accent: "#5682d0", pale: "#edf3ff" },
  scout: { image: scout, accent: "#52876c", pale: "#edf5ee" },
  planner: { image: planner, accent: "#bb795c", pale: "#fff3ec" },
  keeper: { image: keeper, accent: "#8a76b4", pale: "#f5f0fb" },
  coordinator: { image: coordinator, accent: "#b18b45", pale: "#faf3e3" },
  intake: { image: intake, accent: "#bd8585", pale: "#fbefee" },
  architect: { image: architect, accent: "#6e8cae", pale: "#edf3fa" },
  scheduler: { image: scheduler, accent: "#549b98", pale: "#eaf6f3" },
  worker: { image: worker, accent: "#b4815f", pale: "#fbf1e8" },
  reviewer: { image: reviewer, accent: "#70906a", pale: "#f0f5e9" },
  title: { image: title, accent: "#b49b4a", pale: "#faf6df" },
  summary: { image: summary, accent: "#a77893", pale: "#f8eef6" },
} as const

export type AgentCharacter = keyof typeof agentCharacters
export const agentCharacterColors = [
  ...new Set([
    "#edf3ff",
    "#edf5ee",
    "#fff3ec",
    "#f5f0fb",
    ...Object.values(agentCharacters).map((character) => character.pale),
    "#edf7fb",
    "#f6f5f0",
    "#eef4f5",
  ]),
]

const builtins: Record<string, AgentCharacter> = {
  coordinator: "coordinator",
  general: "buddy",
  explore: "scout",
  plan: "planner",
  compaction: "keeper",
  title: "title",
  summary: "summary",
  architect: "architect",
  scheduler: "scheduler",
  reviewer: "reviewer",
  intake: "intake",
  worker: "worker",
}

export function agentCharacter(name: string, preferred?: string) {
  if (preferred === "statusline") return "buddy"
  if (preferred && Object.hasOwn(agentCharacters, preferred)) return preferred as AgentCharacter
  if (Object.hasOwn(builtins, name)) return builtins[name]
  // A name keeps the same illustration across reloads, even without a saved preference.
  const hash = Array.from(name).reduce(
    (value, char) => Math.imul(value ^ char.charCodeAt(0), 16777619) >>> 0,
    2166136261,
  )
  // Keep existing default portraits stable after retiring the final status-line portrait.
  const choices = [...Object.keys(agentCharacters), "buddy"] as AgentCharacter[]
  return choices[hash % choices.length]
}
