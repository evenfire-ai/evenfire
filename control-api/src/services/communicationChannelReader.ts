import type { K8sGateway } from '../k8s.js'
import { extractK8sStatus } from './resourceServiceHelpers.js'

/** Reads one CommunicationChannel. A Kubernetes 404 is `null`; every other error propagates. */
export async function readCommunicationChannelOrNull<T extends object>(params: {
  gateway: K8sGateway
  channelName: string
  channelNamespace: string
  signal?: AbortSignal
}): Promise<T | null> {
  try {
    return (await params.gateway.getResource(
      'communicationchannels',
      params.channelName,
      params.channelNamespace,
      ...(params.signal ? ([params.signal] as const) : [])
    )) as T
  } catch (err) {
    if (extractK8sStatus(err) === 404) return null
    throw err
  }
}

/** What the apiserver records as the owner Host of one CommunicationChannel ref. */
export type CommunicationChannelOwnerReadOutcome =
  /** The ref is not `namespace/name`; nothing was read. */
  | { kind: 'malformed' }
  /** The CommunicationChannel does not exist (Kubernetes 404). */
  | { kind: 'not_found' }
  /** The CommunicationChannel exists and its `spec.hostRef` is missing, not a string or blank. */
  | { kind: 'no_owner' }
  /** The trimmed `spec.hostRef`, and the `metadata.uid` of the same read. */
  | { kind: 'owner'; owner: string; uid: string | undefined }

/**
 * Whether a CommunicationChannel ref is exactly `namespace/name` without
 * whitespace in either half.
 */
export function isCommunicationChannelRefWellFormed(communicationChannelRef: string): boolean {
  const parts = communicationChannelRef.split('/')
  // A half with whitespace names no CommunicationChannel: the gateway would trim
  // the namespace and read another object than the string names.
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false
  return !/\s/.test(parts[0]) && !/\s/.test(parts[1])
}

/** Reads the owner Host of the CommunicationChannel `ns/name`. Every read error other than a 404 propagates. */
export async function readCommunicationChannelOwner(params: {
  gateway: K8sGateway
  communicationChannelRef: string
  signal?: AbortSignal
}): Promise<CommunicationChannelOwnerReadOutcome> {
  if (!isCommunicationChannelRefWellFormed(params.communicationChannelRef)) {
    return { kind: 'malformed' }
  }
  const parts = params.communicationChannelRef.split('/')
  const channel = await readCommunicationChannelOrNull<{
    metadata?: { uid?: string }
    spec?: { hostRef?: unknown }
  }>({
    gateway: params.gateway,
    channelName: parts[1],
    channelNamespace: parts[0],
    signal: params.signal,
  })
  if (channel === null) return { kind: 'not_found' }
  const owner = typeof channel.spec?.hostRef === 'string' ? channel.spec.hostRef.trim() : ''
  return owner === '' ? { kind: 'no_owner' } : { kind: 'owner', owner, uid: channel.metadata?.uid }
}

/** Whether the CommunicationChannel `ns/name` exists and its `spec.hostRef` is `hostRef`, read live. */
export async function hostOwnsCommunicationChannel(params: {
  gateway: K8sGateway
  hostRef: string
  communicationChannelRef: string
}): Promise<boolean> {
  const outcome = await readCommunicationChannelOwner({
    gateway: params.gateway,
    communicationChannelRef: params.communicationChannelRef,
  })
  return outcome.kind === 'owner' && outcome.owner === params.hostRef
}

export type CommunicationChannelOwnerCache = {
  /** Whether `hostRef` owns the CommunicationChannel `communicationChannelRef`, now or within the last `ttlMs`. */
  ownerIs(communicationChannelRef: string, hostRef: string): Promise<boolean>
}

/**
 * The owner Host of each CommunicationChannel ref, kept in memory for `ttlMs`
 * after the read that returned it. An entry holds the owner, never a verdict:
 * a caller that is not the cached owner always gets a live read, so the new
 * owner of a moved channel is answered at once, and the old owner keeps
 * passing for at most `ttlMs` after the read that stored its entry.
 *
 * Every live read takes a sequence number from a counter of this cache, and
 * its start time from `now`, before it awaits. While an entry exists, a read's
 * result changes it only when the read's sequence number is greater than the
 * entry's, so a read that started earlier never replaces or removes an entry
 * that a read started later stored. The sequence number is kept only in the
 * entry: once an entry is removed (a missing channel, expiry or the size bound
 * below), a read that started earlier and finishes later stores its owner.
 * That owner still expires `ttlMs` after its own read started.
 * - an owner is stored with `expiresAt` = the read's start + `ttlMs`;
 * - a missing channel removes the entry;
 * - a channel without an owner, and a malformed ref, leave the entry as it is;
 * - a read error propagates and leaves the entry as it is.
 *
 * `now` must be monotonic (milliseconds): a wall clock that steps back would
 * extend an entry's life. Two claims that miss together each read. At most
 * `maxEntries` are kept: storing drops the expired entries, then the entries
 * that expire first.
 */
export function createCommunicationChannelOwnerCache(options: {
  ttlMs: number
  maxEntries: number
  readOwner: (communicationChannelRef: string) => Promise<CommunicationChannelOwnerReadOutcome>
  now: () => number
}): CommunicationChannelOwnerCache {
  const entries = new Map<string, { owner: string; seq: number; expiresAt: number }>()
  let lastSeq = 0

  function store(ref: string, entry: { owner: string; seq: number; expiresAt: number }): void {
    entries.delete(ref)
    const now = options.now()
    for (const [key, old] of entries) {
      if (old.expiresAt <= now) entries.delete(key)
    }
    // Entries are stored with the start time of their read, so the Map's
    // insertion order is not expiry order: find the first to expire.
    while (entries.size >= options.maxEntries) {
      let firstKey: string | null = null
      let firstExpiresAt = Number.POSITIVE_INFINITY
      for (const [key, old] of entries) {
        if (old.expiresAt < firstExpiresAt) {
          firstKey = key
          firstExpiresAt = old.expiresAt
        }
      }
      if (firstKey === null) break
      entries.delete(firstKey)
    }
    entries.set(ref, entry)
  }

  return {
    async ownerIs(communicationChannelRef, hostRef) {
      const hit = entries.get(communicationChannelRef)
      if (hit && hit.owner === hostRef && options.now() < hit.expiresAt) return true
      lastSeq += 1
      const seq = lastSeq
      const startedAt = options.now()
      const outcome = await options.readOwner(communicationChannelRef)
      const current = entries.get(communicationChannelRef)
      const newer = current === undefined || seq > current.seq
      if (outcome.kind === 'owner') {
        if (newer) {
          store(communicationChannelRef, {
            owner: outcome.owner,
            seq,
            expiresAt: startedAt + options.ttlMs,
          })
        }
        return outcome.owner === hostRef
      }
      if (outcome.kind === 'not_found' && current !== undefined && newer) {
        entries.delete(communicationChannelRef)
      }
      return false
    },
  }
}
