import path from "path"

const projects = new Set<string>()
const listeners = new Set<(project: string) => void>()

export function signalCoordinatorProject(project: string) {
  const resolved = path.resolve(project)
  projects.add(resolved)
  listeners.forEach((listener) => listener(resolved))
}

export function knownCoordinatorProjects() {
  return [...projects]
}

export function subscribeCoordinatorProjects(listener: (project: string) => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
