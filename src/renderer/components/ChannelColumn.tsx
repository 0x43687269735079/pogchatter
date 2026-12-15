import {
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import type {
  ChannelInfo,
  ChatMessage,
  EmoteLink,
  EmoteProviderSettings,
  Favourite,
  HeldActionHandler,
  HiddenSevenTvSet,
  SendReply
} from '@shared/model'
import { canReplyToMessage } from '@shared/identity'
import { CharCount } from '@renderer/components/CharCount'
import { EmojiAutocomplete } from '@renderer/components/EmojiAutocomplete'
import { EmojiPicker } from '@renderer/components/EmojiPicker'
import { atName, plainText } from '@renderer/format'
import { composerEnterAction, isHeldEnter } from '@renderer/heldEnter'
import { MessageContextMenu } from '@renderer/components/MessageContextMenu'
import { MessageRow } from '@renderer/components/MessageRow'
import { StatusChip } from '@renderer/components/StatusChip'
import { recentChatters } from '@renderer/mentions'
import { isInThread, threadCounts } from '@renderer/threads'
import { type JumpTarget, useColumnFollow } from '@renderer/useColumnFollow'
import { useEmojiInput } from '@renderer/useEmojiInput'

const MIN_COL_WIDTH = 240
const MAX_COL_WIDTH = 820

interface ChannelColumnProps {
  channel: ChannelInfo
  messages: ChatMessage[]
  canSend: boolean
  /** Timestamp of the last highlight in this column; a change briefly flashes the column. */
  pingedAt: number | undefined
  active: boolean
  palette: readonly string[]
  width: number
  canMoveLeft: boolean
  canMoveRight: boolean
  onActivate: (channelId: string) => void
  onRemove: (channelId: string) => void
  /** Show a warning that columns opened here couldn't be saved (kept until dismissed). */
  onSaveWarning: (warning: string) => void
  onMove: (channelId: string, direction: -1 | 1) => void
  onResize: (channelId: string, width: number) => void
  /** Open the "User activity" view for a message's author. */
  onUserActivity: (message: ChatMessage) => void
  /** Open the reply thread of the Super Chat a message replies to. */
  onDonationReplies: (message: ChatMessage) => void
  /** Open the Twitch thread modal for a message that's part of a reply thread. */
  onViewThread: (message: ChatMessage) => void
  /** Open that thread to reply to this specific message (the thread modal hosts the composer). */
  onReplyInThread: (message: ChatMessage) => void
  /** Run a held message's Show/Hide review action and resolve the row to its decided state. */
  onHeldAction: HeldActionHandler
  /**
   * Report which channels this column wants buffer-trimming paused for (scrolled up, reading
   * history); an empty list clears the pause. Keyed by this column's id.
   */
  onScrollPause: (columnId: string, channelIds: readonly string[]) => void
  /** Monitored authors (`<platform>:<authorId>`); the Set's identity changes only on toggle. */
  monitoredKeys?: ReadonlySet<string> | undefined
  /**
   * Tab layout: render as the single full-width pane — no fixed width, and the move/resize/remove
   * chrome is suppressed (those live on the tab). Defaults to a scroll-layout column.
   */
  inTab?: boolean
  /** Right-click on the header: opens the "add this streamer's other streams" menu. */
  onHeaderContextMenu: (channel: ChannelInfo, x: number, y: number) => void
  /** Transient result note from that menu's last add-streams call for this column, if any. */
  menuNote?: string | undefined
  /** The latest "go to message" aimed at this column: scroll to it and stop following chat. */
  jumpTo?: JumpTarget | undefined
  /** Report a jump handled (by its `seq`), so the parent stops passing it. Stable. */
  onJumpHandled: (seq: number) => void
  /** The settings' hidden 7TV sets, for every channel; its identity changes only when they do. */
  hiddenSevenTvSets: readonly HiddenSevenTvSet[]
  /** The settings' manual emote links, for every channel; its identity changes only when they do. */
  emoteLinks: readonly EmoteLink[]
  /** Hide a source's 7TV set in a channel, or show it again, through the settings. */
  onToggleHiddenSevenTvSet: (entries: readonly HiddenSevenTvSet[]) => void
  /** The settings' favourites, shared by every column's picker. */
  favourites: readonly Favourite[]
  /** Star an emote or emoji, or unstar it, through the settings. */
  onToggleFavourite: (favourite: Favourite) => void
  /** The settings' emote providers, for the picker's favourite snapshots. */
  emoteProviders: EmoteProviderSettings
}

interface ContextMenuState {
  message: ChatMessage
  x: number
  y: number
}

export function ChannelColumn({
  channel,
  messages,
  canSend,
  pingedAt,
  active,
  palette,
  width,
  canMoveLeft,
  canMoveRight,
  onActivate,
  onRemove,
  onSaveWarning,
  onMove,
  onResize,
  onUserActivity,
  onDonationReplies,
  onViewThread,
  onReplyInThread,
  onHeldAction,
  onScrollPause,
  monitoredKeys,
  inTab = false,
  onHeaderContextMenu,
  menuNote,
  jumpTo,
  onJumpHandled,
  hiddenSevenTvSets,
  emoteLinks,
  onToggleHiddenSevenTvSet,
  favourites,
  onToggleFavourite,
  emoteProviders
}: ChannelColumnProps): ReactElement {
  const sectionRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const emoteButtonRef = useRef<HTMLButtonElement>(null)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | undefined>(undefined)
  const [menu, setMenu] = useState<ContextMenuState | undefined>(undefined)
  // Twitch native reply target; YouTube tags inline instead, so it needs no state. Carries the
  // parent's text + thread root so the sent echo renders (and threads) like any other reply.
  const [replyTarget, setReplyTarget] = useState<
    { id: string; author: string; text: string; threadId: string } | undefined
  >(undefined)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [flashing, setFlashing] = useState(false)
  // Who can be @-mentioned: everyone seen chatting in this column's buffer, newest first.
  const chatters = useMemo(() => recentChatters(messages), [messages])
  const emoji = useEmojiInput(channel.id, inputRef, setDraft, chatters, {
    hiddenSevenTvSets,
    emoteLinks
  })

  // On a YouTube channel/handle column (not a single video), offer one-click "add all of this
  // creator's live + waiting-room streams". The target is the id's suffix (@handle, UC… channel
  // id, or channel URL).
  const streamsTarget =
    channel.platform === 'youtube' && /^youtube:(@|https?:|UC[A-Za-z0-9_-]{22}$)/.test(channel.id)
      ? channel.id.slice('youtube:'.length)
      : undefined
  const [streamsBusy, setStreamsBusy] = useState(false)
  const [streamsNote, setStreamsNote] = useState<string | undefined>(undefined)

  async function addStreams(target: string): Promise<void> {
    setStreamsBusy(true)
    setStreamsNote(undefined)
    const result = await window.chat.addYouTubeStreams(target, channel.id)
    setStreamsBusy(false)
    setStreamsNote(result.ok ? `added ${result.added}/${result.total} streams` : result.error)
    if (result.ok && result.warning !== undefined) {
      onSaveWarning(result.warning)
    }
  }

  // Clear the transient streams-result note a few seconds after it appears.
  useEffect(() => {
    if (streamsNote === undefined) {
      return undefined
    }
    const timer = setTimeout(() => {
      setStreamsNote(undefined)
    }, 5000)
    return () => {
      clearTimeout(timer)
    }
  }, [streamsNote])

  // Briefly flash the column when a highlight lands in it (pingedAt advances).
  useEffect(() => {
    if (pingedAt === undefined) {
      return undefined
    }
    setFlashing(true)
    const timer = setTimeout(() => {
      setFlashing(false)
    }, 1200)
    return () => {
      clearTimeout(timer)
    }
  }, [pingedAt])

  const tag = channel.platform === 'twitch' ? 'tw' : 'yt'

  // Close the picker on an outside click (the emote button toggles it itself).
  useEffect(() => {
    if (!pickerOpen) {
      return undefined
    }
    function onDocMouseDown(event: MouseEvent): void {
      const target = event.target as HTMLElement | null
      const insidePicker = target?.closest('.pc-picker') != null
      const onButton = target !== null && emoteButtonRef.current?.contains(target) === true
      if (!insidePicker && !onButton) {
        setPickerOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown)
    }
  }, [pickerOpen])

  // Pin to the newest message only while the reader is at the bottom, so scrolling up to read
  // history (or jumping to a message) isn't yanked back down by incoming messages.
  const noteJumpMissed = useCallback(() => {
    setStreamsNote('that message is no longer in this chat')
  }, [])
  const { followRef, handleScroll, handleReaderScroll, handleWheel } = useColumnFollow({
    bodyRef,
    contentRef,
    columnId: channel.id,
    onScrollPause,
    messages,
    jumpTo,
    onJumpMissed: noteJumpMissed,
    onJumpHandled
  })

  // Auto-grow the composer with the draft: reset to measure, then size to content (the `.pc-inrow
  // textarea` max-height caps it at four lines and scrolls beyond). A taller composer shrinks the
  // message viewport, so re-pin to the bottom when the user was already there.
  const resizeInput = useCallback(() => {
    const el = inputRef.current
    if (el === null) {
      return
    }
    el.style.height = 'auto'
    if (el.value === '') {
      // Empty: stay one line (the rows=1 default). A long placeholder (the stream title) must not
      // grow the box or — the bug this fixes — trigger a scrollbar; it's simply clipped.
      el.style.height = ''
      el.style.overflowY = 'hidden'
    } else {
      el.style.height = `${el.scrollHeight}px`
      // Only scroll once the message overflows the four-line cap: clientHeight is the (clamped)
      // visible height, so scrollHeight exceeds it exactly when there are more than four lines.
      el.style.overflowY = el.scrollHeight > el.clientHeight ? 'auto' : 'hidden'
    }
    const body = bodyRef.current
    if (body !== null && followRef.current.pinned) {
      body.scrollTop = body.scrollHeight
    }
  }, [followRef])

  // Resize whenever the draft changes — typing, send (cleared back to one line), emoji insertion,
  // and reply-mention prepend all flow through `draft`. Layout effect avoids a one-frame flicker.
  useLayoutEffect(() => {
    resizeInput()
  }, [draft, resizeInput])

  // Stable so the memoized MessageRow list isn't invalidated every render (e.g. on each keystroke).
  const openContextMenu = useCallback((message: ChatMessage, x: number, y: number) => {
    setMenu({ message, x, y })
  }, [])

  // Reply-thread membership for this column, recomputed only when the buffer changes (so the
  // indicator and the right-click "view thread" reflect the latest replies without per-keystroke work).
  const counts = useMemo(() => threadCounts(messages), [messages])

  // Render the rows once per message/identity change, not on every keystroke or status update —
  // on a fast, full chat this keeps typing from re-rendering the whole list (see MessageRow memo).
  // The right-click menu is always available — it offers "User activity" for any line, plus reply
  // and moderation when those apply (resolved inside the menu).
  const rows = useMemo(
    () =>
      messages.map((message) => (
        <MessageRow
          key={message.id}
          message={message}
          palette={palette}
          onContextMenu={openContextMenu}
          onHeldAction={onHeldAction}
          monitoredKeys={monitoredKeys}
          inThread={isInThread(message, counts)}
          threadReplyCount={counts.get(message.id)}
        />
      )),
    [messages, palette, openContextMenu, onHeldAction, monitoredKeys, counts]
  )

  function startReply(message: ChatMessage): void {
    setMenu(undefined)
    if (!canReplyToMessage(message)) {
      return
    }
    // Replying to a message already in a thread opens the thread modal (with its own composer)
    // instead of the inline reply, so the reply lands in — and the user sees — the whole thread.
    // The picked message rides along as that composer's target, so the reply answers it rather
    // than the thread's opening message.
    if (channel.platform === 'twitch' && isInThread(message, counts)) {
      onReplyInThread(message)
      return
    }
    if (channel.platform === 'twitch') {
      setReplyTarget({
        id: message.id,
        author: message.author.displayName,
        text: plainText(message.fragments),
        // A reply to a not-yet-threaded message starts a thread rooted at that message.
        threadId: message.reply?.threadId ?? message.id
      })
    } else {
      const mention = `${atName(message.author.displayName)} `
      setDraft((current) => (current.startsWith(mention) ? current : `${mention}${current}`))
    }
    inputRef.current?.focus()
  }

  async function submit(): Promise<void> {
    const text = draft.trim()
    if (text === '' || !canSend) {
      return
    }
    const reply: SendReply | undefined =
      replyTarget !== undefined
        ? {
            parentId: replyTarget.id,
            parentAuthor: replyTarget.author,
            parentText: replyTarget.text,
            threadId: replyTarget.threadId,
            threadAuthor: replyTarget.author
          }
        : undefined
    // Optimistic clear: empty the composer immediately so it feels instant despite YouTube's ~1s
    // send latency (the message still posts in the background). Snapshot what we cleared and, if the
    // send fails, restore it — but only if the user hasn't started a new message, so a late failure
    // never clobbers fresh input.
    const sentDraft = draft
    const sentReply = replyTarget
    const restore = (message: string): void => {
      setDraft((current) => (current === '' ? sentDraft : current))
      setReplyTarget((current) => current ?? sentReply)
      // The notice carries the text too: with two failed sends in flight, only the first refills
      // the (empty) composer — without this the second message would be unrecoverable.
      setError(`${message} — unsent: “${text}”`)
    }
    setDraft('')
    setReplyTarget(undefined)
    setError(undefined)
    const startedAt = performance.now()
    try {
      const result = await window.chat.send(channel.id, text, reply)
      if (import.meta.env.DEV) {
        const ms = Math.round(performance.now() - startedAt)
        console.debug(`[send] ${channel.id}: round-trip ${ms}ms (${result.ok ? 'ok' : 'rejected'})`)
      }
      if (!result.ok) {
        restore(result.error)
      }
    } catch (err) {
      restore(err instanceof Error ? err.message : 'failed to send')
    }
  }

  // Drag-resize the column. Mutate the element's width directly during the drag (so the
  // long message list isn't re-rendered every mousemove) and commit to state on release.
  function startResize(event: React.MouseEvent): void {
    event.preventDefault()
    event.stopPropagation()
    const startX = event.clientX
    const startWidth = sectionRef.current?.offsetWidth ?? width
    const apply = (clientX: number): number => {
      const next = Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, startWidth + (clientX - startX)))
      const el = sectionRef.current
      if (el !== null) {
        el.style.width = `${next}px`
        el.style.flex = `0 0 ${next}px`
      }
      return next
    }
    function onMove(moveEvent: MouseEvent): void {
      apply(moveEvent.clientX)
    }
    function onUp(upEvent: MouseEvent): void {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      onResize(channel.id, apply(upEvent.clientX))
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }

  // Read-only composer hint: the platform's restriction reason (subscribers-only / members-only)
  // when blocked despite being logged in, otherwise the generic "log in to send".
  const readOnlyHint =
    channel.sendRestriction !== undefined
      ? `read-only — ${channel.sendRestriction}`
      : 'read-only — log in to send'

  return (
    <section
      ref={sectionRef}
      data-colid={channel.id}
      className={`pc-col ${tag}${active ? ' active' : ''}${flashing ? ' flash' : ''}${inTab ? ' pc-pane' : ''}`}
      style={inTab ? undefined : { width: `${width}px`, flex: `0 0 ${width}px` }}
      onMouseDown={() => {
        onActivate(channel.id)
      }}
    >
      <header
        className="pc-colhead"
        onContextMenu={(event) => {
          event.preventDefault()
          onHeaderContextMenu(channel, event.clientX, event.clientY)
        }}
      >
        <span className={`tag ${tag}`}>{tag.toUpperCase()}</span>
        <span className="chan">{channel.label}</span>
        <StatusChip status={channel.status} />
        {(streamsNote ?? menuNote) !== undefined ? (
          <span className="pc-streamnote" title={streamsNote ?? menuNote}>
            {streamsNote ?? menuNote}
          </span>
        ) : null}
        <span className="pc-colbtns">
          {streamsTarget !== undefined ? (
            <button
              type="button"
              className="pc-icbtn"
              disabled={streamsBusy}
              title="Add this channel's live + upcoming streams as columns"
              aria-label="Add this channel's live and upcoming streams"
              onClick={() => {
                void addStreams(streamsTarget)
              }}
            >
              {streamsBusy ? '…' : '⤓'}
            </button>
          ) : null}
          {!inTab ? (
            <>
              <button
                type="button"
                className="pc-icbtn"
                disabled={!canMoveLeft}
                title="Move left"
                aria-label="Move left"
                onClick={() => {
                  onMove(channel.id, -1)
                }}
              >
                ◂
              </button>
              <button
                type="button"
                className="pc-icbtn"
                disabled={!canMoveRight}
                title="Move right"
                aria-label="Move right"
                onClick={() => {
                  onMove(channel.id, 1)
                }}
              >
                ▸
              </button>
              <button
                type="button"
                className="pc-icbtn x"
                title="Remove channel"
                aria-label="Remove channel"
                onClick={() => {
                  onRemove(channel.id)
                }}
              >
                ✕
              </button>
            </>
          ) : null}
        </span>
      </header>

      <div
        className="pc-stream"
        ref={bodyRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onPointerDown={handleReaderScroll}
        onTouchStart={handleReaderScroll}
        onKeyDown={handleReaderScroll}
        onMouseUp={(event) => {
          // A plain click in the chat puts the caret back in the composer. A drag that selected
          // text, a click on a link or control, or any other button leaves focus where it is.
          const target = event.target as Element
          if (
            event.button === 0 &&
            canSend &&
            window.getSelection()?.isCollapsed !== false &&
            target.closest('a, button, input, textarea, [data-owns-keys]') === null
          ) {
            inputRef.current?.focus({ preventScroll: true })
          }
        }}
      >
        <div ref={contentRef}>
          {messages.length === 0 ? <div className="pc-empty">no messages yet</div> : rows}
        </div>
      </div>

      <div className="pc-input">
        {pickerOpen ? (
          <EmojiPicker
            catalog={emoji.catalog}
            columnEmotes={emoji.columnEmotes}
            favourites={favourites}
            emoteProviders={emoteProviders}
            onToggleFavourite={onToggleFavourite}
            hiddenSetCount={hiddenSevenTvSets.length}
            onToggleHiddenSet={onToggleHiddenSevenTvSet}
            onPick={
              canSend
                ? (insert) => {
                    emoji.insertText(insert)
                  }
                : undefined
            }
            onClose={() => {
              // An explicit close (✕ or Escape) hands focus back to the composer caret, or to the
              // picker button when the composer is disabled and cannot take focus.
              setPickerOpen(false)
              if (canSend) {
                inputRef.current?.focus()
              } else {
                emoteButtonRef.current?.focus()
              }
            }}
          />
        ) : null}
        {emoji.open ? (
          <EmojiAutocomplete
            suggestions={emoji.suggestions}
            activeIndex={emoji.activeIndex}
            onChoose={(index) => {
              emoji.choose(index)
            }}
            onHover={emoji.setActiveIndex}
          />
        ) : null}
        {error !== undefined ? <div className="pc-col-err">{error}</div> : null}
        {replyTarget !== undefined ? (
          <div className="pc-replybar">
            replying to <b>@{replyTarget.author}</b>
            <button
              type="button"
              className="pc-x"
              aria-label="Cancel reply"
              onClick={() => {
                setReplyTarget(undefined)
              }}
            >
              ✕
            </button>
          </div>
        ) : null}
        <form
          className={canSend ? 'pc-inrow' : 'pc-inrow ro'}
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <span className="prompt">{canSend ? '›' : '✕'}</span>
          <textarea
            ref={inputRef}
            data-composer={channel.id}
            rows={1}
            value={draft}
            disabled={!canSend}
            placeholder={canSend ? `message ${channel.label}` : readOnlyHint}
            title={canSend ? undefined : readOnlyHint}
            aria-label={`Message ${channel.label}`}
            onChange={(event) => {
              setDraft(event.target.value)
              emoji.refresh()
            }}
            onSelect={() => {
              emoji.refresh()
            }}
            onKeyDown={(event) => {
              // Mid-IME-composition every key belongs to the input method: Escape cancels a
              // candidate, not the reply or the picker.
              if (event.nativeEvent.isComposing) {
                return
              }
              if (emoji.onKeyDown(event)) {
                return
              }
              // Enter sends and a held Enter's repeats do nothing; Shift+Enter inserts a newline
              // (the textarea's default).
              const enter = composerEnterAction(event)
              if (enter !== undefined) {
                event.preventDefault()
                if (enter === 'send') {
                  void submit()
                }
                return
              }
              // Escape layers: autocomplete first (above), then the open picker (picking
              // refocuses the input while the picker stays open, so its own Escape handler
              // can't see this keypress), then cancel the reply, then the error.
              if (event.key === 'Escape') {
                if (pickerOpen) {
                  event.preventDefault()
                  setPickerOpen(false)
                } else if (replyTarget !== undefined) {
                  event.preventDefault()
                  setReplyTarget(undefined)
                } else if (error !== undefined) {
                  event.preventDefault()
                  setError(undefined)
                }
              }
            }}
            onFocus={() => {
              emoji.refreshEmotes()
            }}
            onBlur={() => {
              emoji.close()
            }}
          />
          <button
            ref={emoteButtonRef}
            type="button"
            className="emo"
            aria-label="Emoji picker"
            onKeyDown={(event) => {
              // A held Enter that closed the picker lands here; its repeats must not reopen it.
              if (isHeldEnter(event)) {
                event.preventDefault()
              }
            }}
            onClick={() => {
              if (!pickerOpen) {
                emoji.refreshEmotes()
              }
              setPickerOpen((open) => !open)
            }}
          >
            ☺
          </button>
          <CharCount draft={draft} platform={channel.platform} />
          <button type="submit" className="send" disabled={!canSend || draft.trim() === ''}>
            send
          </button>
        </form>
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
          onReply={canSend ? startReply : undefined}
          onUserActivity={onUserActivity}
          onDonationReplies={onDonationReplies}
          onViewThread={onViewThread}
          isThreaded={isInThread(menu.message, counts)}
        />
      ) : null}

      {!inTab ? (
        <div
          className="pc-col-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize column"
          onMouseDown={startResize}
        />
      ) : null}
    </section>
  )
}
