import React, { useState } from "react"
import { Box, Text, useTerminalSize } from "@anthropic/ink"
import type { AgentViewAnswer, PermissionV2Request, QuestionV2Request } from "@opencode-ai/sdk/v2"
import { Select, SelectMulti } from "./claude/CustomSelect"
import type { OptionWithDescription } from "./claude/CustomSelect"

export function AgentViewRequest({
  request,
  busy,
  onAnswer,
  onBack,
}: {
  request: PermissionV2Request | QuestionV2Request
  busy: boolean
  onAnswer: (answer: AgentViewAnswer) => void
  onBack: () => void
}) {
  const { rows } = useTerminalSize()
  const [answers, setAnswers] = useState<string[][]>([])
  const [custom, setCustom] = useState("")
  if ("action" in request)
    return (
      <Box flexDirection="column">
        <Text bold>Permission required: {request.action}</Text>
        {request.resources.map((resource) => (
          <Text key={resource}>{resource}</Text>
        ))}
        {typeof request.metadata?.reason === "string" && <Text>{request.metadata.reason}</Text>}
        {typeof request.metadata?.command === "string" && <Text>{request.metadata.command}</Text>}
        <Select
          isDisabled={busy}
          onCancel={onBack}
          options={[
            { value: "once", label: "Allow once" },
            ...(request.save?.length
              ? [{ value: "always", label: "Allow and remember this rule", description: request.save.join(", ") }]
              : []),
            { value: "reject", label: "Deny" },
          ]}
          onChange={(reply) => {
            if (reply === "once" || reply === "always" || reply === "reject")
              onAnswer({ kind: "permission", requestID: request.id, reply })
          }}
        />
      </Box>
    )
  const question = request.questions[answers.length]
  if (!question) return null
  const submit = (values: number[]) => {
    const next = [
      ...answers,
      values.flatMap((value) => {
        if (value === -1) return custom.trim() ? [custom.trim()] : []
        const option = question.options[value]
        return option ? [option.label] : []
      }),
    ]
    if (!next.at(-1)?.length) return
    if (next.length === request.questions.length) {
      onAnswer({ kind: "question", requestID: request.id, answers: next })
      return
    }
    setAnswers(next)
    setCustom("")
  }
  // Labels are arbitrary user-visible text and must not collide with the custom input identity.
  const options: OptionWithDescription<number>[] = question.options.map((option, index) => ({
    value: index,
    label: option.label,
    description: [option.description, option.preview].filter(Boolean).join("\n"),
  }))
  if (question.custom !== false)
    options.push({
      value: -1,
      type: "input",
      label: "Other",
      onChange: setCustom,
      placeholder: "Type your answer",
    })
  return (
    <Box flexDirection="column">
      <Text dimColor>
        Question {answers.length + 1} of {request.questions.length} · {question.header}
      </Text>
      <Text bold>{question.question}</Text>
      {question.multiple ? (
        <SelectMulti
          key={answers.length}
          isDisabled={busy}
          options={options}
          visibleOptionCount={Math.max(2, rows - 8)}
          onCancel={onBack}
          onSubmit={submit}
        />
      ) : (
        <Select
          key={answers.length}
          isDisabled={busy}
          options={options}
          visibleOptionCount={Math.max(2, rows - 8)}
          onCancel={onBack}
          onChange={(value) => submit([value])}
        />
      )}
    </Box>
  )
}
