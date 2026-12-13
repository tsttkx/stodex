import { webVideoSkillResource } from "./web-skill-catalog"

const videoNames = {
  "c2v-3d-reviewer": "web.agents.video.review3d",
  "c2v-reviewer": "web.agents.video.review2d",
  "creation-verifier": "web.agents.video.continuity",
  "recap-final-reviewer": "web.agents.video.recapFinal",
  "recap-observer": "web.agents.video.recapObserve",
  "recap-text-reviewer": "web.agents.video.recapText",
  "v2c-verifier": "web.agents.video.replica",
} as const

// This is display metadata only. Selection and configuration must retain the
// complete agent name, including the plugin namespace.
export function webAgentDisplay(name: string) {
  const separator = name.lastIndexOf(":")
  if (separator <= 0 || separator === name.length - 1) return { name }
  const namespace = name.slice(0, separator)
  const leaf = name.slice(separator + 1)
  const key = webVideoSkillResource(name) && Object.hasOwn(videoNames, leaf)
    ? videoNames[leaf as keyof typeof videoNames]
    : undefined
  return { name: leaf, namespace, key }
}
