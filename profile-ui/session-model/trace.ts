import type { World } from './world'

/** A run as text, in the order things happened. */
export function trace(w: World): string {
  const lines: [number, string][] = []
  const tab = (t: { slot: number; generation: number }) => `${t.slot}.${t.generation}`
  for (const op of w.ops) {
    lines.push([op.seq, `${tab(op.tab)} CLICK ${op.kind} op${op.id} as ${op.user?.id ?? 'nobody'}`])
    if (op.outcomeSeq) {
      lines.push([op.outcomeSeq, `${tab(op.tab)}   op${op.id} -> ${JSON.stringify(op.outcome)}`])
    }
  }
  for (const r of w.requests) {
    const at = `${Math.round(r.mono / 100) / 10}s`
    const how = `${r.locked ? 'lock' : 'free'} ${r.inTurn ? 'turn' : 'page'} ${at}`
    lines.push([
      r.seq,
      `${tab(r.tab)}   #${r.id} ${r.method} ${r.path} [${r.cookie?.name ?? '-'}] ${how}`,
    ])
    if (r.arrivedSeq) lines.push([r.arrivedSeq, `      #${r.id} at the server`])
    if (r.landedSeq)
      lines.push([r.landedSeq, `      #${r.id} answered ${r.status} ${r.dead ?? ''}`])
  }
  for (const x of w.writes) {
    lines.push([
      x.seq,
      `      COOKIE ${x.before?.name ?? '-'} -> ${x.after?.name ?? '-'} (${x.source})`,
    ])
  }
  for (const e of w.seen) {
    const what =
      e.type === 'server'
        ? `SERVER ${e.event.type} ${e.event.sid}`
        : `${tab(e.tab)} ${e.type}${e.type === 'ended' ? ` with ${e.alive?.id ?? 'nobody'} alive` : ''}`
    lines.push([e.seq, `      ${what}`])
  }
  return lines
    .sort((a, b) => a[0] - b[0])
    .map(([n, text]) => `${String(n).padStart(4)} ${text}`)
    .join('\n')
}
