'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  type AdminUser,
  getAdminTeams,
  getAdminUsers,
  getAgentTeams,
  getAgentUsers,
  isSilentApiError,
} from '@lib/api'
import {
  type ChannelAccessSubject,
  NEW_CHANNEL_ACCESS,
  type StoredChannelAccess,
  accessListIsMissing,
  changeAccessAgent,
  startAccessList,
} from '@lib/communicationChannelAccess'
import type { AccessDirectoryEntry, AgentHolders, ChannelAccessEditor } from './types'

const SEARCH_DELAY_MS = 250
const HOLDERS_LOADING: AgentHolders = { status: 'loading' }

type Person = Pick<AdminUser, 'id' | 'email' | 'name' | 'displayName' | 'lifecycleState'>

function personEntry(person: Person): AccessDirectoryEntry {
  const label = person.displayName || person.name || person.email
  // The server also matches the account name, so the picker has to show it: its
  // own filter would hide a match it cannot see.
  const description =
    person.name && person.name !== label ? `${person.name} · ${person.email}` : person.email
  return { label, description, retired: person.lifecycleState === 'retired' }
}

function withNew(current: string[], ids: string[]): string[] {
  const added = ids.filter(id => !current.includes(id))
  return added.length ? [...current, ...added] : current
}

/**
 * The access fields of a channel page and what the access step loads for them.
 * `shown` says that the access step is on screen: only then are the holders of
 * the selected agent loaded and a missing list started, so a list is always
 * seen before it can be sent. `initialAgent` is the agent selected when the page
 * opens, empty when there is none.
 */
export function useChannelAccess(shown: boolean, initialAgent: string): ChannelAccessEditor {
  const [access, setAccess] = useState(() => changeAccessAgent(NEW_CHANNEL_ACCESS, initialAgent))
  const [load, setLoad] = useState<{
    agent: string
    loaded: StoredChannelAccess | null
    holders: AgentHolders
  } | null>(null)
  const [holdersAttempt, setHoldersAttempt] = useState(0)
  const [directory, setDirectory] = useState<ChannelAccessEditor['directory']>({
    user: {},
    team: {},
  })
  const [candidates, setCandidates] = useState<ChannelAccessEditor['candidates']>({
    user: [],
    team: [],
  })
  const [query, setQuery] = useState('')
  const [memberPageSettled, setMemberPageSettled] = useState(false)
  const [memberError, setMemberError] = useState('')
  const [teamError, setTeamError] = useState('')
  const lookedUp = useRef(new Set<string>())

  const agent = access.hostRef.trim()
  const { loaded } = access
  const listShown = shown && access.mode === 'members'

  const learn = useCallback(
    (subject: ChannelAccessSubject, entries: Array<[string, AccessDirectoryEntry]>) =>
      setDirectory(current => ({
        ...current,
        [subject]: { ...current[subject], ...Object.fromEntries(entries) },
      })),
    []
  )

  useEffect(() => {
    if (!shown || !agent) return
    // A read with a signal is never shared, so this load cannot receive the
    // answer of a read that started before the last save.
    const controller = new AbortController()
    const { signal } = controller
    function settle(holders: AgentHolders) {
      if (!signal.aborted) setLoad({ agent, loaded, holders })
    }
    Promise.all([getAgentUsers(agent, { signal }), getAgentTeams(agent, { signal })]).then(
      ([users, teams]) => {
        const people = users.items ?? []
        const groups = teams.items ?? []
        learn(
          'user',
          people.map(person => [person.id, personEntry(person)])
        )
        learn(
          'team',
          groups.map(team => [team.id, { label: team.name }])
        )
        settle({
          status: 'ready',
          users: people.map(person => person.id),
          teams: groups.map(team => team.id),
          membersWithoutAgent: users.activeMembersWithoutAgent,
        })
      },
      error => {
        // A silent error is an expired session: the app is already redirecting.
        if (isSilentApiError(error)) return
        settle({ status: 'failed' })
      }
    )
    return () => controller.abort()
  }, [shown, agent, loaded, holdersAttempt, learn])

  // Apart from the load, so that a retry keeps what is on screen until it ends.
  useEffect(() => () => setLoad(null), [shown, agent, loaded])

  // Holders loaded for another agent, or before the last reset, are never shown.
  const holders =
    shown && load && load.agent === agent && load.loaded === loaded ? load.holders : HOLDERS_LOADING
  const listMissing = accessListIsMissing(access)

  // A save asks its question between the press and the retry, and the holders may
  // arrive meanwhile: the retry has to read their state then, not at the press.
  const holdersStatusRef = useRef(holders.status)
  useEffect(() => {
    holdersStatusRef.current = holders.status
  }, [holders.status])

  useEffect(() => {
    if (!shown || !listMissing || holders.status !== 'ready') return
    setAccess(current => startAccessList(current, holders))
  }, [shown, listMissing, holders])

  useEffect(() => {
    if (!listShown) return
    let cancelled = false
    async function search() {
      try {
        const { items = [] } = await getAdminUsers(query, { active: true })
        if (cancelled) return
        learn(
          'user',
          items.map(person => [person.id, personEntry(person)])
        )
        setCandidates(current => ({
          ...current,
          user: withNew(
            current.user,
            items.map(person => person.id)
          ),
        }))
        setMemberError('')
      } catch (error) {
        if (cancelled || isSilentApiError(error)) return
        setMemberError(error instanceof Error ? error.message : 'Failed to search members')
      } finally {
        if (!cancelled) setMemberPageSettled(true)
      }
    }
    const timer = query ? setTimeout(() => void search(), SEARCH_DELAY_MS) : undefined
    if (!query) void search()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [listShown, query, learn])

  useEffect(() => {
    if (!listShown) return
    let cancelled = false
    getAdminTeams().then(
      ({ items = [] }) => {
        if (cancelled) return
        learn(
          'team',
          items.map(team => [team.id, { label: team.name }])
        )
        setCandidates(current => ({ ...current, team: items.map(team => team.id) }))
        setTeamError('')
      },
      error => {
        if (cancelled || isSilentApiError(error)) return
        setTeamError(error instanceof Error ? error.message : 'Failed to load teams')
      }
    )
    return () => {
      cancelled = true
    }
  }, [listShown, learn])

  // An entry that neither the holders nor the first page of members name is
  // looked up by its id, retired people included, once per visit to the step.
  const settled = holders.status !== 'loading'
  useEffect(() => {
    if (!listShown) {
      lookedUp.current.clear()
      return
    }
    if (listMissing || !settled || !memberPageSettled) return
    for (const id of access.users) {
      if (directory.user[id] || lookedUp.current.has(id)) continue
      lookedUp.current.add(id)
      getAdminUsers(id).then(
        ({ items = [] }) => {
          const person = items.find(item => item.id === id)
          if (person) learn('user', [[id, personEntry(person)]])
        },
        () => {
          // Only the name is missing: the entry stays on screen under its id.
        }
      )
    }
  }, [listShown, listMissing, settled, memberPageSettled, access.users, directory.user, learn])

  const nameOf = useCallback(
    (subject: ChannelAccessSubject, id: string) => directory[subject][id]?.label ?? id,
    [directory]
  )

  return {
    access,
    setAccess,
    holders,
    retryFailedHolders: () => {
      if (holdersStatusRef.current === 'failed') setHoldersAttempt(current => current + 1)
    },
    ready: !listMissing && (!agent || settled),
    directory,
    candidates,
    directoryError: [memberError, teamError].filter(Boolean).join(' '),
    searchMembers: setQuery,
    nameOf,
  }
}
