import type { ReactElement } from 'react'
import { MessageRow } from '@renderer/components/MessageRow'
import type { HistoryGroup } from '@renderer/userHistoryView'
import type { HistoryScopeKind, UserHistory } from '@renderer/useUserHistory'

/** "May 3, 2026" — a logged stream's day, in the reader's locale. */
function streamDay(group: HistoryGroup): string {
  const at = group.stream.startedAt ?? group.rows[0]?.timestamp
  return at === undefined
    ? ''
    : new Date(at).toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric'
      })
}

const SCOPE_LABEL: Record<HistoryScopeKind, string> = {
  channel: 'this chat',
  all: 'all chats'
}

const SCOPE_TITLE: Record<HistoryScopeKind, string> = {
  channel: 'Search the chat logs on this computer for this account’s messages in this chat',
  all: 'Search the chat logs on this computer for this account’s messages in every logged chat'
}

/**
 * The user card's controls for the chat-log search: one button per scope — this chat (the default)
 * or every logged chat of the platform — that loads or reloads it, a cancel while one runs, the
 * progress, and one line on what it found (named by scope) or why it failed.
 */
export function UserHistoryControls({
  history,
  status,
  disabledReason
}: {
  history: UserHistory
  /** The finished search's summary line (see `historyStatus`). */
  status: string | undefined
  /** Why the logs can't be searched for this chatter (the buttons are off); undefined when they can. */
  disabledReason?: string | undefined
}): ReactElement {
  const { state } = history
  const scope = state.status === 'idle' ? undefined : state.scope
  const progress = state.status === 'loading' ? state.progress : undefined
  // Kept within 0–100 % whatever the counts say: the total is measured when the search starts.
  const percent =
    progress !== undefined && progress.bytesTotal > 0
      ? Math.min(100, Math.max(0, Math.round((progress.bytesDone / progress.bytesTotal) * 100)))
      : undefined
  const button = (kind: HistoryScopeKind): ReactElement => {
    const running = state.status === 'loading' && scope === kind
    const shown = state.status === 'done' && scope === kind
    return (
      <button
        key={kind}
        type="button"
        className={kind === 'channel' ? 'pc-mbtn pri' : 'pc-mbtn'}
        // A running search can always be stopped; only starting one needs the reason to be gone.
        disabled={disabledReason !== undefined && !running}
        title={running ? 'Stop the search' : SCOPE_TITLE[kind]}
        onClick={() => {
          if (running) {
            history.cancel()
          } else if (disabledReason === undefined) {
            history.load(kind)
          }
        }}
      >
        {running ? 'cancel' : `${shown ? '⟳ reload' : '🗎 load'} ${SCOPE_LABEL[kind]}`}
      </button>
    )
  }
  return (
    <div className="pc-ua-logs">
      {button('channel')}
      {button('all')}
      {disabledReason !== undefined ? (
        <span className="pc-ua-logstatus">{disabledReason}</span>
      ) : null}
      {state.status === 'loading' ? (
        <span className="pc-ua-logstatus">
          searching {SCOPE_LABEL[state.scope]}
          {percent !== undefined ? ` · ${percent}%` : '…'}
          {progress !== undefined
            ? ` · ${progress.filesDone.toLocaleString()} of ${progress.filesTotal.toLocaleString()} files`
            : ''}
        </span>
      ) : null}
      {state.status === 'error' ? (
        <span className="pc-ua-logstatus err">could not search the logs: {state.error}</span>
      ) : null}
      {status !== undefined && scope !== undefined ? (
        <span className="pc-ua-logstatus">
          <b>{SCOPE_LABEL[scope]}</b> · {status}
        </span>
      ) : null}
    </div>
  )
}

/**
 * The messages found in the chat logs, one heading per stream. They're a record, not live chat:
 * no context menu, since none of them is in a chat's buffer to act on or jump to.
 */
export function UserHistoryRows({
  groups,
  palette,
  monitoredKeys
}: {
  groups: HistoryGroup[]
  palette: readonly string[]
  monitoredKeys: ReadonlySet<string>
}): ReactElement | null {
  if (groups.length === 0) {
    return null
  }
  // Streams from several chats (an all-chats search) say whose chat each one was.
  const showOwner = new Set(groups.map((group) => group.stream.owner)).size > 1
  return (
    <>
      {groups.map((group) => (
        <div key={group.stream.id} className="pc-ua-loggroup">
          <div className="pc-ua-modhead" title={group.stream.id}>
            {showOwner ? `${group.stream.owner} · ` : ''}
            {group.stream.title ?? group.stream.streamKey} · {streamDay(group)}
          </div>
          {group.rows.map((message) => (
            <MessageRow
              key={`log-${message.id}`}
              message={message}
              palette={palette}
              monitoredKeys={monitoredKeys}
            />
          ))}
        </div>
      ))}
    </>
  )
}
