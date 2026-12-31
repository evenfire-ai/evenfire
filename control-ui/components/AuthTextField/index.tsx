import { Field, TextInput } from '../ui'
import type { AuthTextFieldProps } from './types'

/** A required field of a page without a session, with what is wrong with it. */
export function AuthTextField({ id, label, error, onValueChange, ...input }: AuthTextFieldProps) {
  const errorId = `${id}-error`
  return (
    <Field label={label} required htmlFor={id} error={error} errorId={errorId}>
      <TextInput
        {...input}
        id={id}
        onChange={event => onValueChange(event.target.value)}
        required
        invalid={Boolean(error)}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? errorId : undefined}
      />
    </Field>
  )
}
