import { Link } from "@anthropic/ink"
import React from "react"
import { pathToFileURL } from "node:url"

export function FilePathLink({ filePath, children }: { filePath: string; children?: React.ReactNode }) {
  return <Link url={pathToFileURL(filePath).href}>{children ?? filePath}</Link>
}
