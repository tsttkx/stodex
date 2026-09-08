import { join } from 'path'

export function getPlansDirectory() {
  return join(process.cwd(), '.stodex', 'plans')
}

export function getTaskOutputDir() {
  return join(process.cwd(), '.stodex', 'tasks')
}
