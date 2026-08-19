export type StodexCommand = {
  name: string
  description?: string
  argumentHint?: string
  run?: (args?: string) => void
}
