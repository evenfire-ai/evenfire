import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { Alert, Button, Select, Space, theme as antdTheme } from 'antd'
import type { HostModelOption } from '@hooks/useChatStore'
import { useHostModels } from '@hooks/useHostModels'
import { isBrokerBackedProvider } from '@lib/hostModelSelectionStore'

export interface ModelSelectorProps {
  /** The agent IS the hostRef for desktop chats (mirrors ContextWindowIndicator). */
  agentRef: string
  chatId: string
  /**
   * Which way the popover expands. `'down'` (default) anchors it below the chip
   * for the top indicators row; `'up'` anchors it above the chip for the
   * composer, where the chip sits at the bottom of the window and a downward
   * menu would clip off-screen.
   */
  placement?: 'down' | 'up'
}

/** How long the "applies to your next message" confirmation badge stays up. */
const APPLIED_BADGE_MS = 4000

/**
 * Defensive label for a broker-backed host with no model to name. control-api
 * rejects an empty `spec.model.name`, but a Host written directly (kubectl,
 * GitOps) with `name: ""` still reports `''` as its default; the chip then
 * shows a prompt instead of a blank. A Host with no `spec.model.name` at all
 * reports the literal `'unknown'`, which the chip shows as-is: that Host
 * cannot run turns either.
 */
const SELECT_MODEL_LABEL = 'Select model'

function isOfferedForNewPick(option: HostModelOption, sessionModel: string | null): boolean {
  const isCurrent = Boolean(sessionModel) && option.name === sessionModel
  if (isCurrent) return true
  return !option.stale && !option.disabled
}

/** Human label for a model: operator `displayName` if set, else the raw name. */
function modelLabel(name: string, options: HostModelOption[]): string {
  const match = options.find(option => option.name === name)
  return match?.displayName?.trim() || name
}

/**
 * Per-session model selector for the chat indicators row (R2), sat next to the
 * agent title and context-window chip. Shows the store's effective model
 * (a pending pick, else the session selection, else the last model a write
 * or send confirmed, else `hostDefault`, for broker-backed hosts too) and, on
 * click, a popover listing the allowed models.
 * Stale/disabled catalog rows stay hidden from new picks unless they are the
 * saved session selection. Choosing one applies it to the NEXT task
 * ("applies to your next message" — R2.5).
 *
 * Visibility / degraded rules:
 *   - Hidden entirely until the model list loads and when the host predates the
 *     endpoint (`data` null/undefined) — no noisy error (R2.6).
 *   - A FAILED fetch (`state === 'error'`, #654 M7) is different: nothing is
 *     known, so the chip stays visible as a retry affordance rather than
 *     silently leaving the composer without a capability verdict.
 *   - `degraded` (allowlist ConfigMap unavailable, R3.5): the chip is disabled
 *     and shows only the host default with an explanatory tooltip.
 *   - `sessionModelBlocked` (R2.2): a warning notice tells the user their prior
 *     model fell out of the allowlist and the default is in use.
 *   - A `model_not_allowed` rejection (R2, 403): inline error, selection unchanged.
 */
export function ModelSelector({ agentRef, chatId, placement = 'down' }: ModelSelectorProps) {
  const { token } = antdTheme.useToken()
  const {
    data,
    saving,
    error,
    selectModel,
    clearError,
    refresh,
    effectiveModel,
    pending,
    conflicted,
    imageInput,
    state,
    loadError,
  } = useHostModels(agentRef, chatId)
  const [open, setOpen] = useState(false)
  const [applied, setApplied] = useState(false)

  // Reset transient popover UI when the chat/agent changes — the hook is mounted
  // un-keyed, so without this a lingering "applies to your next message" badge or
  // an open popover from the previous chat would carry over after a switch.
  useEffect(() => {
    setOpen(false)
    setApplied(false)
  }, [agentRef, chatId])

  // Auto-dismiss the confirmation badge.
  useEffect(() => {
    if (!applied) return
    const timeoutId = window.setTimeout(() => setApplied(false), APPLIED_BADGE_MS)
    return () => window.clearTimeout(timeoutId)
  }, [applied])

  const effectiveLabel = useMemo(() => {
    if (!data) return ''
    if (!effectiveModel && isBrokerBackedProvider(data.provider)) return SELECT_MODEL_LABEL
    return modelLabel(effectiveModel, data.models)
  }, [data, effectiveModel])
  const offeredModels = useMemo(
    () =>
      data ? data.models.filter(option => isOfferedForNewPick(option, data.sessionModel)) : [],
    [data]
  )
  // `title` alone is not announced by screen readers, so the image hint is also
  // exposed through aria-describedby.
  const imageHintId = useId()
  const imageHint =
    imageInput.state === 'supported'
      ? undefined
      : imageInput.state === 'unsupported'
        ? 'This model cannot receive images.'
        : 'Image input is not verified for this model yet.'

  const handleSelect = useCallback(
    async (model: string) => {
      setOpen(false)
      if (model === effectiveModel) return
      const ok = await selectModel(model)
      if (ok) setApplied(true)
    },
    [effectiveModel, selectModel]
  )

  // Placement modifier: the composer anchors the chip at the bottom of the
  // window, so the popover must expand upward instead of downward.
  const rootClassName = `model-selector${placement === 'up' ? ' model-selector--up' : ''}`
  // Caret points toward where the menu will appear: for a downward menu it
  // points down when closed / up when open; for an upward menu it's inverted.
  const caretPointsUp = placement === 'up' ? !open : open
  const caretPath = caretPointsUp ? 'm4.5 10 3.5-3.5L11.5 10' : 'm4.5 6 3.5 3.5L11.5 6'

  // #654 M7 — a failed fetch is not "this host has no models". Offer a retry
  // instead of hiding, so the user is not left with a silently capability-less
  // composer and no way to recover.
  if (!data && state === 'error') {
    return (
      <div className={rootClassName}>
        <Button
          aria-label="Models unavailable — retry loading the model list"
          title={loadError ?? 'The model list could not be loaded. Retry.'}
          onClick={() => void refresh()}
          size="small"
          type="text"
        >
          Models unavailable
        </Button>
      </div>
    )
  }

  // Hidden until we have a model list to show (undefined = loading first fetch,
  // null = the host predates the model endpoint). No flashing empty chip.
  if (!data) return null

  // Degraded: the allowlist is unavailable, so only the host default is usable.
  // Render a static, non-interactive chip with an explanatory tooltip.
  if (data.degraded) {
    return (
      <div
        className={rootClassName}
        data-testid={`model-selector-${placement}`}
        data-host-ref={agentRef}
        data-provider={data.provider}
        data-model={effectiveModel}
      >
        <span
          className="model-selector-chip model-selector-chip--disabled"
          aria-label={`Model ${effectiveLabel} (selection unavailable)`}
          title="Model selection is unavailable right now — using the host default."
        >
          {effectiveLabel}
        </span>
      </div>
    )
  }

  return (
    <div
      className={rootClassName}
      data-testid={`model-selector-${placement}`}
      data-host-ref={agentRef}
      data-provider={data.provider}
      data-model={effectiveModel}
    >
      <Select
        allowClear={false}
        className="model-selector-chip"
        aria-label={`Model — ${effectiveLabel}`}
        data-testid="selected-chat-model"
        aria-describedby={imageHint ? imageHintId : undefined}
        value={effectiveModel || undefined}
        placeholder={SELECT_MODEL_LABEL}
        status={error ? 'error' : data.sessionModelBlocked ? 'warning' : undefined}
        disabled={saving}
        options={[
          ...(effectiveModel && !offeredModels.some(option => option.name === effectiveModel)
            ? [{ value: effectiveModel, label: effectiveLabel, disabled: true }]
            : []),
          ...offeredModels.map(option => ({
            value: option.name,
            label: option.displayName?.trim() || option.name,
            disabled: saving,
          })),
        ]}
        labelRender={({ label, value }) =>
          label || modelLabel(String(value), data.models) || effectiveLabel
        }
        showSearch={false}
        open={open}
        placement={placement === 'up' ? 'topLeft' : 'bottomLeft'}
        onOpenChange={nextOpen => {
          if (nextOpen && !open) {
            clearError()
            void refresh()
          }
          setOpen(nextOpen)
        }}
        onChange={model => void handleSelect(model)}
        onClear={undefined}
        popupRender={menu => (
          <div className="model-selector-popup-content">
            <Space orientation="vertical" size={4}>
              {data.sessionModelBlocked ? (
                <Alert
                  message={
                    <>
                      Your previous model <strong>{data.sessionModelBlocked}</strong> is no longer
                      allowed — using the default.
                    </>
                  }
                  type="warning"
                />
              ) : null}
              {conflicted ? (
                <Alert
                  message="This chat’s model changed elsewhere — re-checking the current selection."
                  type="warning"
                />
              ) : null}
              {error ? <Alert title={error} type="error" /> : null}
            </Space>
            {menu}
            {offeredModels.length === 0 ? (
              <span className="model-selector-notice">No models are available for this agent.</span>
            ) : null}
          </div>
        )}
        styles={{ popup: { root: { zIndex: token.zIndexPopupBase + 100 } } }}
        getPopupContainer={() => document.body}
        optionRender={option => (
          <span data-testid={`model-option-${String(option.value)}`}>{option.label}</span>
        )}
        title={imageHint}
      />
      {imageHint && (
        <span id={imageHintId} className="visually-hidden">
          {imageHint}
        </span>
      )}

      {(applied || pending) && (
        <span className="model-selector-applied" role="status" aria-live="polite">
          Applies to your next message
        </span>
      )}
    </div>
  )
}
