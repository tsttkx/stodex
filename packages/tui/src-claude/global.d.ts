/** Compile-time declarations retained by the copied Claude Code UI. */
declare namespace MACRO {
  const VERSION: string
  const BUILD_TIME: string
  const FEEDBACK_CHANNEL: string
  const ISSUES_EXPLAINER: string
  const NATIVE_PACKAGE_URL: string
  const PACKAGE_URL: string
  const VERSION_CHANGELOG: string
}

declare type T = unknown

declare module '*.md' {
  const content: string
  export default content
}

declare module '*.txt' {
  const content: string
  export default content
}

declare module '*.html' {
  const content: string
  export default content
}

declare module '*.css' {
  const content: string
  export default content
}

declare module 'asciichart' {
  export function plot(
    series: number[] | number[][],
    config?: {
      height?: number
      colors?: string[]
      format?: (value: number, index: number) => string
    },
  ): string
}
