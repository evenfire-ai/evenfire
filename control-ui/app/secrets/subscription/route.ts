import { redirect } from 'next/navigation'
import { CONTROL_ROUTES } from '@constants/routes'

export function GET() {
  redirect(CONTROL_ROUTES.secrets.llmSubscriptions)
}
