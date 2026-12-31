import { NextRequest } from 'next/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import * as link from '../../app/control-admin-onboarding/route'
import ControlAdminOnboardingPage from '../../app/control-admin-onboarding/sign-in/page'

const open = link.GET as (request: NextRequest) => Response

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the link in the mail to a new administrator', () => {
  it.each([
    ['the token of the mail', '?token=fixture-onboarding-link'],
    ['no token', ''],
    ['an empty token and something else', '?token=&next=/agents'],
  ])('with %s leads to the same page, whose address has none of it', (_name, query) => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const answer = open(
      new NextRequest(`https://control.example.test/control-admin-onboarding${query}`)
    )
    expect(answer.status).toBe(303)
    expect([...answer.headers]).toEqual([
      ['cache-control', 'no-store'],
      ['location', '/control-admin-onboarding/sign-in'],
      ['referrer-policy', 'no-referrer'],
    ])
    // Nobody is asked whether the link is valid.
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('explains that the person can sign in already', () => {
    render(<ControlAdminOnboardingPage />)
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Sign in to Control UI')
    expect(screen.getByText(/the account they already have/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Go to sign in' })).toHaveAttribute('href', '/')
  })
})
