export type StodexCommand = {
  name: string
  description?: string
  argumentHint?: string
  run?: () => void
}
