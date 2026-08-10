import { KeybindingSetup, parseBindings, useKeybindings } from "@anthropic/ink"
import type { QuestionAnswer, QuestionRequest } from "@opencode-ai/sdk/v2"
import React, { useCallback } from "react"
import { useAppActions } from "../state"
import { QuestionView } from "./QuestionView"
import { SubmitQuestionsView } from "./SubmitQuestionsView"
import { useMultipleChoiceState } from "./use-multiple-choice-state"

export function QuestionDialog({ request }: { request: QuestionRequest }) {
  return (
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribeToChanges}>
      <QuestionDialogContent request={request} />
    </KeybindingSetup>
  )
}

function QuestionDialogContent({ request }: { request: QuestionRequest }) {
  const actions = useAppActions()
  const state = useMultipleChoiceState()
  const currentQuestion = request.questions[state.currentQuestionIndex]
  const hideSubmitTab = request.questions.length === 1 && !request.questions[0]?.multiple
  const maxIndex = hideSubmitTab ? request.questions.length - 1 : request.questions.length
  const isInSubmitView = state.currentQuestionIndex === request.questions.length
  const previous = useCallback(() => {
    if (state.currentQuestionIndex > 0) state.prevQuestion()
  }, [state.currentQuestionIndex, state.prevQuestion])
  const next = useCallback(() => {
    if (state.currentQuestionIndex < maxIndex) state.nextQuestion()
  }, [maxIndex, state.currentQuestionIndex, state.nextQuestion])
  const updateCurrentQuestionState = useCallback(
    (updates: Parameters<typeof state.updateQuestionState>[1]) => {
      if (!currentQuestion) return
      state.updateQuestionState(currentQuestion.question, updates, currentQuestion.multiple ?? false)
    },
    [currentQuestion, state.updateQuestionState],
  )
  useKeybindings(
    {
      "tabs:previous": previous,
      "tabs:next": next,
    },
    { context: "Tabs", isActive: !(state.isInTextInput && !isInSubmitView) },
  )
  const submit = () => {
    const answers = request.questions.map((question): QuestionAnswer => {
      const value = state.questionStates[question.question]?.selectedValue
      const selected = Array.isArray(value) ? value : value ? [value] : []
      const custom = state.questionStates[question.question]?.textInputValue.trim()
      return selected
        .filter((item) => item !== "__other__")
        .concat(selected.includes("__other__") && custom ? [custom] : [])
    })
    void actions.replyQuestion(request, answers)
  }
  if (currentQuestion) {
    return (
      <QuestionView
        key={currentQuestion.question}
        question={currentQuestion}
        questions={request.questions}
        currentQuestionIndex={state.currentQuestionIndex}
        answers={state.answers}
        questionState={state.questionStates[currentQuestion.question]}
        hideSubmitTab={hideSubmitTab}
        onUpdateQuestionState={updateCurrentQuestionState}
        onAnswer={(answer, shouldAdvance = true) => {
          if (hideSubmitTab && shouldAdvance) {
            void actions.replyQuestion(request, [answer])
            return
          }
          state.setAnswer(currentQuestion.question, answer, shouldAdvance)
        }}
        onTextInputFocus={state.setTextInputMode}
        onCancel={() => void actions.rejectQuestion(request)}
        onSubmit={next}
      />
    )
  }
  if (state.currentQuestionIndex === request.questions.length) {
    return (
      <SubmitQuestionsView
        questions={request.questions}
        answers={state.answers}
        onSubmit={submit}
        onCancel={() => void actions.rejectQuestion(request)}
      />
    )
  }
  return null
}

const loadBindings = () => ({
  bindings: parseBindings([
    {
      context: "Select",
      bindings: {
        up: "select:previous",
        down: "select:next",
        j: "select:next",
        k: "select:previous",
        "ctrl+n": "select:next",
        "ctrl+p": "select:previous",
        enter: "select:accept",
        escape: "select:cancel",
      },
    },
    {
      context: "Tabs",
      bindings: {
        tab: "tabs:next",
        "shift+tab": "tabs:previous",
        right: "tabs:next",
        left: "tabs:previous",
      },
    },
  ]),
  warnings: [],
})

const subscribeToChanges = () => () => {}
