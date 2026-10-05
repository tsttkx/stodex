export function commentTarget(payload: {
  issue?: { number: number; title: string; pull_request?: unknown }
  pull_request?: { number: number; title: string }
}) {
  const target = payload.issue ?? payload.pull_request
  if (!target) throw new Error("Comment event has no issue or pull request")
  return {
    number: target.number,
    title: target.title,
    pullRequest: Boolean(payload.pull_request || payload.issue?.pull_request),
  }
}
