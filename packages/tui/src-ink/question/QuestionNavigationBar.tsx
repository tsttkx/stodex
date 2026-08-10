import { Box, stringWidth, Text, useTerminalSize } from "@anthropic/ink"
import type { QuestionAnswer, QuestionInfo } from "@opencode-ai/sdk/v2"
import figures from "figures"
import React, { useMemo } from "react"
import { truncateToWidth } from "../ccb/truncate"

export function QuestionNavigationBar({
  questions,
  currentQuestionIndex,
  answers,
  hideSubmitTab = false,
}: {
  questions: QuestionInfo[]
  currentQuestionIndex: number
  answers: Record<string, QuestionAnswer>
  hideSubmitTab?: boolean
}) {
  const { columns } = useTerminalSize()
  const tabDisplayTexts = useMemo(() => {
    const submitText = hideSubmitTab ? "" : ` ${figures.tick} Submit `
    const availableForTabs = columns - stringWidth("← ") - stringWidth(" →") - stringWidth(submitText)
    if (availableForTabs <= 0) {
      return questions.map((question, index) =>
        index === currentQuestionIndex ? (question.header || `Q${index + 1}`).slice(0, 3) : "",
      )
    }
    const headers = questions.map((question, index) => question.header || `Q${index + 1}`)
    const widths = headers.map((header) => 4 + stringWidth(header))
    if (widths.reduce((sum, width) => sum + width, 0) <= availableForTabs) return headers
    const currentWidth = Math.min(4 + stringWidth(headers[currentQuestionIndex] ?? ""), availableForTabs / 2)
    const remainingWidth = availableForTabs - currentWidth
    const widthPerOther = Math.max(6, Math.floor(remainingWidth / Math.max(questions.length - 1, 1)))
    return headers.map((header, index) =>
      truncateToWidth(header, Math.max(1, (index === currentQuestionIndex ? currentWidth : widthPerOther) - 4)),
    )
  }, [answers, columns, currentQuestionIndex, hideSubmitTab, questions])
  const hideArrows = questions.length === 1 && hideSubmitTab
  return (
    <Box flexDirection="row" marginBottom={1}>
      {!hideArrows ? <Text color={currentQuestionIndex === 0 ? "inactive" : undefined}>← </Text> : null}
      {questions.map((question, index) => {
        const selected = index === currentQuestionIndex
        const checkbox = answers[question.question]?.length ? figures.checkboxOn : figures.checkboxOff
        const content = ` ${checkbox} ${tabDisplayTexts[index] || question.header || `Q${index + 1}`} `
        return (
          <Box key={question.question || `question-${index}`}>
            {selected ? (
              <Text backgroundColor="permission" color="inverseText">{content}</Text>
            ) : (
              <Text>{content}</Text>
            )}
          </Box>
        )
      })}
      {!hideSubmitTab ? (
        <Box>
          {currentQuestionIndex === questions.length ? (
            <Text backgroundColor="permission" color="inverseText"> {figures.tick} Submit </Text>
          ) : (
            <Text> {figures.tick} Submit </Text>
          )}
        </Box>
      ) : null}
      {!hideArrows ? (
        <Text color={currentQuestionIndex === questions.length ? "inactive" : undefined}> →</Text>
      ) : null}
    </Box>
  )
}
