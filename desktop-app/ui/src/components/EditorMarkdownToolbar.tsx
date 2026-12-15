import { IconButton } from '@components/Common'
import { commands } from '@lib/editor/markdownCommandsCatalog'

type CommandName = keyof typeof commands

const FORMATTING_CONTROLS: readonly { name: CommandName; label: string; heading?: number }[] = [
  { name: 'bold', label: 'Bold' },
  { name: 'italic', label: 'Italic' },
  { name: 'strikethrough', label: 'Strikethrough' },
  { name: 'title1', label: 'Heading 1', heading: 1 },
  { name: 'title2', label: 'Heading 2', heading: 2 },
  { name: 'title3', label: 'Heading 3', heading: 3 },
  { name: 'title4', label: 'Heading 4', heading: 4 },
  { name: 'title5', label: 'Heading 5', heading: 5 },
  { name: 'title6', label: 'Heading 6', heading: 6 },
  { name: 'hr', label: 'Horizontal rule' },
  { name: 'link', label: 'Link' },
  { name: 'quote', label: 'Quote' },
  { name: 'code', label: 'Inline code' },
  { name: 'codeBlock', label: 'Code block' },
  { name: 'comment', label: 'Comment' },
  { name: 'image', label: 'Image syntax' },
  { name: 'table', label: 'Table' },
  { name: 'unorderedListCommand', label: 'Bulleted list' },
  { name: 'orderedListCommand', label: 'Numbered list' },
  { name: 'checkedListCommand', label: 'Task list' },
]

export default function EditorMarkdownToolbar({
  disabled,
  onCommand,
}: {
  disabled: boolean
  onCommand: (name: CommandName) => void
}) {
  return (
    <div className="editor-formatting" role="group" aria-label="Markdown formatting">
      {FORMATTING_CONTROLS.map(({ name, label, heading }) => (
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
