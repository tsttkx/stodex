import { IconClipboard, IconCheckCircle } from "../icons"
import { createCopyFeedback, useShareMessages } from "./common"
import styles from "./copy-button.module.css"

interface CopyButtonProps {
  text: string
}

export function CopyButton(props: CopyButtonProps) {
  const feedback = createCopyFeedback(2000)
  const messages = useShareMessages()

  return (
    <div data-component="copy-button" class={styles.root}>
      <button
        type="button"
        onClick={() => void feedback.copy(props.text)}
        data-copied={feedback.copied() ? true : undefined}
        aria-label={feedback.copied() ? messages.copied : messages.copy}
        title={feedback.copied() ? messages.copied : messages.copy}
      >
        {feedback.copied() ? <IconCheckCircle width={16} height={16} /> : <IconClipboard width={16} height={16} />}
      </button>
    </div>
  )
}
