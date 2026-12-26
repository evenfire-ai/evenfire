/**
 * The Modes and channels card's state (spec section 6.9, card state):
 * `{ stored, base, draft, editing }`, as the per-tool section keeps its own.
 *
 * - `stored` is the composed Host the card last took.
 * - `base` is what the admin saw: the card's settings, whether `spec.approval`
 *   existed, and the Host's `metadata.generation`. All three come from the
 *   settings source, the response or load that last seeded the tab's
 *   `settings` write group (`view().settingsSource`). The block is the
 *   composed Host's only when that source had one, so the base never reads a
 *   block its source did not have.
 * - `draft` is the edit.
 *
 * A clean card takes new data as stored, base and draft, and keeps its live
 * draft when the new data seeds the same one; a dirty one updates `stored`
 * only, so a load never moves its base, its generation included.
 *
 * Beyond that, the base of a card in Edit moves only through this tab's own
 * writes, a "Set to Manual now" run or a per-tool save (`applyOwnWrite`), and
 * a raise-guard stop. In one render the new data is taken first, then the new
 * writes, in the order they settled. The data of that render can hold a load
 * as well as the write, and the card cannot tell the two apart, so on a card
 * in Edit it leaves the base generation alone: only the write's own rule moves
 * it. While a save of the card runs, the writes are held, each with the Host
 * it stored, and applied once the save has settled (spec section 6.9 step 3).
 *
 * The card in Edit has one notice: "changed elsewhere" for new data that
 * changed a clean card and came with no write of this tab, or the switch's
 * own notice after a switch outcome. The later of the two replaces the
 * earlier, and an edit of the draft ends either. A switch run's stored Host
 * is its own fresh read, so it carries every change another writer made
 * since the card's data: on a clean open card, the switch's notice takes the
 * place of "changed elsewhere" only when that Host changed what the card
 * showed in the highest mode alone, and in the stored policy when the run
 * created the block (B1 Ruling 37).
 */
import { useCallback, useMemo, useState } from 'react'
import type { HostResource } from '@lib/api'
import {
  type CardSettings,
  type EffectiveApproval,
  type MessagingChannel,
  approvalBlockOf,
  cardSettingDifferences,
  cardSettingsOf,
} from '@lib/approvalEffective'
import { generationOf } from '@lib/hostApprovalDisplay'
import {
  type CardPolicyChoice,
  type SettingsBase,
  type SettingsDraft,
  buildSettingsBlock,
} from '@lib/hostApprovalSave'
import { isPlainObject } from '@lib/unknownValue'
import { parseListedPeople } from './listedPeople'
import type {
  CardDraft,
  ListedPeopleState,
  ModesCard,
  ModesCardInput,
  ModesCardOwnWrite,
  ModesCardState,
} from './types'

export type { CardDraft, ModesCardState } from './types'

type Source = ModesCardInput['source']

/**
 * An own write the card has taken. `foreign` marks a switch event whose stored
 * Host brought a clean open card another writer's change (B1 Ruling 37): when
 * it is applied, "changed elsewhere" stays in place of the switch's notice.
 */
type TakenWrite = { write: ModesCardOwnWrite; foreign: boolean }

/**
 * The card's state, the source that came with its `stored`, the highest `seq`
 * of the own writes taken, and the writes taken while a save of the card runs,
 * in order. They are not merged, so a run that created the block keeps its
 * effect when a later one found Manual.
 */
type Held = {
  card: ModesCardState
  source: Source
  writeSeq: number
  heldWrites: readonly TakenWrite[]
}

/** Telegram, email, Slack and Teams: the channels whose settings the card owns. */
const MESSAGING_CHANNELS = Object.keys(cardSettingsOf(undefined).channels) as MessagingChannel[]

function hostName(host: HostResource | null): string | null {
  const name = host?.metadata?.name
  return typeof name === 'string' && name.length > 0 ? name : null
}

function sameSource(a: Source, b: Source): boolean {
  return a.blockExists === b.blockExists && a.generation === b.generation
}

/** The radio for an effective policy; null for one that is none of the three. */
function policyChoiceOf(policy: EffectiveApproval['policy']): CardPolicyChoice | null {
  if (policy === 'open') return 'channel_users'
  if (policy === 'cli_only' || policy === 'designated_approvers') return policy
  return null
}

/** The base new data gives: values, existence and generation, all from the settings source. */
function baseOf(stored: HostResource | null, source: Source): SettingsBase {
  return {
    block: source.blockExists ? approvalBlockOf(stored) : undefined,
    blockExists: source.blockExists,
    generation: source.generation,
  }
}

/** The stored list as stored, one entry per line: what Edit puts in the text area. */
function seedTextOf(block: Record<string, unknown> | undefined, channel: MessagingChannel): string {
  const channels = block?.channels
  const entry = isPlainObject(channels) ? channels[channel] : undefined
  const approvers = isPlainObject(entry) ? entry.approvers : undefined
  // A list the CRD would not store (not an array of strings) reads as no one listed.
  return Array.isArray(approvers) && approvers.every(a => typeof a === 'string')
    ? approvers.join('\n')
    : ''
}

function draftOf(base: SettingsBase): CardDraft {
  const settings = cardSettingsOf(base.block)
  const channels = {} as CardDraft['channels']
  for (const channel of MESSAGING_CHANNELS) {
    const { allowModeChange, enabled } = settings.channels[channel]
    channels[channel] = { allowModeChange, enabled, listedText: seedTextOf(base.block, channel) }
  }
  return {
    highestMode: settings.highestMode,
    policy: base.blockExists ? policyChoiceOf(settings.policy) : null,
    channels,
  }
}

function settledOn(
  stored: HostResource | null,
  source: Source,
  editing: boolean,
  editSession: number,
  switchApplied: number
): ModesCardState {
  const base = baseOf(stored, source)
  return {
    stored,
    base,
    draft: draftOf(base),
    editing,
    editSession,
    changedElsewhere: false,
    switchNotice: null,
    switchApplied,
  }
}

type ListedLists = Record<MessagingChannel, ListedPeopleState>

/**
 * Only a list the admin changed is validated, and a stored list the admin did
 * not change is sent as the base holds it (spec section 6.2). A text equal to
 * the one Edit seeded is the base list, whatever it holds (a blank or repeated
 * entry included). Any other text is validated only when its entries differ
 * from the base list as a set; its errors block Save only while "Only listed
 * people" is chosen (`saveInputOf`), and its hints never do. Under another
 * policy the list is hidden: with an error it stands for the base list, so it
 * is not saved and changes nothing the card shows, and the edit view says so.
 * The draft keeps the text, to correct when the list shows again.
 */
function listedListOf(state: ModesCardState, channel: MessagingChannel): ListedPeopleState {
  const was = cardSettingsOf(state.base.block).channels[channel].approvers
  const text = state.draft.channels[channel].listedText
  if (text === seedTextOf(state.base.block, channel)) {
    return { approvers: was, errors: [], hints: [] }
  }
  const { entries, errors, hints } = parseListedPeople(text, channel)
  const changed = JSON.stringify([...new Set(entries)].sort()) !== JSON.stringify(was)
  if (!changed) return { approvers: entries, errors: [], hints: [] }
  const hidden = state.draft.policy !== 'designated_approvers'
  return { approvers: hidden && errors.length > 0 ? was : entries, errors, hints }
}

function listedListsOf(state: ModesCardState): ListedLists {
  const lists = {} as ListedLists
  for (const channel of MESSAGING_CHANNELS) lists[channel] = listedListOf(state, channel)
  return lists
}

/** Each channel's switch, `enabled` and listed people as Save sends them. */
function draftChannelsOf(state: ModesCardState, lists: ListedLists): SettingsDraft['channels'] {
  const channels = {} as SettingsDraft['channels']
  for (const channel of MESSAGING_CHANNELS) {
    const { allowModeChange, enabled } = state.draft.channels[channel]
    channels[channel] = { allowModeChange, enabled, approvers: lists[channel].approvers }
  }
  return channels
}

/** The draft's settings on effective values; a policy not chosen reads as the base's. */
function draftSettingsOf(state: ModesCardState, lists: ListedLists): CardSettings {
  const { draft } = state
  const channels = draftChannelsOf(state, lists)
  const settings = cardSettingsOf({
    ...(draft.highestMode === 'fixed_channels_only' ? {} : { modeCeiling: draft.highestMode }),
    ...(draft.policy === null ? {} : { defaultPolicy: draft.policy }),
    channels,
  })
  return draft.policy === null
    ? { ...settings, policy: cardSettingsOf(state.base.block).policy }
    : settings
}

/**
 * Dirty: the draft differs from the base on effective values, or a policy was
 * chosen on an agent with no settings of its own (spec section 6.9, States).
 */
function isDirtyState(state: ModesCardState): boolean {
  const differences = cardSettingDifferences(
    cardSettingsOf(state.base.block),
    draftSettingsOf(state, listedListsOf(state))
  )
  return differences.length > 0 || (state.draft.policy !== null && !state.base.blockExists)
}

function saveInputOf(state: ModesCardState, lists: ListedLists): SettingsDraft | null {
  const { draft } = state
  if (draft.policy === null) return null
  // The lists show, with their errors, only under "Only listed people"; a list
  // hidden by a change of policy never blocks Save (`listedListOf`).
  if (
    draft.policy === 'designated_approvers' &&
    MESSAGING_CHANNELS.some(channel => lists[channel].errors.length > 0)
  ) {
    return null
  }
  return {
    highestMode: draft.highestMode,
    policy: draft.policy,
    channels: draftChannelsOf(state, lists),
  }
}

/**
 * The block the draft stands for (`ModesCard.draftBlock`): Save's own build
 * (`buildSettingsBlock`) on the base, so a Result line shows what saving the
 * draft gives, a malformed stored `channels` included. While no policy is
 * chosen, the block keeps the base's `defaultPolicy`, an unknown one
 * included, or has none on an agent with no settings of its own; the build
 * needs a policy, and the one it is given is taken back out.
 */
function draftBlockOf(state: ModesCardState, lists: ListedLists): Record<string, unknown> {
  const { base, draft } = state
  const block = buildSettingsBlock(base.block, base, {
    highestMode: draft.highestMode,
    policy: draft.policy ?? 'channel_users',
    channels: draftChannelsOf(state, lists),
  })
  if (draft.policy === null) {
    if (base.block !== undefined && Object.hasOwn(base.block, 'defaultPolicy')) {
      block.defaultPolicy = base.block.defaultPolicy
    } else {
      delete block.defaultPolicy
    }
  }
  return block
}

function sameDraft(a: CardDraft, b: CardDraft): boolean {
  if (a.highestMode !== b.highestMode || a.policy !== b.policy) return false
  return MESSAGING_CHANNELS.every(channel => {
    const x = a.channels[channel]
    const y = b.channels[channel]
    return (
      x.allowModeChange === y.allowModeChange &&
      x.enabled === y.enabled &&
      x.listedText === y.listedText
    )
  })
}

/**
 * New data. Another agent's data, or none, ends the edit session: a draft
 * never moves from one agent to another. A clean card takes it as stored and
 * base. When the new data seeds the same draft as the old base did, the card
 * keeps its live draft: a clean draft can differ from that seed only in list
 * text that Save would not send, such as the line the admin just started, or a
 * hidden list with an error (`listedListOf`). Otherwise
 * it takes the new draft, and says so when it is open, unless a new own write
 * created the block: that change is not from elsewhere (spec section 6.9).
 * Saying so replaces a switch notice. A dirty card updates `stored` only.
 *
 * `writes` are the own writes that are new in this render. With any, a clean
 * card in Edit keeps its base generation (see the file's comment). Data that
 * comes with a switch event is that run's stored Host. It is this tab's own
 * only where it moved what the switch moves: the highest mode, and the policy
 * a block the run created holds (`switchOnlyMoved`). Any other change in it is
 * another writer's, so the open card says "changed elsewhere", and `foreign`
 * tells the caller to keep that notice when the event is applied
 * (B1 Ruling 37).
 */
function takeData(
  held: Held,
  stored: HostResource | null,
  source: Source,
  writes: readonly ModesCardOwnWrite[]
): { held: Held; foreign: boolean } {
  const { card } = held
  const name = hostName(stored)
  if (name === null || name !== hostName(card.stored)) {
    const other = settledOn(stored, source, false, card.editSession, card.switchApplied)
    return { held: { ...held, source, card: other }, foreign: false }
  }
  if (isDirtyState(card)) {
    return { held: { ...held, source, card: { ...card, stored } }, foreign: false }
  }
  const settled = settledOn(stored, source, card.editing, card.editSession, card.switchApplied)
  const next =
    card.editing && writes.length > 0
      ? { ...settled, base: { ...settled.base, generation: card.base.generation } }
      : settled
  const { changedElsewhere, switchNotice } = card
  if (sameDraft(draftOf(card.base), next.draft)) {
    const kept = { ...next, draft: card.draft, changedElsewhere, switchNotice }
    return { held: { ...held, source, card: kept }, foreign: false }
  }
  const switchEvent = writes.find(write => write.origin === 'switch')
  const elsewhere =
    switchEvent === undefined
      ? !writes.some(write => write.created)
      : !switchOnlyMoved(draftOf(card.base), next.draft, switchEvent.created)
  if (card.editing && elsewhere) {
    return {
      held: { ...held, source, card: { ...next, changedElsewhere: true, switchNotice: null } },
      foreign: switchEvent !== undefined,
    }
  }
  return {
    held: { ...held, source, card: { ...next, changedElsewhere, switchNotice } },
    foreign: false,
  }
}

/**
 * Whether `after` differs from `before` only in what a switch run moves: the
 * highest mode, and, when the run created the block, the policy that block
 * holds (O-1).
 */
function switchOnlyMoved(before: CardDraft, after: CardDraft, created: boolean): boolean {
  return sameDraft(
    {
      ...before,
      highestMode: after.highestMode,
      policy: created ? after.policy : before.policy,
    },
    after
  )
}

/** `block` with `key` as `from` has it: its value, or no key when `from` has none. */
function withKeyOf(
  block: Record<string, unknown> | undefined,
  from: Record<string, unknown> | undefined,
  key: string
): Record<string, unknown> {
  const next = { ...block }
  if (from !== undefined && Object.hasOwn(from, key)) next[key] = from[key]
  else delete next[key]
  return next
}

/**
 * An own write of this tab on the card in Edit; a card in the read view takes
 * nothing from it. It is the only place an own write moves the card's base.
 *
 * - A write whose Host is older than the base changes nothing: the base
 *   already holds what was stored after it.
 * - A switch event (spec section 6.3 B1, D5): the base takes the stored
 *   `modeCeiling`, and the draft's highest mode becomes the stored one
 *   (Manual). The card shows the notice of its `kind` in place of any earlier
 *   one, unless the event is `foreign`: "changed elsewhere" then stays.
 *   `switchApplied` closes an open confirmation dialog, so the admin never
 *   confirms a raise the draft no longer holds.
 * - A write that created the block (spec section 6.9, "When a write of this
 *   instance creates the block"; O-1): the base takes existence and the
 *   stored `defaultPolicy` (or none), and a draft with no policy chosen takes
 *   the stored one. When another writer created the block, the base keeps "no
 *   block", so the next Save stops at the inheritance check.
 * - The generation (D3g): the base takes the write's only when the read under
 *   the write had the base generation, so nothing else changed `spec` in
 *   between. Otherwise it stays, and the next raise stops at the raise guard.
 *   An unknown generation equals none.
 *
 * Every other base setting and draft value stays.
 */
function applyOwnWrite(card: ModesCardState, { write, foreign }: TakenWrite): ModesCardState {
  if (!card.editing) return card
  const before = card.base.generation
  const after = generationOf(write.stored)
  if (before !== undefined && after !== undefined && after < before) return card
  const storedBlock = approvalBlockOf(write.stored)
  let { base, draft } = card
  if (write.origin === 'switch') {
    base = { ...base, block: withKeyOf(base.block, storedBlock, 'modeCeiling') }
    draft = { ...draft, highestMode: cardSettingsOf(storedBlock).highestMode }
  }
  if (write.created) {
    base = {
      ...base,
      block: withKeyOf(base.block, storedBlock, 'defaultPolicy'),
      blockExists: true,
    }
    if (draft.policy === null) {
      draft = { ...draft, policy: policyChoiceOf(cardSettingsOf(storedBlock).policy) }
    }
  }
  if (before !== undefined && after !== undefined && write.readGeneration === before) {
    base = { ...base, generation: after }
  }
  if (write.origin === 'tools') return { ...card, base, draft }
  return {
    ...card,
    base,
    draft,
    changedElsewhere: foreign && card.changedElsewhere,
    switchNotice: foreign ? null : write.kind,
    switchApplied: write.seq,
  }
}

/** The own writes in `input` not taken yet, in the order they settled. */
function newWritesOf(writeSeq: number, input: ModesCardInput): ModesCardOwnWrite[] {
  return [input.switchEvent, input.ownToolsWrite]
    .filter((write): write is ModesCardOwnWrite => write !== null && write.seq > writeSeq)
    .sort((a, b) => a.seq - b.seq)
}

/** The render's step: its data, then the own writes held and new, unless a save runs. */
function advance(held: Held, input: ModesCardInput): Held {
  const writes = newWritesOf(held.writeSeq, input)
  const moved = held.card.stored !== input.stored || !sameSource(held.source, input.source)
  const { held: next, foreign } = moved
    ? takeData(held, input.stored, input.source, writes)
    : { held, foreign: false }
  const taken = [
    ...held.heldWrites,
    ...writes.map(write => ({ write, foreign: foreign && write.origin === 'switch' })),
  ]
  const writeSeq = writes.at(-1)?.seq ?? held.writeSeq
  if (input.saving) return { ...next, writeSeq, heldWrites: taken }
  return { ...next, card: taken.reduce(applyOwnWrite, next.card), writeSeq, heldWrites: [] }
}

/** An edit of the draft, while in Edit; it ends the card's notice, either kind. */
function withDraft(held: Held, change: (draft: CardDraft) => CardDraft): Held {
  if (!held.card.editing) return held
  return {
    ...held,
    card: {
      ...held.card,
      draft: change(held.card.draft),
      changedElsewhere: false,
      switchNotice: null,
    },
  }
}

function withChannel(
  draft: CardDraft,
  channel: MessagingChannel,
  change: Partial<CardDraft['channels'][MessagingChannel]>
): CardDraft {
  return {
    ...draft,
    channels: { ...draft.channels, [channel]: { ...draft.channels[channel], ...change } },
  }
}

/**
 * The Modes and channels card's state. New input is taken while rendering, so
 * no frame shows the old data with the new input.
 */
export function useModesCard(input: ModesCardInput): ModesCard {
  const { stored, source, saving, switchEvent, ownToolsWrite } = input
  const [held, setHeld] = useState<Held>(() => ({
    card: settledOn(stored, source, false, 0, 0),
    source,
    // A write the card mounts with is not new.
    writeSeq: Math.max(switchEvent?.seq ?? 0, ownToolsWrite?.seq ?? 0),
    heldWrites: [],
  }))
  if (
    held.card.stored !== stored ||
    !sameSource(held.source, source) ||
    newWritesOf(held.writeSeq, input).length > 0 ||
    (held.heldWrites.length > 0 && !saving)
  ) {
    setHeld(previous => advance(previous, { stored, source, saving, switchEvent, ownToolsWrite }))
  }

  const edit = useCallback(() => {
    setHeld(previous => ({
      ...previous,
      card: settledOn(
        previous.card.stored,
        previous.source,
        true,
        previous.card.editSession + 1,
        previous.card.switchApplied
      ),
    }))
  }, [])

  const cancel = useCallback(() => {
    setHeld(previous =>
      previous.card.editing
        ? {
            ...previous,
            card: settledOn(
              previous.card.stored,
              previous.source,
              false,
              previous.card.editSession,
              previous.card.switchApplied
            ),
          }
        : previous
    )
  }, [])

  const close = useCallback((editSession: number) => {
    setHeld(previous =>
      previous.card.editing && previous.card.editSession === editSession
        ? {
            ...previous,
            card: settledOn(
              previous.card.stored,
              previous.source,
              false,
              editSession,
              previous.card.switchApplied
            ),
          }
        : previous
    )
  }, [])

  const setHighestMode = useCallback((mode: CardDraft['highestMode']) => {
    setHeld(previous => withDraft(previous, draft => ({ ...draft, highestMode: mode })))
  }, [])

  const setPolicy = useCallback((policy: CardPolicyChoice) => {
    setHeld(previous => withDraft(previous, draft => ({ ...draft, policy })))
  }, [])

  const setSwitch = useCallback((channel: MessagingChannel, on: boolean) => {
    setHeld(previous =>
      withDraft(previous, draft => withChannel(draft, channel, { allowModeChange: on }))
    )
  }, [])

  const setListedText = useCallback((channel: MessagingChannel, text: string) => {
    setHeld(previous =>
      withDraft(previous, draft => withChannel(draft, channel, { listedText: text }))
    )
  }, [])

  /** "Unblock" removes `enabled: false` from the draft; nothing else sets it (spec section 6.2). */
  const unblock = useCallback((channel: MessagingChannel) => {
    setHeld(previous =>
      withDraft(previous, draft => withChannel(draft, channel, { enabled: true }))
    )
  }, [])

  /** The raise guard stopped a save (spec section 6.9 step 6): the base takes that read's generation. */
  const applyGuardStop = useCallback((generation: number) => {
    setHeld(previous => {
      const { card } = previous
      return card.editing
        ? { ...previous, card: { ...card, base: { ...card.base, generation } } }
        : previous
    })
  }, [])

  const listed = useMemo(() => listedListsOf(held.card), [held.card])
  const isDirty = useMemo(() => isDirtyState(held.card), [held.card])
  const saveInput = useMemo(() => saveInputOf(held.card, listed), [held.card, listed])
  const draftBlock = useMemo(() => draftBlockOf(held.card, listed), [held.card, listed])

  return {
    state: held.card,
    isDirty,
    saveInput,
    listed,
    draftBlock,
    edit,
    cancel,
    close,
    setHighestMode,
    setPolicy,
    setSwitch,
    setListedText,
    unblock,
    applyGuardStop,
  }
}
