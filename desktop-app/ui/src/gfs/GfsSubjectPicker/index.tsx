import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Card, Input } from 'antd'
import type { InputRef } from 'antd'
import { IconAgents, IconClose, IconTeams, IconUser } from '@components/SidebarNav/icons'
import { useClickOutside } from '@hooks/useClickOutside'
import type { GfsDelegationSubjectOption } from '@/gfs/delegation.types'
import type { GfsSubjectPickerProps } from './types'

function subjectKey(subject: GfsDelegationSubjectOption): string {
  return `${subject.type}:${subject.id}`
}

function subjectBadge(subject: GfsDelegationSubjectOption): string {
  return subject.badge ?? subject.type
}

function avatarContent(subject: GfsDelegationSubjectOption): React.ReactNode {
  if (subject.type === 'team') return <IconTeams />
  if (subject.type === 'host') return <IconAgents />
  return <IconUser />
}

function matchesQuery(subject: GfsDelegationSubjectOption, query: string): boolean {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return true
  return [subject.label, subject.description, subject.type, subject.badge].some(value =>
    value?.toLowerCase().includes(normalized)
  )
}

export function GfsSubjectPicker({
  disabled = false,
  loading = false,
  onChange,
  options,
  value,
}: GfsSubjectPickerProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const rootRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<InputRef | null>(null)
  const close = useCallback(() => setOpen(false), [])
  const selectedSet = useMemo(() => new Set(value), [value])
  const selectedOptions = useMemo(
    () => options.filter(option => selectedSet.has(subjectKey(option))),
    [options, selectedSet]
  )
  const availableOptions = useMemo(
    () =>
      options.filter(option => !selectedSet.has(subjectKey(option)) && matchesQuery(option, query)),
    [options, query, selectedSet]
  )

  useClickOutside(rootRef, open, close)

  useEffect(() => {
    if (disabled) close()
  }, [close, disabled])

  const selectSubject = (subject: GfsDelegationSubjectOption) => {
    onChange([...value, subjectKey(subject)])
    setQuery('')
    setOpen(true)
    inputRef.current?.focus()
  }

  const removeSubject = (key: string) => {
    onChange(value.filter(item => item !== key))
    inputRef.current?.focus()
  }

  return (
    <div className="da-gfs-subject-picker" ref={rootRef}>
      <div
        className={`da-gfs-subject-picker__field${open ? ' is-open' : ''}`}
        aria-label="People, teams, and agents"
      >
        {selectedOptions.map(subject => {
          const key = subjectKey(subject)
          return (
            <span className="da-gfs-subject-picker__chip" key={key}>
              <span
                className={`da-gfs-subject-picker__avatar da-gfs-subject-picker__avatar--${subject.type}`}
                aria-hidden="true"
              >
                {avatarContent(subject)}
              </span>
              <span className="da-gfs-subject-picker__chip-label">{subject.label}</span>
              <Button
                className="da-gfs-subject-picker__chip-remove"
                disabled={disabled}
                aria-label={`Remove ${subject.label}`}
                htmlType="button"
                icon={<IconClose />}
                onClick={() => removeSubject(key)}
                size="small"
                type="text"
              />
            </span>
          )
        })}
        <Input
          aria-autocomplete="list"
          aria-controls="gfs-subject-options"
          aria-expanded={open}
          aria-label="Add people, teams, or agents"
          autoComplete="off"
          className="da-gfs-subject-picker__input"
          disabled={disabled}
          onChange={event => {
            setQuery(event.currentTarget.value)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              setOpen(false)
              return
            }
            if (event.key === 'Backspace' && !query && value.length > 0) {
              removeSubject(value[value.length - 1] ?? '')
            }
          }}
          placeholder={selectedOptions.length === 0 ? 'Add people, teams, or agents' : ''}
          ref={inputRef}
          role="combobox"
          variant="borderless"
          value={query}
        />
      </div>

      {open ? (
        <Card
          className="da-gfs-subject-picker__menu"
          id="gfs-subject-options"
          role="listbox"
          aria-label="Available people, teams, and agents"
          aria-multiselectable="true"
          size="small"
          styles={{
            body: {
              display: 'grid',
              gap: 'var(--space-0-5)',
              maxHeight: 'min(300px, 42vh)',
              overflowY: 'auto',
            },
          }}
        >
          {loading ? (
            <span className="da-gfs-subject-picker__empty">Loading people, teams, and agents…</span>
          ) : availableOptions.length === 0 ? (
            <span className="da-gfs-subject-picker__empty">
              {options.length === selectedOptions.length
                ? 'Everyone available is selected.'
                : 'No people, teams, or agents found.'}
            </span>
          ) : (
            availableOptions.map(subject => (
              <Button
                block
                className="da-gfs-subject-picker__option"
                htmlType="button"
                icon={
                  <span className="da-gfs-subject-picker__option-icon">
                    <span
                      className={`da-gfs-subject-picker__avatar da-gfs-subject-picker__avatar--${subject.type}`}
                      aria-hidden="true"
                    >
                      {avatarContent(subject)}
                    </span>
                  </span>
                }
                key={subjectKey(subject)}
                onClick={() => selectSubject(subject)}
                role="option"
                aria-selected="false"
                size="small"
                type="text"
              >
                <span className="da-gfs-subject-picker__option-copy">
                  <span>{subject.label}</span>
                  {subject.description ? <small>{subject.description}</small> : null}
                </span>
                <span className="da-gfs-subject-picker__type">{subjectBadge(subject)}</span>
              </Button>
            ))
          )}
        </Card>
      ) : null}
    </div>
  )
}

export type { GfsSubjectPickerProps } from './types'
