import figures from "figures"
import React, { useMemo } from "react"
import { Box, stringWidth, Text, useTerminalSize } from "@anthropic/ink"
import type { QuestionInfo } from "@opencode-ai/sdk/v2"
import { truncateToWidth } from "../claude/truncate"
import { useModalOrTerminalSize } from "../../src-claude/context/modalContext"

export function QuestionNavigationBar({
  questions,
  currentQuestionIndex,
  answers,
  hideSubmitTab = false,
}: {
  questions: QuestionInfo[]
  currentQuestionIndex: number
  answers: Record<string, string>
  hideSubmitTab?: boolean
}) {
  const { columns } = useModalOrTerminalSize(useTerminalSize())
  const tabDisplayTexts = useMemo(() => {
    const leftArrow = "← "
    const rightArrow = " →"
    const submitText = hideSubmitTab ? "" : ` ${figures.tick} Submit `
    const fixedWidth = stringWidth(leftArrow) + stringWidth(rightArrow) + stringWidth(submitText)
    const availableForTabs = columns - fixedWidth
    const headers = questions.map((question, index) => question.header || `Q${index + 1}`)
    if (availableForTabs <= 0) {
      return headers.map((header, index) => (index === currentQuestionIndex ? header.slice(0, 3) : ""))
    }
    const idealWidths = headers.map((header) => 2 + 2 + stringWidth(header))
    if (idealWidths.reduce((sum, width) => sum + width, 0) <= availableForTabs) return headers
    const currentWidth = Math.min(4 + stringWidth(headers[currentQuestionIndex] ?? ""), availableForTabs / 2)
    const remainingWidth = availableForTabs - currentWidth
    const widthPerOther = Math.max(6, Math.floor(remainingWidth / Math.max(headers.length - 1, 1)))
    return headers.map((header, index) =>
      truncateToWidth(header, Math.max(1, (index === currentQuestionIndex ? currentWidth : widthPerOther) - 4)),
    )
  }, [columns, currentQuestionIndex, hideSubmitTab, questions])
  const hideArrows = questions.length === 1 && hideSubmitTab
  return (
    <Box flexDirection="row" marginBottom={1}>
      {!hideArrows && <Text color={currentQuestionIndex === 0 ? "inactive" : undefined}>← </Text>}
      {questions.map((question, index) => {
        const selected = index === currentQuestionIndex
        const answered = !!answers[question.question]
        const content = ` ${answered ? figures.checkboxOn : figures.checkboxOff} ${tabDisplayTexts[index] || question.header || `Q${index + 1}`} `
        return <Box key={question.question || `question-${index}`}><Text backgroundColor={selected ? "permission" : undefined} color={selected ? "inverseText" : undefined}>{content}</Text></Box>
      })}
      {!hideSubmitTab && <Text backgroundColor={currentQuestionIndex === questions.length ? "permission" : undefined} color={currentQuestionIndex === questions.length ? "inverseText" : undefined}> {figures.tick} Submit </Text>}
      {!hideArrows && <Text color={currentQuestionIndex === questions.length ? "inactive" : undefined}> →</Text>}
    </Box>
  )
}
