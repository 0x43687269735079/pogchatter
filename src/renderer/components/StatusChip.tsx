import { type ReactElement, type ReactNode, useEffect, useState } from 'react'
import type { SourceStatus } from '@shared/model'
import { formatCountdown, formatUptime } from '@renderer/format'

const LABEL: Record<SourceStatus['state'], string> = {
  offline: 'OFFLINE',
  connecting: 'CONNECTING…',
  connected: 'CONNECTED',
  waiting: 'WAITING ROOM',
  live: 'LIVE',
  ended: 'ENDED',
  replay: 'REPLAY',
  error: 'ERROR'
}

function indicator(state: SourceStatus['state']): ReactNode {
  switch (state) {
    case 'connecting':
      return <span className="sp" />
    case 'waiting':
      return <span className="led blink" />
    case 'offline':
      return <span>○</span>
    case 'ended':
      return <span>■</span>
    case 'replay':
      return <span>▷</span>
    case 'error':
      return <span>▲</span>
    default:
      return <span className="led" />
  }
}

/**
 * The live chip's text (viewers, uptime) and its tooltip (every known detail, one per line).
 * Fields the platform didn't give are left out.
 */
export function liveDetails(
  status: Extract<SourceStatus, { state: 'live' }>,
  now: number
): { meta: string | undefined; tooltip: string | undefined } {
  const uptime = status.startedAt === undefined ? undefined : formatUptime(now - status.startedAt)
  const viewers = status.viewers?.toLocaleString()
  const short = [viewers, uptime].filter((part) => part !== undefined)
  const lines = [
    status.title,
    status.category,
    viewers === undefined ? undefined : `${viewers} watching`,
    uptime === undefined ? undefined : `live for ${uptime}`,
    status.likes === undefined ? undefined : `${status.likes.toLocaleString()} likes`
  ].filter((line) => line !== undefined)
  return {
    meta: short.length > 0 ? short.join(' · ') : undefined,
    tooltip: lines.length > 0 ? lines.join('\n') : undefined
  }
}

/**
 * Status chip covering the whole SourceStatus lifecycle: a waiting-room countdown (ticking each
 * second), and live viewers and uptime (ticking each minute) with the stream's details on hover.
 */
export function StatusChip({ status }: { status: SourceStatus }): ReactElement {
  const scheduledStart = status.state === 'waiting' ? status.scheduledStart : undefined
  const startedAt = status.state === 'live' ? status.startedAt : undefined
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (scheduledStart === undefined && startedAt === undefined) {
      return undefined
    }
    setNow(Date.now())
    const timer = setInterval(
      () => {
        setNow(Date.now())
      },
      scheduledStart !== undefined ? 1000 : 60_000
    )
    return () => {
      clearInterval(timer)
    }
  }, [scheduledStart, startedAt])

  let meta: string | undefined
  let tooltip: string | undefined
  if (status.state === 'live') {
    const live = liveDetails(status, now)
    meta = live.meta
    tooltip = live.tooltip
  } else if (status.state === 'waiting' && status.scheduledStart !== undefined) {
    meta = formatCountdown(status.scheduledStart - now)
  } else if (status.state === 'error') {
    meta = status.message
  }
  const degraded =
    (status.state === 'waiting' || status.state === 'live') && status.degraded === true

  return (
    <span className={`pc-stat ml s-${status.state}`} title={tooltip}>
      {indicator(status.state)}
      {LABEL[status.state]}
      {meta !== undefined ? (
        <span className="vw" title={tooltip ?? meta}>
          · {meta}
        </span>
      ) : null}
      {degraded ? (
        <span
          className="vw"
          title="YouTube changed a chat response shape; some messages may be missing until the app's parsers are updated"
        >
          · ⚠ DEGRADED
        </span>
      ) : null}
    </span>
  )
}
