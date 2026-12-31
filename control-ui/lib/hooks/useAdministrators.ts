'use client'

import { useCallback, useEffect, useState } from 'react'
import { describeReadError } from '../administratorErrors'
import { getAdministrators } from '../administrators'
import type { AdministratorList } from '../administrators.types'
import { isSilentApiError } from '../api'

export type AdministratorsState = {
  /** Null until control-api has answered. The last answer stays when a later read fails. */
  list: AdministratorList | null
  error: string
  loading: boolean
  reload: () => void
}

/**
 * Who administers, with unified accounts. Nothing is read while `enabled` is false: with
 * the old accounts the same route lists something else.
 */
export function useAdministrators(enabled: boolean): AdministratorsState {
  const [state, setState] = useState<Omit<AdministratorsState, 'reload'>>({
    list: null,
    error: '',
    loading: enabled,
  })
  const [read, setRead] = useState(0)
  const reload = useCallback(() => setRead(previous => previous + 1), [])

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    setState(previous => ({ ...previous, error: '', loading: true }))
    getAdministrators(controller.signal).then(
      list => {
        if (!controller.signal.aborted) setState({ list, error: '', loading: false })
      },
      failure => {
        if (controller.signal.aborted) return
        // An ended session already leads to the sign-in and needs no text.
        const error = isSilentApiError(failure)
          ? ''
          : describeReadError(failure, 'Failed to load administrators')
        setState(previous => ({ ...previous, error, loading: false }))
      }
    )
    return () => controller.abort()
  }, [enabled, read])

  // What was read in another mode says nothing about this one.
  return enabled ? { ...state, reload } : { list: null, error: '', loading: false, reload }
}
