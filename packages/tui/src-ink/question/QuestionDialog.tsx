import { stringWidth, useKeybindings, useTerminalSize, useTheme } from "@anthropic/ink"
import type { QuestionInfo, QuestionAnswer, QuestionRequest } from "@opencode-ai/sdk/v2"
import React, { Suspense, use, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNotifyAfterTimeout } from "../permission-notification"
import { useAppActions, useAppState } from "../state"
import { applyMarkdown } from "../claude/markdown"
import type { CliHighlight } from "../claude/cliHighlight"
import { getCliHighlightPromise } from "../claude/cliHighlight"
import { QuestionView } from "./QuestionView"
import { QuestionScrollView } from "./QuestionScrollView"
import { SubmitQuestionsView } from "./SubmitQuestionsView"
import { useMultipleChoiceState } from "./use-multiple-choice-state"
import type { PastedContent } from "../claude/types"
import { cacheImagePath, storeImage } from "../claude/imageStore"

const MIN_CONTENT_HEIGHT = 12
const MIN_CONTENT_WIDTH = 40
const CONTENT_CHROME_OVERHEAD = 15

export function QuestionDialog({ request, notifications }: { request: QuestionRequest; notifications: boolean }) {
  useNotifyAfterTimeout("Stodex needs your answers", notifications)
  return <Suspense fallback={<QuestionDialogBody request={request} highlight={null} />}><QuestionDialogWithHighlight request={request} /></Suspense>
}

function QuestionDialogWithHighlight({ request }: { request: QuestionRequest }) {
  const highlight = use(getCliHighlightPromise())
  return <QuestionDialogBody request={request} highlight={highlight} />
}

function QuestionDialogBody({ request, highlight }: { request: QuestionRequest; highlight: CliHighlight | null }) {
  const actions = useAppActions()
  const [theme] = useTheme()
  const { rows: terminalRows } = useTerminalSize()
  const questions = request.questions
  const resultDimensions = useMemo(() => {
    let maxHeight = 0
    let maxWidth = 0
    const maxAllowedHeight = Math.max(MIN_CONTENT_HEIGHT, terminalRows - CONTENT_CHROME_OVERHEAD)
    for (const question of questions) {
      const hasPreview = question.options.some((option) => option.preview)
      if (!hasPreview) {
        maxHeight = Math.max(maxHeight, question.options.length + (question.custom === false ? 9 : 10))
        continue
      }
      const maxPreviewLines = Math.max(1, maxAllowedHeight - 11)
      let maxPreviewHeight = 0
      for (const option of question.options) {
        if (!option.preview) continue
        const lines = applyMarkdown(option.preview, theme, highlight).split("\n")
        const truncated = lines.length > maxPreviewLines
        maxPreviewHeight = Math.max(maxPreviewHeight, Math.min(lines.length, maxPreviewLines) + (truncated ? 1 : 0) + 2)
        for (const line of lines) maxWidth = Math.max(maxWidth, stringWidth(line))
      }
      maxHeight = Math.max(maxHeight, Math.max(question.options.length + 2, maxPreviewHeight + 2) + 7)
    }
    return {
      globalContentHeight: Math.min(Math.max(maxHeight, MIN_CONTENT_HEIGHT), maxAllowedHeight),
      globalContentWidth: Math.max(maxWidth, MIN_CONTENT_WIDTH),
    }
  }, [highlight, questions, terminalRows, theme])

  const [pastedContentsByQuestion, setPastedContentsByQuestion] = useState<Record<string, Record<number, PastedContent>>>({})
  const nextPasteIdRef = useRef(0)
  const onImagePaste = useCallback((questionText: string, base64Image: string, mediaType?: string, filename?: string, dimensions?: PastedContent["dimensions"]) => {
    const id = nextPasteIdRef.current++
    const content: PastedContent = { id, type: "image", content: base64Image, mediaType: mediaType ?? "image/png", filename: filename ?? "Pasted image", dimensions }
    cacheImagePath(content, request.sessionID)
    void storeImage(content, request.sessionID).catch(() => undefined)
    setPastedContentsByQuestion((previous) => ({ ...previous, [questionText]: { ...(previous[questionText] ?? {}), [id]: content } }))
  }, [request.sessionID])
  const onRemoveImage = useCallback((questionText: string, id: number) => {
    setPastedContentsByQuestion((previous) => {
      const contents = { ...(previous[questionText] ?? {}) }
      delete contents[id]
      return { ...previous, [questionText]: contents }
    })
  }, [])
  const allImageAttachments = Object.values(pastedContentsByQuestion).flatMap((contents) => Object.values(contents)).filter((item) => item.type === "image")
  const state = useMultipleChoiceState()
  const planMode = useAppState((current) => current.permissionMode === "plan")
  const [planFilePath, setPlanFilePath] = useState<string>()
  useEffect(() => {
    if (!planMode) {
      setPlanFilePath(undefined)
      return
    }
    void actions.getPlan().then((plan) => setPlanFilePath(plan?.path))
  }, [actions, planMode])
  const hideSubmitTab = questions.length === 1 && questions[0]?.multiple !== true
  const isInSubmitView = state.currentQuestionIndex === questions.length
  const currentQuestion = questions[state.currentQuestionIndex]
  const allQuestionsAnswered = questions.every((question) => !!state.answers[question.question])
  const previous = useCallback(() => { if (state.currentQuestionIndex > 0) state.prevQuestion() }, [state.currentQuestionIndex, state.prevQuestion])
  const next = useCallback(() => { if (state.currentQuestionIndex < (hideSubmitTab ? questions.length - 1 : questions.length)) state.nextQuestion() }, [hideSubmitTab, questions.length, state.currentQuestionIndex, state.nextQuestion])
  useKeybindings({ "tabs:previous": previous, "tabs:next": next }, { context: "Tabs", isActive: !(state.isInTextInput && !isInSubmitView) })

  const submit = useCallback((answersToSubmit = state.answers, feedback?: string, overrides?: Record<string, QuestionAnswer>) => {
    const answers: QuestionAnswer[] = questions.map((question) => {
      const override = overrides?.[question.question]
      if (override) return override
      const selected = state.questionStates[question.question]?.selectedValue
      if (question.multiple && Array.isArray(selected)) {
        const custom = selected.includes("__other__") ? state.questionStates[question.question]?.textInputValue.trim() : undefined
        return selected.filter((value) => value !== "__other__").concat(custom ? [custom] : [])
      }
      return answersToSubmit[question.question] ? [answersToSubmit[question.question]!] : []
    })
    const annotations = Object.fromEntries(questions.flatMap((question) => {
      const selected = answersToSubmit[question.question]
      const notes = state.questionStates[question.question]?.textInputValue.trim()
      const preview = selected ? question.options.find((option) => option.label === selected)?.preview : undefined
      return preview || notes ? [[question.question, { ...(preview ? { preview } : {}), ...(notes ? { notes } : {}) }]] : []
    }))
    const attachments = allImageAttachments.map((image) => ({ type: "image" as const, data: image.content, mediaType: image.mediaType ?? "image/png", filename: image.filename, dimensions: image.dimensions }))
    void actions.replyQuestion(request, answers, {
      annotations: Object.keys(annotations).length ? annotations : undefined,
      attachments: attachments.length ? attachments : undefined,
      feedback,
    })
  }, [actions, allImageAttachments, questions, request, state.answers, state.questionStates])

  const updateCurrent = useCallback((updates: Parameters<typeof state.updateQuestionState>[1]) => {
    if (currentQuestion) state.updateQuestionState(currentQuestion.question, updates, currentQuestion.multiple ?? false)
  }, [currentQuestion, state.updateQuestionState])
  const answerCurrent = useCallback((questionText: string, label: string | string[], textInput?: string, shouldAdvance = true) => {
    const values = Array.isArray(label) ? label : [textInput?.trim() || label]
    const answer = values.join(", ")
    state.setAnswer(questionText, answer, shouldAdvance)
    if (questions.length === 1 && hideSubmitTab && shouldAdvance) {
      submit({ ...state.answers, [questionText]: answer }, undefined, { [questionText]: values })
    }
  }, [hideSubmitTab, questions.length, state.answers, state.setAnswer, submit])
  const questionsWithAnswers = useCallback(() => questions.map((question) => {
    const answer = state.answers[question.question]
    return answer ? `- "${question.question}"\n  Answer: ${answer}` : `- "${question.question}"\n  (No answer provided)`
  }).join("\n"), [questions, state.answers])
  const respondToClaude = useCallback(() => submit(state.answers, `The user wants to clarify these questions.
This means they may have additional information, context or questions for you.
Take their response into account and then reformulate the questions if appropriate.
Start by asking them what they would like to clarify.

Questions asked:\n${questionsWithAnswers()}`), [questionsWithAnswers, state.answers, submit])
  const finishPlanInterview = useCallback(() => submit(state.answers, `The user has indicated they have provided enough answers for the plan interview.
Stop asking clarifying questions and proceed to finish the plan with the information you have.

Questions asked and answers provided:\n${questionsWithAnswers()}`), [questionsWithAnswers, state.answers, submit])
  if (currentQuestion) return <QuestionScrollView key={state.currentQuestionIndex}><QuestionView question={currentQuestion} questions={questions} currentQuestionIndex={state.currentQuestionIndex} answers={state.answers} questionStates={state.questionStates} hideSubmitTab={hideSubmitTab} minContentHeight={resultDimensions.globalContentHeight} minContentWidth={resultDimensions.globalContentWidth} planFilePath={planFilePath} onUpdateQuestionState={state.updateQuestionState} onAnswer={answerCurrent} onTextInputFocus={state.setTextInputMode} onCancel={() => void actions.rejectQuestion(request)} onSubmit={next} onTabPrev={previous} onTabNext={next} onRespondToClaude={respondToClaude} onFinishPlanInterview={finishPlanInterview} onImagePaste={(base64, mediaType, filename, dimensions) => onImagePaste(currentQuestion.question, base64, mediaType, filename, dimensions)} pastedContents={pastedContentsByQuestion[currentQuestion.question] ?? {}} onRemoveImage={(id) => onRemoveImage(currentQuestion.question, id)} /></QuestionScrollView>
  if (isInSubmitView) return <QuestionScrollView key="submit"><SubmitQuestionsView questions={questions} currentQuestionIndex={state.currentQuestionIndex} answers={state.answers} allQuestionsAnswered={allQuestionsAnswered} permissionResult={undefined} minContentHeight={resultDimensions.globalContentHeight} onFinalResponse={(value) => value === "submit" ? submit() : void actions.rejectQuestion(request)} /></QuestionScrollView>
  return null
}
