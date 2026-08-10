import { Box, Divider, Text } from "@anthropic/ink"
import type { QuestionAnswer, QuestionInfo } from "@opencode-ai/sdk/v2"
import figures from "figures"
import React, { useCallback, useMemo, useState } from "react"
import {
  type OptionWithDescription,
  Select,
  SelectMulti,
} from "../ccb/CustomSelect/index.js"
import { QuestionNavigationBar } from "./QuestionNavigationBar"
import type { QuestionState } from "./use-multiple-choice-state"

export function QuestionView({
  question,
  questions,
  currentQuestionIndex,
  answers,
  questionState,
  hideSubmitTab,
  onUpdateQuestionState,
  onAnswer,
  onTextInputFocus,
  onCancel,
  onSubmit,
}: {
  question: QuestionInfo
  questions: QuestionInfo[]
  currentQuestionIndex: number
  answers: Record<string, QuestionAnswer>
  questionState?: QuestionState
  hideSubmitTab: boolean
  onUpdateQuestionState: (updates: Partial<QuestionState>) => void
  onAnswer: (answer: QuestionAnswer, shouldAdvance?: boolean) => void
  onTextInputFocus: (value: boolean) => void
  onCancel: () => void
  onSubmit: () => void
}) {
  const [isOtherFocused, setIsOtherFocused] = useState(false)
  const [initialTextInputValue] = useState(questionState?.textInputValue ?? "")
  const handleFocus = useCallback(
    (value: string) => {
      const focused = value === "__other__"
      setIsOtherFocused(focused)
      onTextInputFocus(focused)
    },
    [onTextInputFocus],
  )
  const options = useMemo<OptionWithDescription<string>[]>(
    () => [
      ...question.options.map((option) => ({
        type: "text" as const,
        value: option.label,
        label: option.label,
        description: option.description,
      })),
      {
        type: "input" as const,
        value: "__other__",
        label: "Other",
        placeholder: question.multiple ? "Type something" : "Type something.",
        initialValue: initialTextInputValue,
        onChange: (value) => onUpdateQuestionState({ textInputValue: value }),
      },
    ],
    [initialTextInputValue, onUpdateQuestionState, question.multiple, question.options],
  )
  return (
    <Box flexDirection="column" marginTop={0}>
      <Box marginTop={-1}>
        <Divider color="inactive" />
      </Box>
      <Box flexDirection="column" paddingTop={0}>
        <QuestionNavigationBar
          questions={questions}
          currentQuestionIndex={currentQuestionIndex}
          answers={answers}
          hideSubmitTab={hideSubmitTab}
        />
        <Text bold>{question.question}</Text>
        <Box flexDirection="column">
          <Box marginTop={1}>
            {question.multiple ? (
              <SelectMulti
                key={question.question}
                options={options}
                defaultValue={Array.isArray(questionState?.selectedValue) ? questionState.selectedValue : []}
                onChange={(values) => {
                  onUpdateQuestionState({ selectedValue: values })
                  const custom = values.includes("__other__") ? questionState?.textInputValue.trim() : undefined
                  onAnswer(
                    values
                      .filter((value) => value !== "__other__")
                      .concat(custom ? [custom] : []),
                    false,
                  )
                }}
                onFocus={handleFocus}
                onCancel={onCancel}
                submitButtonText={currentQuestionIndex === questions.length - 1 ? "Submit" : "Next"}
                onSubmit={onSubmit}
              />
            ) : (
              <Select
                key={question.question}
                options={options}
                defaultValue={typeof questionState?.selectedValue === "string" ? questionState.selectedValue : undefined}
                defaultFocusValue={questionState?.selectedValue === "__other__" ? "__other__" : undefined}
                onChange={(value) => {
                  onUpdateQuestionState({ selectedValue: value })
                  const custom = value === "__other__" ? questionState?.textInputValue.trim() : undefined
                  onAnswer(value === "__other__" && custom ? [custom] : value === "__other__" ? [] : [value])
                }}
                onFocus={handleFocus}
                onCancel={onCancel}
                layout="compact-vertical"
              />
            )}
          </Box>
          <Box marginTop={1}>
            <Text color="inactive" dimColor>
              Enter to select · {questions.length === 1 ? (
                <>{figures.arrowUp}/{figures.arrowDown} to navigate</>
              ) : (
                "Tab/Arrow keys to navigate"
              )}{isOtherFocused ? " · type to edit" : ""} · Esc to cancel
            </Text>
          </Box>
        </Box>
      </Box>
    </Box>
  )
}
