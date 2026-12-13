const videoEntry = "video-agent"
const videoNamespace = /^(stodex-video-agent-kit-[a-f0-9]{16}):([^:]+)$/
const videoInternal = new Set([
  "setup-guide", "video-edit-agent", "video-edit-assembly", "video-understanding", "video-speech-workflows",
  "video-recap-workflows", "video-creation", "code2video", "video-swap", "video2code", "video2fullstack",
  "video2game", "web-replicate", "video-edit",
])

export function webVideoSkillResource(name: string) {
  const match = videoNamespace.exec(name)
  return match ? { namespace: match[1]!, resource: match[2]! } : undefined
}

// This is a presentation boundary. Keep the original objects and execution names:
// the public video-agent skill still loads its internal skills by their full IDs.
export function publicWebSkills<T extends { name: string }>(
  items: readonly T[],
  catalog?: readonly { name: string }[],
): T[] {
  const entries = new Set(
    catalog?.flatMap((item) => {
      const match = webVideoSkillResource(item.name)
      return match?.resource === videoEntry ? [match.namespace] : []
    }),
  )
  return items.filter((item) => {
    const match = webVideoSkillResource(item.name)
    if (!match || !videoInternal.has(match.resource)) return true
    // Command catalogs omit disabled entries. Do not expose their internal skills
    // again. Settings pass the full catalog to keep incomplete installs visible.
    return !!catalog && !entries.has(match.namespace)
  })
}

export function webSkillDisplayName(name: string, locale: string) {
  return webVideoSkillResource(name)?.resource === videoEntry
    ? locale.startsWith("zh") ? "视频制作" : "Video production"
    : name
}
