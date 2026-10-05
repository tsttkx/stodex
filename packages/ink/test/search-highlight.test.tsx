import { expect, test } from "bun:test"
import React from "react"
import { PassThrough } from "node:stream"
import { Box, renderSync, Text, useSearchHighlight } from "../src/index"
import type { DOMElement } from "../src/core/dom"

test("search highlights use each render's stdout and remain isolated", () => {
  const create = () => {
    let element: DOMElement | null = null
    let search: ReturnType<typeof useSearchHighlight> | undefined
    function Probe() {
      search = useSearchHighlight()
      return (
        <Box
          ref={(node) => {
            element = node
          }}
        >
          <Text>needle in the text</Text>
        </Box>
      )
    }
    const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    })
    const instance = renderSync(<Probe />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    })
    return {
      instance,
      scan() {
        if (!element || !search) throw new Error("Probe not ready")
        return search.scanElement(element)
      },
      query(value: string) {
        search?.setQuery(value)
      },
    }
  }
  const first = create()
  const second = create()
  try {
    first.query("needle")
    expect(first.scan()).toHaveLength(1)
    expect(second.scan()).toHaveLength(0)
    second.query("text")
    expect(second.scan()).toHaveLength(1)
    first.query("")
    expect(first.scan()).toHaveLength(0)
    expect(second.scan()).toHaveLength(1)
  } finally {
    first.instance.unmount()
    first.instance.cleanup()
    second.instance.unmount()
    second.instance.cleanup()
  }
})
