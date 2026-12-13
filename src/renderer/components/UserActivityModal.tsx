import { type ReactElement, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type {
  Author,
  ChatMessage,
  Platform,
  UserModerationActivity,
  UserProfile
} from '@shared/model'
import { isAccountId } from '@shared/accountId'
import { atName, monthYear } from '@renderer/format'
import { Avatar } from '@renderer/components/Avatar'
import { MessageContextMenu } from '@renderer/components/MessageContextMenu'
import { MessageRow } from '@renderer/components/MessageRow'
import { ModalShell } from '@renderer/components/ModalShell'
import { UserHistoryControls, UserHistoryRows } from '@renderer/components/UserHistorySection'
import { UserNoteEditor } from '@renderer/components/UserNoteEditor'
import { groupHistory, historyStatus } from '@renderer/userHistoryView'
import { shownResult, useUserHistory } from '@renderer/useUserHistory'

interface UserActivityModalProps {
  author: Author
  /** The author's platform: the account id is looked up in that platform's chat logs. */
  platform: Platform
  /** Whether chat logging is on now, so an empty log search can say why. */
  loggingEnabled: boolean
  /** The chat the card opened from — the profile fetch is routed through its source. */
  channelId: string
  /** The chat the messages came from, for the header. */
  channelLabel: string
  /** This author's messages in that chat (oldest first, including deleted), kept current by the parent. */
  messages: ChatMessage[]
  palette: readonly string[]
  /** Monitored authors (`<platform>:<authorId>`), so this list accents their rows too. */
  monitoredKeys: ReadonlySet<string>
  /** Whether this card's author is currently monitored (drives the Monitor toggle). */
  monitored: boolean
  /** Add/remove this author on the persisted monitored-users list. */
  onToggleMonitor: () => void
  /** Jump to a message in the source chat's column (also closes this view). */
  onJump: (channelId: string, messageId?: string) => void
  onClose: () => void
}

/**
 * Whether the card's account id can be trusted for something kept about it (a note). A Twitch id
 * is vouched for by a live message from it under the same login, or by the platform profile, looked
 * up by that id, carrying the same login; one seen only in third-party history (recent-messages) or
 * on a card opened without messages is not.
 */
export function identityVerified(
  platform: Platform,
  author: Pick<Author, 'name'>,
  messages: readonly ChatMessage[],
  profile: Pick<UserProfile, 'handle'> | undefined
): boolean {
  if (platform !== 'twitch') {
    return true
  }
  const login = author.name.toLowerCase()
  if (
    messages.some(
      (message) => message.backlog !== true && message.author.name.toLowerCase() === login
    )
  ) {
    return true
  }
  return profile?.handle?.toLowerCase() === login
}

interface ContextMenuState {
  message: ChatMessage
  x: number
  y: number
}

/**
 * The user card: one chatter's platform profile and their messages in a single chat (deleted lines
 * kept), for review and moderation. The profile extras are fetched best-effort on open — the card
 * renders the same without them. Right-clicking a message offers the same actions as the live chat
 * (moderation when you're a mod, plus "Go to chat"), routed by the message's own channelId; the
 * Monitor toggle highlights this user's messages across every column until cleared.
 */
export function UserActivityModal({
  author,
  platform,
  loggingEnabled,
  channelId,
  channelLabel,
  messages,
  palette,
  monitoredKeys,
  monitored,
  onToggleMonitor,
  onJump,
  onClose
}: UserActivityModalProps): ReactElement {
  const bodyRef = useRef<HTMLDivElement>(null)
  // Pin to the latest line only while the user is at the bottom — the list is kept live by the
  // parent, so new messages must not yank a reader back down (same pattern as the chat columns).
  const atBottomRef = useRef(true)
  const [menu, setMenu] = useState<ContextMenuState | undefined>(undefined)
  const [profile, setProfile] = useState<UserProfile | undefined>(undefined)
  const [modActivity, setModActivity] = useState<UserModerationActivity | undefined>(undefined)
  // The chat-log search, run only when a button asks: this chat's logs, or every chat's.
  const history = useUserHistory(platform, author.id, channelId)
  const found = shownResult(history.state)

  // Show the latest activity on open, and keep following it as new lines arrive while pinned. Also
  // re-pins when the fetched moderation or logged history lands (it grows the list above).
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (el !== null && atBottomRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [messages, modActivity, found])

  function handleScroll(): void {
    const el = bodyRef.current
    if (el !== null) {
      atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    }
  }

  // Fetch the author's platform profile once on open; undefined just leaves the in-chat identity.
  useEffect(() => {
    let active = true
    void window.chat
      .getUserProfile(channelId, author.id)
      .then((result) => {
        if (active) {
          setProfile(result)
        }
      })
      .catch(() => {
        // Best-effort: the header keeps the in-chat name/avatar.
      })
    return () => {
      active = false
    }
  }, [channelId, author.id])

  // Fetch this user's moderator channel-activity (counts + server-side history) on open; absent for
  // non-moderators, logged-out sessions, Twitch, or an offline source — the card just omits it.
  useEffect(() => {
    let active = true
    void window.chat
      .getUserModerationHistory(channelId, author.id)
      .then((result) => {
        if (active) {
          setModActivity(result)
        }
      })
      .catch(() => {
        // Best-effort: the rest of the card renders without the moderation activity.
      })
    return () => {
      active = false
    }
  }, [channelId, author.id])

  // "1.23M subscribers · joined Mar 2014" — only the parts the platform actually exposed.
  const profileMeta: string[] = []
  if (profile?.audience !== undefined) {
    profileMeta.push(profile.audience)
  }
  if (profile?.createdAt !== undefined) {
    profileMeta.push(`joined ${monthYear(profile.createdAt)}`)
  }
  // Drop panel-history messages already shown in the live session buffer, so they don't render twice;
  // plain (text-only) rows have no id to dedup and are always kept, in YouTube's delivery order.
  const sessionIds = new Set(messages.map((message) => message.id))
  const historyEntries = (modActivity?.history ?? []).filter(
    (entry) => entry.kind === 'plain' || !sessionIds.has(entry.message.id)
  )
  // Logged rows already shown from the session or YouTube's own history are left out: those copies
  // carry badges, colours and the action menu the log doesn't keep.
  const shownIds = new Set(sessionIds)
  for (const entry of historyEntries) {
    if (entry.kind === 'message') {
      shownIds.add(entry.message.id)
    }
  }
  // At most USER_HISTORY_CAP rows, and the rows themselves are memoized: cheap to regroup per render.
  const logGroups = found === undefined ? [] : groupHistory(found, shownIds)

  return (
    <ModalShell className="pc-modal-wide" onClose={onClose}>
      <div className="mh">
        <span className="tag acc">USER</span>
        {atName(author.displayName)} · {messages.length} message
        {messages.length === 1 ? '' : 's'} in {channelLabel}
      </div>
      <div className="pc-ua-profile">
        <Avatar name={author.name} url={profile?.avatarUrl ?? author.avatarUrl} palette={palette} />
        <div className="pc-ua-info">
          <div className="pc-ua-name">
            {profile?.displayName ?? author.displayName}
            {profile?.handle !== undefined ? (
              <span className="pc-ua-handle">{atName(profile.handle)}</span>
            ) : null}
          </div>
          {profileMeta.length > 0 ? (
            <div className="pc-ua-meta">{profileMeta.join(' · ')}</div>
          ) : null}
          {profile?.description !== undefined ? (
            <div className="pc-ua-desc">{profile.description}</div>
          ) : null}
          {profile?.url !== undefined ? (
            // Navigation is locked down (no window.open), so the URL is selectable text instead.
            <div className="pc-ua-url link" title="Copy to open in your browser">
              {profile.url}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          className={monitored ? 'pc-mbtn pc-ua-monbtn pri' : 'pc-mbtn pc-ua-monbtn'}
          title={
            monitored
              ? 'Stop highlighting this user’s messages'
              : isAccountId(platform, author.id)
                ? 'Highlight all of this user’s messages across columns'
                : 'This author arrived without an account id, so they can’t be monitored'
          }
          disabled={!monitored && !isAccountId(platform, author.id)}
          onClick={onToggleMonitor}
        >
          {monitored ? '👁 stop monitoring' : '👁 monitor'}
        </button>
      </div>
      <UserNoteEditor
        platform={platform}
        userId={author.id}
        handle={author.name}
        verified={identityVerified(platform, author, messages, profile)}
      />
      {modActivity !== undefined && modActivity.counts.length > 0 ? (
        <div className="pc-ua-modcounts">
          <span className="pc-ua-modic" aria-hidden="true">
            {'⚖︎'}
          </span>
          {modActivity.counts.map((count) => (
            <span key={count.label} className="pc-ua-modfact">
              <b>{count.value}</b> {count.label}
            </span>
          ))}
          {modActivity.countsTitle !== undefined ? (
            <span className="pc-ua-modscope">{modActivity.countsTitle}</span>
          ) : null}
        </div>
      ) : null}
      <UserHistoryControls
        history={history}
        disabledReason={
          isAccountId(platform, author.id)
            ? undefined
            : 'This chatter has no account id, so their logged messages can’t be looked up.'
        }
        status={
          found === undefined || history.state.status === 'idle'
            ? undefined
            : historyStatus(found, loggingEnabled, history.state.scope)
        }
      />
      {/* One scroll for potentially years of history: the logged, server and session lists share the
          body, so its content-visibility keeps a long list cheap and no list is boxed in. */}
      <div className="mb pc-ua-body" ref={bodyRef} onScroll={handleScroll}>
        <UserHistoryRows groups={logGroups} palette={palette} monitoredKeys={monitoredKeys} />
        {historyEntries.length > 0 ? (
          <>
            {modActivity?.historyTitle !== undefined ? (
              <div className="pc-ua-modhead">{modActivity.historyTitle}</div>
            ) : null}
            {historyEntries.map((entry, index) =>
              entry.kind === 'message' ? (
                <MessageRow
                  key={`hist-${entry.message.id}`}
                  message={entry.message}
                  palette={palette}
                  monitoredKeys={monitoredKeys}
                />
              ) : (
                <div key={`plain-${index}`} className="pc-ua-modplain">
                  {entry.text}
                </div>
              )
            )}
          </>
        ) : null}
        {(historyEntries.length > 0 || logGroups.length > 0) && messages.length > 0 ? (
          <div className="pc-ua-modhead">Seen this session</div>
        ) : null}
        {messages.map((message) => (
          <MessageRow
            key={message.id}
            message={message}
            palette={palette}
            monitoredKeys={monitoredKeys}
            onContextMenu={(target, x, y) => {
              setMenu({ message: target, x, y })
            }}
          />
        ))}
        {messages.length === 0 && historyEntries.length === 0 && logGroups.length === 0 ? (
          <div className="pc-empty">no messages from this user yet</div>
        ) : null}
      </div>
      <div className="mf">
        <button type="button" className="pc-mbtn" onClick={onClose}>
          close
        </button>
      </div>
      {menu !== undefined ? (
        <MessageContextMenu
          key={menu.message.id}
          message={menu.message}
          x={menu.x}
          y={menu.y}
          onClose={() => {
            setMenu(undefined)
          }}
          onJump={onJump}
        />
      ) : null}
    </ModalShell>
  )
}
