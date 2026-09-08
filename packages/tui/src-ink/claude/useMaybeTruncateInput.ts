import { useEffect, useState } from "react"
import type { PastedText } from "../claude-prompt"
import { maybeTruncateInput } from "./inputPaste"

export function useMaybeTruncateInput({
  input,
  pastedContents,
  onInputChange,
  setCursorOffset,
  setPastedContents,
}: {
  input: string
  pastedContents: Record<number, PastedText>
  onInputChange: (input: string) => void
  setCursorOffset: (offset: number) => void
  setPastedContents: (contents: Record<number, PastedText>) => void
}) {
  const [hasAppliedTruncation, setHasAppliedTruncation] = useState(false)
  useEffect(() => {
    if (hasAppliedTruncation || input.length <= 10_000) return
    const result = maybeTruncateInput(input, pastedContents)
    onInputChange(result.newInput)
    setCursorOffset(result.newInput.length)
    setPastedContents(result.newPastedContents)
    setHasAppliedTruncation(true)
  }, [hasAppliedTruncation, input, onInputChange, pastedContents, setCursorOffset, setPastedContents])
  useEffect(() => {
    if (input === "") setHasAppliedTruncation(false)
  }, [input])
}
