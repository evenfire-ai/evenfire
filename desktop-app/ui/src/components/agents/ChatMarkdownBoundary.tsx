import { type ReactNode, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { MarkdownFailureBoundary } from '@components/MarkdownFailureBoundary'
import { type ChatBodyFailureOwner, type ChatBodyReceipt } from '../../lib/chatBodyFailure'

const noSubscribe = () => () => {}
const noSnapshot = () => 0

/** Retain only a committed failure for this exact message and accepted source. */
export function ChatMarkdownBoundary({
  owner,
  messageId,
  source,
  children,
}: {
  owner?: ChatBodyFailureOwner
  messageId: string
  source: string
  children: ReactNode
}) {
  useSyncExternalStore(
    owner?.subscribe ?? noSubscribe,
    owner?.getSnapshot ?? noSnapshot,
    owner?.getSnapshot ?? noSnapshot
  )
  const candidate = useMemo(
    () => ({
      receipt: owner?.current(messageId, source)?.receipt ?? Object.freeze({ messageId, source }),
      previous: owner?.capture(messageId) ?? null,
    }),
    [owner, messageId, source]
  )
  const { receipt, previous } = candidate
  const existing = owner?.current(messageId, source)
  const pending = useRef<ChatBodyReceipt | null>(null)
  useLayoutEffect(() => {
    if (!owner || !owner.commit(receipt, previous)) return
    if (pending.current === receipt) {
      owner.fail(receipt)
      pending.current = null
    }
  }, [owner, receipt, previous])
  return (
    <MarkdownFailureBoundary
      revision={source}
      canShowFailure={() => Boolean(owner?.mayPresent(receipt, previous))}
      presentation={
        owner
          ? {
              receipt,
              failed: existing?.receipt === receipt && existing.failed,
              onFailure: current => {
                if (current !== receipt) return
                if (!owner.fail(receipt)) pending.current = receipt
              },
            }
          : undefined
      }
    >
      {children}
    </MarkdownFailureBoundary>
  )
}
