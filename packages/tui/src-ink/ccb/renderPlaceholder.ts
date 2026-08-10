import chalk from 'chalk'

type PlaceholderRendererProps = {
  placeholder?: string
  value: string
  showCursor?: boolean
  focus?: boolean
  terminalFocus: boolean
  invert?: (text: string) => string
}

export function renderPlaceholder({
  placeholder,
  value,
  showCursor,
  focus,
  terminalFocus = true,
  invert = chalk.inverse,
}: PlaceholderRendererProps): {
  renderedPlaceholder: string | undefined
  showPlaceholder: boolean
} {
  let renderedPlaceholder: string | undefined

  if (placeholder) {
    renderedPlaceholder = chalk.dim(placeholder)

    // Show inverse cursor only when both input and terminal are focused
    if (showCursor && focus && terminalFocus) {
      renderedPlaceholder =
        placeholder.length > 0
          ? invert(placeholder[0]!) + chalk.dim(placeholder.slice(1))
          : invert(' ')
    }
  }

  const showPlaceholder = value.length === 0 && Boolean(placeholder)

  return {
    renderedPlaceholder,
    showPlaceholder,
  }
}
