import { IconButton } from '@components/Common'
import { MARKDOWN_FORMATTING_CONTROLS } from '@constants/editorFormatting'
import { commands } from '@lib/editor/markdownCommandsCatalog'

type CommandName = keyof typeof commands

export default function EditorMarkdownToolbar({
  disabled,
  onCommand,
}: {
  disabled: boolean
  onCommand: (name: CommandName) => void
}) {
  return (
    <div className="editor-formatting" role="group" aria-label="Markdown formatting">
      {MARKDOWN_FORMATTING_CONTROLS.map(({ name, label, heading }) => (
        <span key={name} className="editor-command">
          <IconButton
            label={label}
            size="xs"
            tooltip={false}
            disabled={disabled}
            onClick={() => onCommand(name)}
          >
            <span aria-hidden="true" className="editor-command-icon">
              {heading ? (
                <>
                  H<sub>{heading}</sub>
                </>
              ) : (
                commands[name].icon
              )}
            </span>
          </IconButton>
          <span className="editor-command-tooltip" aria-hidden="true">
            {label}
          </span>
        </span>
      ))}
    </div>
  )
}
