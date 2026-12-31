import type { TextInputProps } from '../ui/types'

export type AuthTextFieldProps = Omit<TextInputProps, 'id' | 'onChange' | 'value'> & {
  id: string
  label: string
  value: string
  onValueChange: (value: string) => void
  error?: string
}
