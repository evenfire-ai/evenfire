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
 * After Edit the base moves only through this instance's own writes: a switch
 * outcome, a block-creating write, a raise-guard stop, and a per-tool save
 * answered by its PUT. In one render the new data is taken first, then the
 * rule for a block-creating write, which changes only a card still dirty;
 * the card applies a switch outcome and a per-tool save after both
 * (`applySwitchOutcome`, `applyOwnToolsWrite`). While a save of the card
 * runs, a block-creating write is held with the Host it stored, and its rule
 * applies once the save has settled (spec section 6.9 step 3).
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
  ModesCardState,
  ModesCardSwitchEvent,
} from './types'

export type { CardDraft, ModesCardState } from './types'

type Source = ModesCardInput['source']

/**
 * What the rule for a block-creating write reads: the Host the card took with
 * that write, and its settings source's generation.
 */
type CreationData = { stored: HostResource | null; generation: number | undefined }

/**
 * The card's state, the source that came with its `stored`, the block
 * creations taken, the number of the last switch event seen, and whether that
 * event's stored Host brought a clean open card another writer's change
 * (B1 Ruling 37): its outcome then leaves "changed elsewhere" in place.
 * One flag is enough for the switch events ModesCard holds during a save,
 * because none of them can set it: `takeData` sets it only on a clean card,
 * and a card is never clean while its save runs. Save needs a change, the
 * card's inputs are disabled while it saves, and the base settings the dirty
 * check compares do not change until the save settles (block-creating writes
 * and switch outcomes are held until then; a per-tool save moves only the
 * base generation). An event that can set the flag is applied in the render
 * that brings it, alone.
 * `heldCreation` is a block-creating write that came while a save of the
 * card ran, with its data; its rule waits for the save to settle.
 */
type Held = {
  card: ModesCardState
  source: Source
  creations: number
  switchSeq: number
  switchForeign: boolean
  heldCreation: CreationData | null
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
  editSession: number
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
  }
}

type ListedLists = Record<MessagingChannel, ListedPeopleState>

/**
 * Only a list the admin changed is validated, and a stored list the admin did
 * not change is sent as the base holds it (spec section 6.2). A text equal to
 * the one Edit seeded is the base list, whatever it holds (a blank or repeated
 * entry included). Any other text is validated only when its entries differ
 * from the base list as a set; its errors block Save only while "Only listed
 * people" is chosen (`saveInputOf`), and its hints never do.
 */
function listedListOf(state: ModesCardState, channel: MessagingChannel): ListedPeopleState {
  const was = cardSettingsOf(state.base.block).channels[channel].approvers
  const text = state.draft.channels[channel].listedText
  if (text === seedTextOf(state.base.block, channel)) {
    return { approvers: was, errors: [], hints: [] }
  }
  const { entries, errors, hints } = parseListedPeople(text, channel)
  const changed = JSON.stringify([...new Set(entries)].sort()) !== JSON.stringify(was)
  return changed
    ? { approvers: entries, errors, hints }
    : { approvers: entries, errors: [], hints: [] }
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
  // hidden by a change of policy is saved as it is (spec section 6.2).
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
 * keeps its live draft: a clean draft can differ from that seed only in text
 * that changes no entry, such as the line the admin just started. Otherwise
 * it takes the new draft, and says so when it is open, unless the data comes
 * with a write of this instance (`ownWrite`): that change is not from
 * elsewhere (spec section 6.9). Saying so replaces a switch notice. A dirty
 * card updates `stored` only.
 *
 * Data that comes with a switch event (`switchEvent`) is that run's stored
 * Host. It is this tab's own only where it moved what the switch moves: the
 * highest mode, and the policy a block the run created holds
 * (`switchOnlyMoved`). Any other change in it is another writer's, so the
 * open card says "changed elsewhere", and the event's outcome keeps that
 * notice (`switchForeign`; B1 Ruling 37).
 */
function takeData(
  held: Held,
  stored: HostResource | null,
  source: Source,
  ownWrite: boolean,
  switchEvent: ModesCardSwitchEvent | null
): Held {
  const { card } = held
  const name = hostName(stored)
  if (name === null || name !== hostName(card.stored)) {
    return { ...held, source, card: settledOn(stored, source, false, card.editSession) }
  }
  if (isDirtyState(card)) return { ...held, source, card: { ...card, stored } }
  const next = settledOn(stored, source, card.editing, card.editSession)
  if (sameDraft(draftOf(card.base), next.draft)) {
    return {
      ...held,
      source,
      card: {
        ...next,
        draft: card.draft,
        changedElsewhere: card.changedElsewhere,
        switchNotice: card.switchNotice,
      },
    }
  }
  const elsewhere =
    switchEvent === null
      ? !ownWrite
      : !switchOnlyMoved(draftOf(card.base), next.draft, switchEvent.created)
  if (card.editing && elsewhere) {
    return {
      ...held,
      source,
      card: { ...next, changedElsewhere: true, switchNotice: null },
      switchForeign: switchEvent !== null,
    }
  }
  return {
    ...held,
    source,
    card: { ...next, changedElsewhere: card.changedElsewhere, switchNotice: card.switchNotice },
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

/**
 * A write of this instance created the block (spec section 6.9, "When a write
 * of this instance creates the block"; owner decision O-1). `from` is the data
 * that came with the write: the render that brings the counter usually brings
 * the write's stored Host as `stored` and `source`. In the display state's
 * late-answer window it brings a newer load instead: the write's answer was
 * older than the load already shown, which found no block. A dirty card then
 * still takes existence from this write while its source has no block, so its
 * next Save stops at the inheritance check and writes nothing (spec section
 * 6.9 step 3).
 * A card that is still dirty after taking that data moves three things in its
 * base: existence, the generation, and `defaultPolicy` (the stored one, or
 * none). Every other base setting stays. The draft keeps every value, except
 * that a policy not chosen takes the stored one.
 */
function takeOwnBlockCreation(held: Held, from: CreationData): Held {
  const { card } = held
  if (!isDirtyState(card)) return held
  const storedBlock = approvalBlockOf(from.stored)
  const block: Record<string, unknown> = { ...(card.base.block ?? {}) }
  if (
    storedBlock !== undefined &&
    Object.prototype.hasOwnProperty.call(storedBlock, 'defaultPolicy')
  ) {
    block.defaultPolicy = storedBlock.defaultPolicy
  } else {
    delete block.defaultPolicy
  }
  const draft =
    card.draft.policy === null
      ? { ...card.draft, policy: policyChoiceOf(cardSettingsOf(storedBlock).policy) }
      : card.draft
  return {
    ...held,
    card: {
      ...card,
      base: { block, blockExists: true, generation: from.generation },
      draft,
    },
  }
}

/**
 * The rule for a block-creating write, or for one held while a save ran, once
 * no save of the card runs (spec section 6.9 step 3). A write that comes while
 * a save runs is held with its data, in place of an earlier one: every
 * block-creating write leaves the block existing, and the later one's Host is
 * the newer of this tab's own writes.
 */
function takeCreations(held: Held, ownWrite: boolean, saving: boolean): Held {
  const from: CreationData | null = ownWrite
    ? { stored: held.card.stored, generation: held.source.generation }
    : held.heldCreation
  if (from === null) return held
  if (saving) return { ...held, heldCreation: from }
  return takeOwnBlockCreation({ ...held, heldCreation: null }, from)
}

function advance(held: Held, input: ModesCardInput): Held {
  // A counter that moved says this render's data comes with this tab's own
  // block-creating write.
  const ownWrite = input.ownBlockCreations > held.creations
  // A switch event not seen yet comes in the render that brings its stored
  // Host as new data; its outcome is applied after this (`applySwitchOutcome`).
  const switchEvent =
    input.switchEvent !== null && input.switchEvent.seq !== held.switchSeq
      ? input.switchEvent
      : null
  let next =
    switchEvent === null ? held : { ...held, switchSeq: switchEvent.seq, switchForeign: false }
  if (held.card.stored !== input.stored || !sameSource(held.source, input.source)) {
    next = takeData(next, input.stored, input.source, ownWrite, switchEvent)
  }
  next = takeCreations(next, ownWrite, input.saving)
  return next.creations === input.ownBlockCreations
    ? next
    : { ...next, creations: input.ownBlockCreations }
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

/** Sets `key` of `block` to `from`'s, or removes it when `from` has none. */
function copyKey(
  block: Record<string, unknown>,
  from: Record<string, unknown> | undefined,
  key: string
): void {
  if (from !== undefined && Object.prototype.hasOwnProperty.call(from, key)) {
    block[key] = from[key]
  } else {
    delete block[key]
  }
}

/** A change of the base while in Edit (the outcomes of this instance's own writes). */
function withBase(held: Held, change: (card: ModesCardState) => ModesCardState): Held {
  return held.card.editing ? { ...held, card: change(held.card) } : held
}

/**
 * The Modes and channels card's state. New input is taken while rendering, so
 * no frame shows the old data with the new input.
 */
export function useModesCard(input: ModesCardInput): ModesCard {
  const { stored, source, ownBlockCreations, saving, switchEvent } = input
  const [held, setHeld] = useState<Held>(() => ({
    card: settledOn(stored, source, false, 0),
    source,
    creations: ownBlockCreations,
    // An event the card mounts with is not new.
    switchSeq: switchEvent?.seq ?? 0,
    switchForeign: false,
    heldCreation: null,
  }))
  if (
    held.card.stored !== stored ||
    !sameSource(held.source, source) ||
    held.creations !== ownBlockCreations ||
    (switchEvent !== null && switchEvent.seq !== held.switchSeq) ||
    (held.heldCreation !== null && !saving)
  ) {
    setHeld(previous =>
      advance(previous, { stored, source, ownBlockCreations, saving, switchEvent })
    )
  }

  const edit = useCallback(() => {
    setHeld(previous => ({
      ...previous,
      card: settledOn(previous.card.stored, previous.source, true, previous.card.editSession + 1),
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
              previous.card.editSession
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
            card: settledOn(previous.card.stored, previous.source, false, editSession),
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

  /**
   * A switch outcome of this instance, success or "Already Manual" (spec
   * section 6.3 B1, D5), while in Edit: the base takes the outcome's
   * `modeCeiling` and generation, and the draft's highest mode becomes the
   * outcome's (Manual). When this run created the block, the base takes the
   * block's existence and the outcome's `defaultPolicy` (none), and a draft
   * with no policy chosen takes the stored one, "Everyone" (spec section 6.9,
   * "When a write of this instance creates the block"; O-1). When another
   * writer created the block, the base keeps "no block", so the next Save
   * stops at the inheritance check. Every other base setting and draft value
   * stays. The card shows the notice of `kind` in place of any earlier one,
   * unless the run's stored Host brought another writer's change to the clean
   * card (`switchForeign`, B1 Ruling 37): "changed elsewhere" then stays, and the
   * switch's notice does not show.
   */
  const applySwitchOutcome = useCallback(
    (outcome: HostResource, created: boolean, kind: 'saved' | 'already') => {
      setHeld(previous =>
        withBase({ ...previous, switchForeign: false }, card => {
          const foreign = previous.switchForeign
          const outcomeBlock = approvalBlockOf(outcome)
          const block: Record<string, unknown> = { ...(card.base.block ?? {}) }
          copyKey(block, outcomeBlock, 'modeCeiling')
          if (created) copyKey(block, outcomeBlock, 'defaultPolicy')
          const policy =
            created && card.draft.policy === null
              ? policyChoiceOf(cardSettingsOf(outcomeBlock).policy)
              : card.draft.policy
          return {
            ...card,
            base: {
              block,
              blockExists: created ? true : card.base.blockExists,
              generation: generationOf(outcome),
            },
            draft: {
              ...card.draft,
              highestMode: cardSettingsOf(outcomeBlock).highestMode,
              policy,
            },
            changedElsewhere: foreign && card.changedElsewhere,
            switchNotice: foreign ? null : kind,
          }
        })
      )
    },
    []
  )

  /**
   * This instance's per-tool save, answered by its PUT (spec section 6.9, card
   * state; D3g): when the save's own fresh read had the base generation,
   * nothing else changed `spec` since the base, so the base generation becomes
   * the answer's. Otherwise it stays. A save decided by a re-read passes no
   * read generation, and two unknown generations are not equal ones.
   */
  const applyOwnToolsWrite = useCallback(
    (readGeneration: number | undefined, generation: number | undefined) => {
      setHeld(previous =>
        typeof readGeneration === 'number' &&
        typeof generation === 'number' &&
        readGeneration === previous.card.base.generation
          ? {
              ...previous,
              card: { ...previous.card, base: { ...previous.card.base, generation } },
            }
          : previous
      )
    },
    []
  )

  /** The raise guard stopped a save (spec section 6.9 step 6): the base takes that read's generation. */
  const applyGuardStop = useCallback((generation: number) => {
    setHeld(previous =>
      withBase(previous, card => ({ ...card, base: { ...card.base, generation } }))
    )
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
    applySwitchOutcome,
    applyOwnToolsWrite,
    applyGuardStop,
  }
}
