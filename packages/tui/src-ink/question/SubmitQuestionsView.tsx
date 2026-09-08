import figures from "figures"
import React from "react"
import { Box, Divider, Text, useIsInsideModal, useTerminalSize } from "@anthropic/ink"
import { useModalOrTerminalSize } from "../../src-claude/context/modalContext"
import type { QuestionInfo } from "@opencode-ai/sdk/v2"
import { Select } from "../claude/CustomSelect/index.js"
import { PermissionRequestTitle } from "../claude/PermissionRequestTitle"
import { QuestionNavigationBar } from "./QuestionNavigationBar"

export function SubmitQuestionsView({
  questions,
  currentQuestionIndex,
  answers,
  allQuestionsAnswered,
  minContentHeight,
  onFinalResponse,
}: {
  questions: QuestionInfo[]
  currentQuestionIndex: number
  answers: Record<string, string>
  allQuestionsAnswered: boolean
  permissionResult?: unknown
  minContentHeight?: number
  onFinalResponse: (value: "submit" | "cancel") => void
}) {
  const insideModal = useIsInsideModal()
  const { columns } = useModalOrTerminalSize(useTerminalSize())
  return <Box flexDirection="column" marginTop={insideModal ? 0 : 1}>
    {!insideModal && <Divider color="inactive" width={columns} />}
    <Box flexDirection="column" paddingTop={0}>
      <QuestionNavigationBar questions={questions} currentQuestionIndex={currentQuestionIndex} answers={answers} />
      <PermissionRequestTitle title="Review your answers" color="text" />
      <Box flexDirection="column" marginTop={1} minHeight={minContentHeight}>
        {!allQuestionsAnswered && <Box marginBottom={1}><Text color="warning">{figures.warning} You have not answered all questions</Text></Box>}
        {Object.keys(answers).length > 0 && <Box flexDirection="column" marginBottom={1}>{questions.filter((question) => answers[question.question]).map((question) => <Box key={question.question} flexDirection="column" marginLeft={1}><Text>{figures.bullet} {question.question}</Text><Box marginLeft={2}><Text color="success">{figures.arrowRight} {answers[question.question]}</Text></Box></Box>)}</Box>}
        <Text color="inactive">Ready to submit your answers?</Text>
        <Box marginTop={1}><Select options={[{ type: "text" as const, label: "Submit answers", value: "submit" }, { type: "text" as const, label: "Cancel", value: "cancel" }]} onChange={(value) => onFinalResponse(value as "submit" | "cancel")} onCancel={() => onFinalResponse("cancel")} /></Box>
      </Box>
    </Box>
  </Box>
}
