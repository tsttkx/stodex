export type CommandResultDisplay = 'skip' | 'system' | 'user'

/** Completion shared by command adapters and presentation components. */
export type LocalJSXCommandOnDone = (
  result?: string,
  options?: {
    display?: CommandResultDisplay
    shouldQuery?: boolean
    metaMessages?: string[]
    nextInput?: string
    submitNextInput?: boolean
    /** Override the breadcrumb args without changing model-visible messages. */
    displayArgs?: string
  },
) => void
