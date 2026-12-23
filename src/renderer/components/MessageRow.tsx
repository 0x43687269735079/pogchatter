import {
  type CSSProperties,
  Fragment,
  memo,
  type ReactElement,
  type ReactNode,
  useContext,
  useState
} from 'react'
import type { ChatMessage, Fragment as Frag, HeldAction, HeldActionHandler } from '@shared/model'
import { Avatar } from '@renderer/components/Avatar'
import { Badges } from '@renderer/components/Badges'
import { EmoteImg } from '@renderer/components/EmoteImg'
import { GifImg } from '@renderer/components/GifImg'
import { atName, clockHM } from '@renderer/format'
import { contrastText, darken } from '@renderer/color'
import { isHeldEnter } from '@renderer/heldEnter'
import { RenderPrefsContext } from '@renderer/renderPrefs'
import { authorNameColor, readableNameColor } from '@renderer/theme'
import { noteKey } from '@renderer/userNotes'

const PROVIDER_DOT: Record<string, string | undefined> = {
  '7tv': '#1bb8c4',
  bttv: '#d50000',
  ffz: '#5b7fff'
}

type EmoteFragment = Extract<Frag, { type: 'emote' }>
type RenderNode =
  | { kind: 'text'; text: string }
  | { kind: 'mention'; text: string }
  | { kind: 'emoji'; text: string }
  | { kind: 'emote'; base: EmoteFragment; overlays: EmoteFragment[] }
  | { kind: 'gif'; text: string; url: string }

// Handles span Unicode letters/digits plus `_ . -` (e.g. @KozumiNezō, @RandomRabbit.c, @Fiza-k5j).
const MENTION_RE = /(@[\p{L}\p{N}_.-]+)/gu
const MENTION_EXACT_RE = /^@[\p{L}\p{N}_.-]+$/u
// Native emoji clusters (base pictograph plus skin-tone/variation/ZWJ joins), rendered larger.
const EMOJI_RE =
  /(\p{Extended_Pictographic}(?:[\u{1F3FB}-\u{1F3FF}]|\uFE0F|\u200D\p{Extended_Pictographic})*)/gu
const EMOJI_TEST = /\p{Extended_Pictographic}/u

/** Split plain text into text and (larger-rendered) native-emoji runs. */
function pushText(text: string, nodes: RenderNode[]): void {
  for (const piece of text.split(EMOJI_RE)) {
    if (piece === '') {
      continue
    }
    nodes.push(
      EMOJI_TEST.test(piece) ? { kind: 'emoji', text: piece } : { kind: 'text', text: piece }
    )
  }
}

/** Group fragments into render nodes: zero-width emotes overlay the previous emote; @mentions and emoji in text are split out. */
function buildNodes(fragments: Frag[]): RenderNode[] {
  const nodes: RenderNode[] = []
  for (const fragment of fragments) {
    if (fragment.type === 'emote') {
      const last = nodes.at(-1)
      if (fragment.zeroWidth === true && last !== undefined && last.kind === 'emote') {
        last.overlays.push(fragment)
      } else {
        nodes.push({ kind: 'emote', base: fragment, overlays: [] })
      }
    } else if (fragment.type === 'mention') {
      nodes.push({ kind: 'mention', text: fragment.text })
    } else if (fragment.type === 'gif') {
      // A link's own text isn't split for @mentions/emoji — it renders verbatim inside the anchor.
      nodes.push({ kind: 'gif', text: fragment.text, url: fragment.url })
    } else {
      for (const part of fragment.text.split(MENTION_RE)) {
        if (part === '') {
          continue
        }
        if (MENTION_EXACT_RE.test(part)) {
          nodes.push({ kind: 'mention', text: part })
        } else {
          pushText(part, nodes)
        }
      }
    }
  }
  return nodes
}

function renderFragments(fragments: Frag[]): ReactNode {
  return buildNodes(fragments).map((node, index) => {
    if (node.kind === 'text') {
      return <span key={index}>{node.text}</span>
    }
    if (node.kind === 'mention') {
      return (
        <span key={index} className="pc-mention">
          {node.text}
        </span>
      )
    }
    if (node.kind === 'emoji') {
      return (
        <span key={index} className="pc-uni-emote">
          {node.text}
        </span>
      )
    }
    if (node.kind === 'gif') {
      return <GifImg key={index} text={node.text} url={node.url} />
    }
    const dot = PROVIDER_DOT[node.base.provider]
    return (
      <span key={index} className="pc-emote-stack">
        <EmoteImg
          className={node.base.animated === true ? 'pc-emote-img anim' : 'pc-emote-img'}
          url={node.base.url}
          code={node.base.code}
        />
        {node.overlays.map((overlay, j) => (
          <EmoteImg
            key={j}
            className="zw"
            url={overlay.url}
            code={overlay.code}
            placeholder={false}
          />
        ))}
        {dot !== undefined ? <span className="pc-prov" style={{ background: dot }} /> : null}
      </span>
    )
  })
}

function bitsColor(count: number): string {
  if (count < 100) {
    return 'var(--dim)'
  }
  if (count < 1000) {
    return 'var(--tw)'
  }
  if (count < 5000) {
    return 'var(--ok)'
  }
  if (count < 10000) {
    return 'var(--accent)'
  }
  return 'var(--err)'
}

interface MessageRowProps {
  message: ChatMessage
  palette: readonly string[]
  onContextMenu?: ((message: ChatMessage, x: number, y: number) => void) | undefined
  /** Run a held-for-review message's Show/Hide review action; resolves the row with the outcome. */
  onHeldAction?: HeldActionHandler | undefined
  /**
   * Origin tag for a combined monitor view (the column this message came from); omitted elsewhere.
   * Passed as plain strings so the memoized row compares them by value and isn't re-rendered each
   * time the parent rebuilds the origin lookup.
   */
  originLabel?: string | undefined
  originColor?: string | undefined
  /** Click handler for the origin tag — jumps to this message in its own column. */
  onOriginClick?: ((channelId: string, messageId: string) => void) | undefined
  /**
   * Monitored authors as `<platform>:<authorId>` keys; their rows get the monitored accent. The
   * Set itself is passed (not a per-row boolean) so its identity only changes when the monitored
   * list does — a toggle re-renders the memoized rows once, ordinary traffic doesn't.
   */
  monitoredKeys?: ReadonlySet<string> | undefined
  /**
   * This Twitch message is part of a reply thread (a reply into one, or a root with buffered
   * replies). Computed once per column from the buffer and passed as a value so the memoized row
   * only re-renders when its own membership changes.
   */
  inThread?: boolean | undefined
  /** Reply count when this message is a thread root; undefined otherwise. Drives the `↳ N` tag. */
  threadReplyCount?: number | undefined
  /** Offer the inline button that clears the author's flags (the flagged view). */
  clearable?: boolean | undefined
}

/**
 * Clears the author's flags in the message's chat. The rows change when main's event comes back, so
 * a click that fails leaves them flagged and says so.
 */
function ClearFlagsButton({ message }: { message: ChatMessage }): ReactElement {
  const [failure, setFailure] = useState<string | undefined>(undefined)

  async function clear(): Promise<void> {
    setFailure(undefined)
    try {
      const result = await window.chat.clearAuthorFlags(message.channelId, message.author.id)
      if (!result.ok) {
        setFailure(result.error)
      }
    } catch {
      setFailure("couldn't clear the flags")
    }
  }

  return (
    <>
      <button
        type="button"
        className="pc-flag-clear"
        data-author={`${message.channelId}|${message.author.id}`}
        title="Reviewed — clear this user’s flags in this chat"
        aria-label={`Clear flags for ${atName(message.author.displayName)}`}
        onKeyDown={(event) => {
          // Focus moves on to the next author's button, which a held Enter must not press too.
          if (isHeldEnter(event)) {
            event.preventDefault()
          }
        }}
        onClick={() => {
          void clear()
        }}
      >
        ✓ clear
      </button>
      {failure !== undefined ? (
        <span className="pc-flag-err" role="alert">
          {failure}
        </span>
      ) : null}
    </>
  )
}

/**
 * The markers a moderator reviews by, shown on every kind of row with an author: a moderator note
 * on the author (✎), and a flag for review (⚑) with why — a watchlist term or a new account. A held
 * card offers no clear button: its own Show and Hide decide it, and the flag can be cleared after.
 */
function ReviewTags({
  message,
  clearable
}: {
  message: ChatMessage
  clearable: boolean
}): ReactElement | null {
  const { notes } = useContext(RenderPrefsContext)
  const hasNote = notes.has(noteKey(message.platform, message.author.id))
  if (!hasNote && message.flagged !== true) {
    return null
  }
  return (
    <>
      {hasNote ? (
        <span className="pc-note-tag" title="Has a moderator note — open the user card to read it">
          ✎
        </span>
      ) : null}
      {message.flagged === true ? (
        <span className="pc-flag-tag" title={flagTitle(message)}>
          ⚑
        </span>
      ) : null}
      {message.flagged === true && clearable && message.held === undefined ? (
        <ClearFlagsButton message={message} />
      ) : null}
    </>
  )
}

/** What the markers of one row need beyond its message. */
interface RowMarkersProps {
  message: ChatMessage
  monitored: boolean
  originLabel?: string | undefined
  originColor?: string | undefined
  onOriginClick?: ((channelId: string, messageId: string) => void) | undefined
  clearable?: boolean | undefined
  /**
   * The row is a card (Super Chat, membership, sub, bits, held): its markers sit on the card's own
   * colour, so each gets an opaque backing it is readable on whatever that colour is.
   */
  card?: boolean
}

/**
 * The markers every kind of row leads with, in one order: where it came from (combined views),
 * first-message, monitored author (👁), the review markers, and the moderator-removed badge.
 */
function RowMarkers({
  message,
  monitored,
  originLabel,
  originColor,
  onOriginClick,
  clearable,
  card
}: RowMarkersProps): ReactElement {
  const { theme } = useContext(RenderPrefsContext)
  // The origin colour is corrected to read on the theme's background, like a chatter's name.
  const origin =
    originColor === undefined ? undefined : (readableNameColor(originColor, theme) ?? 'var(--fg)')
  const markers = (
    <>
      {originLabel !== undefined ? (
        <button
          type="button"
          className="pc-origin"
          style={{ color: origin, borderColor: origin }}
          title={`From ${originLabel} — click to open its chat`}
          onClick={(event) => {
            event.stopPropagation()
            onOriginClick?.(message.channelId, message.id)
          }}
        >
          {originLabel}
        </button>
      ) : null}
      {message.highlight?.kind === 'first_message' ? (
        <span className="pc-fm-tag">FIRST</span>
      ) : null}
      {monitored ? (
        <span className="pc-mon-tag" title="Monitored user">
          👁
        </span>
      ) : null}
      <ReviewTags message={message} clearable={clearable === true} />
      {message.deleted === true ? (
        <span className="pc-del-tag" title="Hidden by a moderator — visible to you only">
          HIDDEN
        </span>
      ) : null}
    </>
  )
  return card === true ? <span className="pc-card-tags">{markers}</span> : markers
}

/** A card's class list: its own classes plus the monitored and moderator-removed accents. */
function cardClass(base: string, message: ChatMessage, monitored: boolean): string {
  return `${base}${monitored ? ' mon' : ''}${message.deleted === true ? ' del' : ''}`
}

/** Every reason a row is flagged for review: a watchlist term, an account-age flag, or both. */
function flagTitle(message: ChatMessage): string {
  const reasons = [
    ...(message.termMatch === true ? ['matched a moderation term'] : []),
    ...(message.flagReason !== undefined ? [message.flagReason] : [])
  ]
  return reasons.length === 0 ? 'Flagged for review' : `Flagged for review: ${reasons.join('; ')}`
}

/**
 * A YouTube automod "held for review" message: a compact card with the review header, the message,
 * and YouTube's Show / keep-Hidden review buttons. Both decisions are reversible, so they run on a
 * single click. Per-author moderation (remove/timeout/hide) isn't repeated here — right-click (or the
 * ⋮ menu) opens the standard moderation menu for the author. Manages its own busy/error state, so
 * it's a component rather than an inline branch of MessageRow (which can't hold hooks past its early
 * returns).
 */
function HeldCard({
  message,
  palette,
  monitored,
  markers,
  onContextMenu,
  onHeldAction
}: {
  message: ChatMessage
  palette: readonly string[]
  monitored: boolean
  /** The row's shared markers (see {@link RowMarkers}). */
  markers: ReactNode
  onContextMenu?: ((message: ChatMessage, x: number, y: number) => void) | undefined
  onHeldAction?: HeldActionHandler | undefined
}): ReactElement {
  const held = message.held
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const { theme } = useContext(RenderPrefsContext)
  const name = message.author.displayName

  async function run(action: HeldAction): Promise<void> {
    if (onHeldAction === undefined) {
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      // On success the handler resolves this row to its decided state (struck if hidden, regular if
      // shown), clearing the card immediately rather than waiting for YouTube to echo the change.
      const result = await onHeldAction(message.channelId, message.id, action.token, action.hides)
      if (!result.ok) {
        setError(result.error)
      }
    } catch {
      setError('action failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={cardClass('pc-held', message, monitored)}
      data-msgid={message.id}
      onContextMenu={
        onContextMenu !== undefined
          ? (event): void => {
              event.preventDefault()
              onContextMenu(message, event.clientX, event.clientY)
            }
          : undefined
      }
    >
      <div className="pc-held-head">⚑ {held?.headerText ?? 'held for review'}</div>
      <div className="pc-held-body">
        <div className="pc-held-content">
          <div className="pc-held-meta">
            <Avatar name={message.author.name} url={message.author.avatarUrl} palette={palette} />
            <span
              className="pc-user"
              style={{ color: authorNameColor(message.author, name, theme, palette) }}
            >
              {atName(name)}
            </span>
            <Badges badges={message.author.badges} />
            {markers}
            <span className="pc-time">{clockHM(message.timestamp)}</span>
          </div>
          <div className="pc-held-text">{renderFragments(message.fragments)}</div>
        </div>
        <div className="pc-held-actions">
          {(held?.actions ?? []).map((action) => (
            <button
              key={action.id}
              type="button"
              disabled={busy || onHeldAction === undefined}
              onClick={() => {
                void run(action)
              }}
            >
              {action.label}
            </button>
          ))}
        </div>
      </div>
      {error !== undefined ? <div className="pc-held-err">{error}</div> : null}
    </div>
  )
}

/**
 * A single chat line. Memoized: a fast chat re-renders its column on every incoming message and on
 * every keystroke in the composer, so re-running the regex-heavy fragment rendering for all ~500
 * buffered rows each time would starve the main thread (and the autoscroll). With stable `message`,
 * `palette`, and `onContextMenu` props, each row re-renders only when its own message changes.
 */
export const MessageRow = memo(function MessageRow({
  message,
  palette,
  onContextMenu,
  onHeldAction,
  originLabel,
  originColor,
  onOriginClick,
  monitoredKeys,
  inThread,
  threadReplyCount,
  clearable
}: MessageRowProps): ReactElement {
  const { theme } = useContext(RenderPrefsContext)
  const handleContextMenu =
    onContextMenu !== undefined
      ? (event: React.MouseEvent): void => {
          event.preventDefault()
          onContextMenu(message, event.clientX, event.clientY)
        }
      : undefined
  const time = clockHM(message.timestamp)
  const name = message.author.displayName
  const highlight = message.highlight
  const monitored = monitoredKeys?.has(`${message.platform}:${message.author.id}`) === true
  // Every card leads with the same markers as a plain row, on a backing of their own.
  const cardMarkers = (
    <RowMarkers
      message={message}
      monitored={monitored}
      originLabel={originLabel}
      originColor={originColor}
      onOriginClick={onOriginClick}
      clearable={clearable}
      card
    />
  )

  // A YouTube automod "held for review" message renders as its own card with inline approve/remove
  // actions; the ⋮ menu (handleContextMenu) still offers per-author moderation (hide/ban/timeout).
  if (message.held !== undefined) {
    return (
      <HeldCard
        message={message}
        palette={palette}
        monitored={monitored}
        markers={cardMarkers}
        onContextMenu={onContextMenu}
        onHeldAction={onHeldAction}
      />
    )
  }

  if (highlight?.kind === 'superchat' || highlight?.kind === 'supersticker') {
    const base = highlight.color ?? '#1976d2'
    const fg = contrastText(base)
    return (
      <div
        className={cardClass('pc-hl', message, monitored)}
        data-msgid={message.id}
        onContextMenu={handleContextMenu}
      >
        <div className="pc-sc-head" style={{ background: darken(base, 0.18), color: fg }}>
          {cardMarkers}
          <span className="nm">{atName(name)}</span>
          <span className="pc-sc-time">{time}</span>
          <span className="amt">{highlight.displayAmount ?? ''}</span>
          {highlight.kind === 'supersticker' ? <span className="pc-sticker">🎉</span> : null}
        </div>
        {highlight.kind === 'superchat' && message.fragments.length > 0 ? (
          <div className="pc-sc-body" style={{ background: base, color: fg }}>
            {renderFragments(message.fragments)}
          </div>
        ) : null}
      </div>
    )
  }

  if (highlight?.kind === 'membership' || highlight?.kind === 'membership_gift') {
    // Twitch gift subs arrive pre-worded via headerText; YouTube gifts only carry a count.
    const label =
      highlight.kind === 'membership_gift'
        ? (highlight.headerText ?? `gifted ${highlight.count ?? 0} memberships`)
        : (highlight.headerText ?? 'became a member')
    const hasBody = message.fragments.length > 0
    return (
      <div
        className={cardClass('pc-hl pc-hl-member-card', message, monitored)}
        data-msgid={message.id}
        onContextMenu={handleContextMenu}
      >
        <div className="pc-hl-line pc-hl-member">
          <span className="ic">✦</span>
          <span>
            {cardMarkers}
            <b>{atName(name)}</b> <span className="pc-member-head">{label}</span>
          </span>
        </div>
        {hasBody ? (
          <div className="pc-hl-member-body">{renderFragments(message.fragments)}</div>
        ) : null}
      </div>
    )
  }

  if (highlight?.kind === 'subscription') {
    const line = (
      <>
        <span className="ic">★</span>
        <span>
          {cardMarkers}
          <b>{atName(name)}</b> {highlight.headerText ?? 'subscribed'}
          {highlight.tier !== undefined ? ` (${highlight.tier})` : ''}
          {highlight.months !== undefined ? ` · ${highlight.months}mo` : ''}
        </span>
      </>
    )
    // A resub message rides along as a body, in the member-card layout.
    if (message.fragments.length > 0) {
      return (
        <div
          className={cardClass('pc-hl pc-hl-member-card', message, monitored)}
          data-msgid={message.id}
          onContextMenu={handleContextMenu}
        >
          <div className="pc-hl-line pc-hl-sub">{line}</div>
          <div className="pc-hl-sub-body">{renderFragments(message.fragments)}</div>
        </div>
      )
    }
    return (
      <div
        className={cardClass('pc-hl pc-hl-line pc-hl-sub', message, monitored)}
        data-msgid={message.id}
        onContextMenu={handleContextMenu}
      >
        {line}
      </div>
    )
  }

  if (highlight?.kind === 'bits') {
    const count = highlight.amount ?? 0
    return (
      <div
        className={cardClass('pc-bits', message, monitored)}
        data-msgid={message.id}
        onContextMenu={handleContextMenu}
      >
        <span className="pc-time">{time}</span>
        <Avatar name={message.author.name} url={message.author.avatarUrl} palette={palette} />
        <span className="pc-body-txt">
          {cardMarkers}
          <Badges badges={message.author.badges} />
          <span
            className="pc-user"
            style={{ color: authorNameColor(message.author, name, theme, palette) }}
          >
            {atName(name)}
          </span>
          <span className="pc-cheer" style={{ color: bitsColor(count) }}>
            {' '}
            ⬨ {count} bits
          </span>
          <span className="pc-colon">:</span>
          <span className="pc-text">{renderFragments(message.fragments)}</span>
        </span>
      </div>
    )
  }

  if (message.system === true) {
    const moderation = message.moderationNotice === true
    return (
      // A moderation-activity notice has no per-message actions, so it takes no context menu.
      <div
        className={moderation ? 'pc-sys pc-mod' : 'pc-sys'}
        data-msgid={message.id}
        onContextMenu={moderation ? undefined : handleContextMenu}
      >
        {moderation ? (
          // U+FE0E forces the scales glyph to text (not colour-emoji) rendering.
          <span className="pc-mod-ic" aria-hidden="true">
            {'⚖︎'}
          </span>
        ) : null}
        <span>{renderFragments(message.fragments)}</span>
      </div>
    )
  }

  const isFirst = highlight?.kind === 'first_message'
  const color =
    message.self === true ? 'var(--accent)' : authorNameColor(message.author, name, theme, palette)
  const classes = ['pc-msg']
  if (message.self === true) {
    classes.push('you')
  }
  if (isFirst) {
    classes.push('fm')
  }
  if (monitored) {
    classes.push('mon')
  }
  if (message.deleted === true) {
    classes.push('del')
  }
  if (message.flagged === true) {
    classes.push('flag')
  }
  if (message.ping !== undefined) {
    classes.push('ping')
  }
  // A channel-points "Highlight My Message" gives the whole row a purple accent (distinct from the
  // ping/keyword accent).
  if (message.highlighted === true) {
    classes.push('pc-cp')
  }
  // A highlight rule's accent colours the row (via the --ping custom property); deletion dimming
  // still applies on top.
  const rowStyle =
    message.ping !== undefined ? ({ '--ping': message.ping.color } as CSSProperties) : undefined

  return (
    <Fragment>
      {message.reply !== undefined ? (
        <div className="pc-reply">
          ↳ <span>{atName(message.reply.parentAuthor)}</span>{' '}
          <span className="q">{message.reply.parentText}</span>
        </div>
      ) : null}
      {message.reward !== undefined ? (
        <div className="pc-cp-reward" title="Sent through a channel-points reward">
          <span className="ic">★</span> redeemed {message.reward.name ?? 'a channel-points reward'}
        </div>
      ) : null}
      <div
        className={classes.join(' ')}
        style={rowStyle}
        data-msgid={message.id}
        onContextMenu={handleContextMenu}
      >
        <span className="pc-time">{time}</span>
        <Avatar name={message.author.name} url={message.author.avatarUrl} palette={palette} />
        <span className="pc-body-txt">
          <RowMarkers
            message={message}
            monitored={monitored}
            originLabel={originLabel}
            originColor={originColor}
            onOriginClick={onOriginClick}
            clearable={clearable}
          />
          {threadReplyCount !== undefined ? (
            <span
              className="pc-thread-tag"
              title={`${threadReplyCount} repl${threadReplyCount === 1 ? 'y' : 'ies'} in this thread`}
            >
              ↳ {threadReplyCount}
            </span>
          ) : inThread === true ? (
            <span className="pc-thread-tag" title="Part of a thread">
              ↳ thread
            </span>
          ) : null}
          <Badges badges={message.author.badges} />
          <span className="pc-user" style={{ color }}>
            {message.self === true ? name : atName(name)}
          </span>
          <span className="pc-colon">:</span>
          {/* A hidden/removed message always shows its content (a moderator can act on it either
              way); the tinted `.del` row + the HIDDEN tag mark it clearly. */}
          <span className="pc-text">{renderFragments(message.fragments)}</span>
        </span>
      </div>
    </Fragment>
  )
})
