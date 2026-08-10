import { Box, Divider, Text } from "@anthropic/ink"
import type { QuestionAnswer, QuestionInfo } from "@opencode-ai/sdk/v2"
import figures from "figures"
import React from "react"
import { Select } from "../ccb/CustomSelect/index.js"
import { QuestionNavigationBar } from "./QuestionNavigationBar"

export function SubmitQuestionsView({
  questions,
  answers,
  onSubmit,
  onCancel,
}: {
  questions: QuestionInfo[]
  answers: Record<string, QuestionAnswer>
  onSubmit: () => void
  onCancel: () => void
}) {
  const allAnswered = questions.every((question) => answers[question.question]?.length)
  return (
    <Box flexDirection="column" marginTop={1}>
      <Divider color="inactive" />
      <Box flexDirection="column" borderTop borderColor="inactive" paddingTop={0}>
        <QuestionNavigationBar questions={questions} currentQuestionIndex={questions.length} answers={answers} />
        <Text bold>Review your answers</Text>
        <Box flexDirection="column" marginTop={1}>
          {!allAnswered ? (
            <Box marginBottom={1}>
              <Text color="warning">{figures.warning} You have not answered all questions</Text>
            </Box>
          ) : null}
          {Object.keys(answers).length > 0 ? (
            <Box flexDirection="column" marginBottom={1}>
              {questions
                .filter((question) => answers[question.question]?.length)
                .map((question) => (
                  <Box key={question.question} flexDirection="column" marginLeft={1}>
                    <Text>{figures.bullet} {question.question}</Text>
                    <Box marginLeft={2}>
                      <Text color="success">
                        {figures.arrowRight} {answers[question.question]?.join(", ")}
                      </Text>
                    </Box>
                  </Box>
                ))}
            </Box>
          ) : null}
          <Text color="inactive">Ready to submit your answers?</Text>
          <Box marginTop={1}>
            <Select
              options={[
                { type: "text" as const, label: "Submit answers", value: "submit" },
                { type: "text" as const, label: "Cancel", value: "cancel" },
              ]}
              onChange={(value) => (value === "submit" ? onSubmit() : onCancel())}
              onCancel={onCancel}
            />
          </Box>
        </Box>
      </Box>
    </Box>
  )
}
