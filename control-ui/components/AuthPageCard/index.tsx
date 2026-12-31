import Image from 'next/image'
import type { AuthPageCardProps } from './types'

/** A page that somebody without a session sees: the brand, a title, and what they can do. */
export function AuthPageCard({ title, children }: AuthPageCardProps) {
  return (
    <main className="cu-app cu-app--auth">
      <div className="cu-card cu-card--auth cu-admin-invite-card">
        <div className="cu-card__body">
          <div className="cu-login-brand">
            <Image
              className="cu-sidebar__brand-mark cu-sidebar__brand-mark--light"
              src="/brand/logotype-light.svg"
              alt=""
              width={184}
              height={44}
              aria-hidden="true"
            />
            <Image
              className="cu-sidebar__brand-mark cu-sidebar__brand-mark--dark"
              src="/brand/logotype-dark.svg"
              alt="Evenfire"
              width={184}
              height={44}
            />
            <h1 className="cu-sidebar__title cu-sidebar__title--page">{title}</h1>
          </div>
          {children}
        </div>
      </div>
    </main>
  )
}
