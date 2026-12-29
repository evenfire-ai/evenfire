/**
 * Classifies how channel-reader handled one Telegram provider message, from
 * the channel-reader pod's logs. Kept free of kubectl and Playwright so the
 * matcher can be unit-tested against the lines channel-reader really writes.
 */
export function classifyTelegramAuthorizationSignal(
  logs: string,
  params: {
    providerUserId: string
    providerChannelId: string
    messageId: number
  }
): string {
  const providerEventId = `telegram:${params.providerChannelId}:${params.messageId}`
  const providerEventMarker = `[Main]   Provider Event: ${providerEventId}`
  const providerEventOffset = logs.lastIndexOf(providerEventMarker)
  if (providerEventOffset >= 0) {
    const controlPlaneDenial =
      `[Main] Ignoring unauthorized telegram message from ${params.providerUserId} ` +
      `in ${params.providerChannelId}`
    return logs.slice(providerEventOffset).includes(controlPlaneDenial)
      ? `control-plane-denied:${providerEventId}`
      : `control-plane-pending:${providerEventId}`
  }

  // The adapter refuses a sender outside the chat's allow-list with one JSON
  // line (channel-reader telegramOperationalMessage.ts, `telegram_sender_refused`,
  // written with JSON.stringify, so keys carry no spaces). Every other adapter
  // refusal (for example a chat type mismatch, a missing provider target or a
  // bot sender) is a `[Telegram] Ignoring message …` text line that names the chat.
  const senderRefusal = [
    '"msg":"telegram_sender_refused"',
    `"chatId":${JSON.stringify(params.providerChannelId)}`,
    `"senderId":${JSON.stringify(params.providerUserId)}`,
  ]
  const adapterDenial = logs
    .split('\n')
    .find(
      line =>
        senderRefusal.every(fragment => line.includes(fragment)) ||
        (line.includes('[Telegram] Ignoring message') && line.includes(params.providerChannelId))
    )
  return adapterDenial
    ? `adapter-denied:${params.providerChannelId}:${params.providerUserId}`
    : 'pending'
}
