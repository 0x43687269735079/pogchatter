import { randomUUID } from 'node:crypto'
import { Innertube, YTNodes } from 'youtubei.js'
import { currentPanelTurn } from '@main/accountAge/PanelScheduler'
import type { AuthStore } from '@main/auth/AuthStore'
import type { ChatAction, YouTubeChannel } from '@shared/model'
import { devFlag } from '@main/debugLog'
import { proxiedFetch, redactedProxyUrl } from '@main/net/proxy'
import { currentRequestSignal, withRequestSignal } from '@main/net/requestSignal'
import { isYouTubeCookieHost } from '@main/sources/channelId'
import type { UnattendedBanResult } from '@main/sources/ChatSource'
import {
  DeliveryUnknownError,
  httpStatusOf,
  isAuthError,
  NotLoggedInError,
  SessionChangedError
} from '@main/sources/youtube/authError'
import {
  decodeHeldToken,
  deepModerationParams,
  findActionEndpoint,
  moderateConfirmed,
  moderationParams,
  parseMenuActions,
  resolveConfirmDialog,
  timeoutParams,
  unattendedHideParams
} from '@main/sources/youtube/liveChatActions'
import {
  buildTextSegments,
  classifySendResponse,
  encodeChannelActivityParams,
  encodeSendParams
} from '@main/sources/youtube/liveChatSend'
import { collectEmojis, type YouTubeEmoji } from '@main/sources/youtube/youtubeEmoji'

/**
 * Whether to break the send path into its stages (getInfo fallback vs the send_message request) on
 * stdout, to locate where send latency comes from. `POGCHATTER_SEND_DEBUG=1`, dev builds only.
 */
function sendDebug(): boolean {
  return devFlag('POGCHATTER_SEND_DEBUG')
}

const STORE_KEY = 'youtube'
// Bound the best-effort live_chat HTML bootstrap so a black-hole connection (no RST/FIN) can't
// hang forever on the critical path that gates the reader's first poll. Matches httpJson's TIMEOUT_MS.
const BOOTSTRAP_TIMEOUT_MS = 6000

/** One answer of the `live_chat` page: its HTTP status, and its body when the status is 2xx. */
interface LiveChatPage {
  status: number
  html?: string
}

/**
 * `work`'s outcome, or a rejection as soon as `signal` aborts: a body read whose transport does
 * not end on the abort is no longer waited for. Its own late outcome is then ignored.
 */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error('aborted at the deadline'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort)
    })
    if (signal.aborted) {
      onAbort()
    }
  })
}
// `#rotateCookies` is single-use and invalidates the browser's token copy, so a flurry of refused
// requests must rotate at most once per window for one identity.
const ROTATION_COOLDOWN_MS = 60_000
/** How long a `signed-in` answer from the account menu is reused for the same client. */
const SIGN_IN_CACHE_MS = 30_000
/** The deadline of each network step of shared auth work (a recovery, a sign-in check). */
const AUTH_STEP_TIMEOUT_MS = 10_000
const ROTATE_PAGE_URL =
  'https://accounts.youtube.com/RotateCookiesPage?origin=https://www.youtube.com&yt_pid=1'
const ROTATE_URL = 'https://accounts.youtube.com/RotateCookies'
/** Sentinel id for the cookie's own identity (no `on_behalf_of_user` delegation). */
const DEFAULT_CHANNEL = 'default'

interface StoredYouTube {
  cookie: string
  /** Selected channel id (`YouTubeChannel.id`); absent means the default identity. */
  channelId?: string
}

/** The account switcher hands out per-channel identity tokens; we only need the page id. */
interface SupportedToken {
  pageIdToken?: { pageId?: string }
  datasyncIdToken?: { datasyncIdToken?: string }
}

/**
 * The `X-Goog-PageId` (page id / delegated session id) used to act as a brand channel.
 * The selected identity needs no delegation, so only non-selected channels carry one.
 */
function extractPageId(item: { endpoint?: { payload?: unknown } }): string | undefined {
  const payload = item.endpoint?.payload as { supportedTokens?: unknown } | undefined
  const tokens = payload?.supportedTokens
  if (!Array.isArray(tokens)) {
    return undefined
  }
  for (const token of tokens as SupportedToken[]) {
    const pageId = token.pageIdToken?.pageId
    if (typeof pageId === 'string' && pageId !== '') {
      return pageId
    }
    const datasync = token.datasyncIdToken?.datasyncIdToken
    if (typeof datasync === 'string' && datasync.includes('||')) {
      const head = datasync.split('||')[0]
      if (head !== undefined && head !== '') {
        return head
      }
    }
  }
  return undefined
}

function largestThumbnailUrl(photos: Array<{ url: string; width?: number }>): string | undefined {
  let best: { url: string; width?: number } | undefined
  for (const photo of photos) {
    if (best === undefined || (photo.width ?? 0) > (best.width ?? 0)) {
      best = photo
    }
  }
  return best?.url
}

type RawText = { simpleText?: string; runs?: Array<{ text?: string }> }
interface RawChatRestriction {
  continuationContents?: {
    liveChatContinuation?: {
      // The action panel holds the message input when you can chat, or a restricted-participation
      // notice (with its reason) when you can't (e.g. subscribers-only / members-only chat).
      actionPanel?: {
        liveChatMessageInputRenderer?: unknown
        liveChatRestrictedParticipationRenderer?: { message?: RawText }
      }
    }
  }
}

function plainText(text: RawText | undefined): string | undefined {
  if (text === undefined) {
    return undefined
  }
  if (typeof text.simpleText === 'string' && text.simpleText !== '') {
    return text.simpleText
  }
  const joined = (text.runs ?? [])
    .map((run) => run.text ?? '')
    .join('')
    .trim()
  return joined === '' ? undefined : joined
}

/** Read a chat-send restriction reason from a raw `get_live_chat` response, or undefined if allowed. */
function restrictionReason(response: RawChatRestriction): string | undefined {
  const panel = response.continuationContents?.liveChatContinuation?.actionPanel
  if (panel?.liveChatRestrictedParticipationRenderer === undefined) {
    return undefined
  }
  return plainText(panel.liveChatRestrictedParticipationRenderer.message) ?? 'Chat is restricted'
}

/**
 * Extract the `ytInitialData` JSON object embedded in a `live_chat` HTML page. String-aware brace
 * matching (so a `{`/`}` inside a chat message can't unbalance the scan); returns undefined if the
 * marker is absent or the slice doesn't parse.
 */
export function extractYtInitialData(html: string): unknown | undefined {
  // YouTube assigns it as `window["ytInitialData"] = {…}` (sometimes `var ytInitialData = {…}`), so
  // anchor on the name and take the next object brace rather than a fixed `name = {` shape.
  const marker = html.indexOf('ytInitialData')
  if (marker < 0) {
    return undefined
  }
  const start = html.indexOf('{', marker)
  if (start < 0) {
    return undefined
  }
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < html.length; i++) {
    const ch = html[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1))
        } catch {
          return undefined
        }
      }
    }
  }
  return undefined
}

/** Parse a pasted `Cookie` header / `name=value` blob into a fresh jar. */
function parseJar(raw: string): Map<string, string> {
  const jar = new Map<string, string>()
  // Tolerate a pasted `Cookie:` header prefix (copied along with the header name) — without this the
  // first pair becomes a bogus `Cookie: <name>` entry and the real first cookie (e.g. YSC) is lost,
  // so YSC goes out corrupted.
  const cleaned = raw.replace(/^\s*cookie:\s*/i, '')
  for (const part of cleaned.split(/[;\n]/)) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq > 0) {
      const name = trimmed.slice(0, eq).trim()
      const value = trimmed.slice(eq + 1).trim()
      if (name !== '' && value !== '') {
        jar.set(name, value)
      }
    }
  }
  return jar
}

function jarString(jar: Map<string, string>): string {
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

/** The URL string of a fetch input (string, URL, or Request). */
function requestUrl(input: Parameters<typeof fetch>[0]): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
}

/**
 * The rich-message segment counts from a send_message request body, for send tracing. Counts only:
 * the message text and the client message id never reach the trace.
 */
function sendBodySummary(body: unknown): string {
  if (typeof body !== 'string') {
    return `(non-string body: ${typeof body})`
  }
  let parsed: { richMessage?: { textSegments?: unknown } } | null
  try {
    parsed = JSON.parse(body) as { richMessage?: { textSegments?: unknown } } | null
  } catch {
    return '(unparseable body)'
  }
  const segments = parsed?.richMessage?.textSegments
  if (!Array.isArray(segments)) {
    return '(no text segments)'
  }
  const emoji = segments.filter(
    (segment: unknown) => typeof segment === 'object' && segment !== null && 'emojiId' in segment
  ).length
  return `segments=${segments.length} emoji=${emoji}`
}

/**
 * Whether a fetch input is eligible to carry the pasted session cookies: an HTTPS request to a
 * `youtube.com` (sub)domain — the only hosts a browser would send those cookies to. The HTTPS
 * requirement stops a downgrade carrying the jar over cleartext; the `youtube.com`-only host scope
 * (not `youtu.be`/`youtube-nocookie.com`) keeps the broad Google jar off domains the browser never
 * sends it to and that must not write back into it.
 */
function isYouTubeRequest(input: Parameters<typeof fetch>[0]): boolean {
  try {
    const url = new URL(requestUrl(input))
    return url.protocol === 'https:' && isYouTubeCookieHost(url.hostname)
  } catch {
    return false
  }
}

/** A Set-Cookie revokes the cookie if it has a non-positive Max-Age or an Expires in the past. */
function isDeletion(attrs: string): boolean {
  const maxAge = /max-age=(-?\d+)/.exec(attrs)
  if (maxAge !== null) {
    return Number(maxAge[1]) <= 0
  }
  const expires = /expires=([^;]+)/.exec(attrs)
  if (expires?.[1] !== undefined) {
    const when = Date.parse(expires[1])
    return Number.isFinite(when)
      ? when <= Date.now()
      : expires[1].includes('1970') || expires[1].includes('1969')
  }
  return false
}

/** Merge `Set-Cookie` headers into a jar. Returns the names of cookies that changed. */
function applySetCookies(jar: Map<string, string>, setCookies: string[]): string[] {
  const changed: string[] = []
  for (const raw of setCookies) {
    const semi = raw.indexOf(';')
    const pair = (semi === -1 ? raw : raw.slice(0, semi)).trim()
    const attrs = semi === -1 ? '' : raw.slice(semi + 1).toLowerCase()
    const eq = pair.indexOf('=')
    if (eq <= 0) {
      continue
    }
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (name === '') {
      continue
    }
    if (isDeletion(attrs)) {
      if (jar.delete(name)) {
        changed.push(name)
      }
    } else if (jar.get(name) !== value) {
      jar.set(name, value)
      changed.push(name)
    }
  }
  return changed
}

/** Whether `value` (parsed JSON) holds `key` at any depth. */
function containsKey(value: unknown, key: string): boolean {
  const pending: unknown[] = [value]
  while (pending.length > 0) {
    const next = pending.pop()
    if (typeof next !== 'object' || next === null) {
      continue
    }
    if (!Array.isArray(next) && Object.hasOwn(next, key)) {
      return true
    }
    pending.push(...Object.values(next))
  }
  return false
}

/** How a channel-activity panel read ended; see {@link YouTubeAuthManager.readChannelActivity}. */
export type ChannelActivityRead =
  | { kind: 'logged-out' }
  | { kind: 'identity-changed' }
  | { kind: 'refused' }
  | { kind: 'failed' }
  | { kind: 'panel'; data: unknown }

/** `restoring` only while a startup restore of stored cookies is in flight. */
export type YouTubeAuthPhase = 'restoring' | 'logged-in' | 'logged-out'

/** A snapshot of the session an operation started under, to detect that it was replaced. */
export interface SessionLease {
  /** Who is acting: changes on login, logout, channel switch, expiry and the end of a restore. */
  readonly identityEpoch: number
  /** Which client: changes on every rebuild, including a same-identity cookie refresh. */
  readonly clientGen: number
  readonly selectedId: string
}

/** What YouTube's account menu says about a session; `unknown` when it gave no usable answer. */
export type SignInEvidence = 'signed-in' | 'signed-out' | 'unknown'

type RotationOutcome = 'rotated' | 'rejected' | 'transport-error'
type RecoveryOutcome = 'recovered' | 'superseded' | 'expired' | 'failed' | 'cooldown'
/** What to do after a read was refused with HTTP 401/403; `retry` means a rebuilt client is in. */
type AuthErrorVerdict = 'retry' | 'signed-in' | 'failed' | 'identity-changed' | 'logged-out'

/** A session built and validated off to the side, not yet installed. */
interface Candidate {
  readonly jar: Map<string, string>
  /** The non-delegated client: channel enumeration and the sign-in check run on it. */
  readonly base: Innertube
  /** The client that acts as the selected channel (`base` itself for the default identity). */
  readonly authed: Innertube
  readonly channels: YouTubeChannel[]
  readonly selectedId: string
}

interface Session extends Candidate {
  readonly identityEpoch: number
  readonly clientGen: number
}

/** YouTube answered the account menu of a freshly built session as a signed-out visitor. */
class ServerSignedOutError extends NotLoggedInError {}

/** The account menu gave no usable answer, so a freshly built session could not be confirmed. */
class SignInUnknownError extends Error {
  constructor() {
    super('Could not confirm the YouTube sign-in — check your connection and try again')
    this.name = 'SignInUnknownError'
  }
}

const EXPIRED_MESSAGE = 'Your YouTube session expired — please log in to YouTube again'
const REJECTED_MESSAGE =
  'YouTube rejected this and the session could not be refreshed — try again in a minute'
const REFUSED_MESSAGE = 'YouTube refused this — your account may not be able to do it here'

function leaseOf(session: Session): SessionLease {
  return {
    identityEpoch: session.identityEpoch,
    clientGen: session.clientGen,
    selectedId: session.selectedId
  }
}

/**
 * Holds the YouTube login from pasted browser cookies (Google blocks embedded /
 * automated sign-in). Each session owns a cookie jar that captures `Set-Cookie` rotation
 * from every authenticated request (mirroring how a browser stays signed in) and
 * persists it; a stale rotating token is refreshed on demand, not on a timer. Provides an
 * authenticated InnerTube used for sending and (when logged in) reading; reading authenticated is
 * what surfaces moderator-only content.
 *
 * Session ownership:
 * - Every `init` / `setCookies` / `logout` takes an intent number when it starts, and a
 *   `selectChannel` when its client is built. A candidate session is built off to the side and
 *   installed, persisted and announced in one synchronous step only if no later intent started
 *   meanwhile. A failed or overtaken candidate leaves the session that was there.
 * - `identityEpoch` changes whenever who is acting changes (login, logout, channel switch, expiry,
 *   the end of a startup restore), and `onIdentityChange` fires on each change. `clientGen` changes
 *   on every client rebuild; a same-identity cookie refresh changes only `clientGen` and is not
 *   announced: callers holding an epoch get the new client from {@link clientForEpoch}.
 * - Writes bind the epoch when they start and stop with `SessionChangedError`, sending nothing,
 *   once it has moved.
 * - One recovery (rotate cookies, rebuild, confirm sign-in) runs per `clientGen`, shared by every
 *   caller, at most once per {@link ROTATION_COOLDOWN_MS} per identity. Only a rebuilt session that
 *   YouTube reports signed out, with no transport error on the way, ends the login; a network
 *   failure never deletes cookies.
 */
export class YouTubeAuthManager {
  readonly #store: AuthStore
  readonly #userAgent: string
  readonly #getVisitorData: () => string | undefined
  readonly #onIdentityChange: () => void
  readonly #debug: boolean
  #session: Session | undefined
  #phase: YouTubeAuthPhase = 'logged-out'
  /**
   * Counts intents: every `init`, `setCookies` and `logout` when it starts, and a `selectChannel`
   * when its client is ready to install. The latest one owns the state.
   */
  #intentSeq = 0
  /** Counts `selectChannel` calls, so that of two overlapping switches the later one wins. */
  #switchSeq = 0
  #identityEpoch = 0
  #clientGen = 0
  /** The recovery in flight for the current `clientGen`, joined by every caller that needs one. */
  #recovery: Promise<RecoveryOutcome> | undefined
  /** When this identity last started a cookie rotation (epoch ms). */
  #lastRotationAt = Number.NEGATIVE_INFINITY
  /** The last `signed-in` answer, valid for its `clientGen` only. */
  #signedIn: { clientGen: number; at: number } | undefined
  #signInCheck: { clientGen: number; evidence: Promise<SignInEvidence> } | undefined

  constructor(
    store: AuthStore,
    userAgent: string,
    getVisitorData: () => string | undefined,
    onIdentityChange: () => void,
    debug = false
  ) {
    this.#store = store
    this.#userAgent = userAgent
    this.#getVisitorData = getVisitorData
    this.#onIdentityChange = onIdentityChange
    this.#debug = debug
  }

  /** Diagnostic logging for the cookie-renewal/auth lifecycle (development only). */
  #log(message: string): void {
    if (this.#debug) {
      console.log(`[youtube-auth] ${message}`)
    }
  }

  get phase(): YouTubeAuthPhase {
    return this.#phase
  }

  get identityEpoch(): number {
    return this.#identityEpoch
  }

  get isLoggedIn(): boolean {
    return this.#session !== undefined
  }

  /** The current session's lease, or undefined when logged out or still restoring. */
  currentLease(): SessionLease | undefined {
    return this.#session === undefined ? undefined : leaseOf(this.#session)
  }

  /**
   * The current authenticated client if `epoch` is still the current identity, else undefined.
   * Ask per request: a same-identity cookie refresh swaps the client without changing the epoch.
   */
  clientForEpoch(epoch: number): Innertube | undefined {
    return epoch === this.#identityEpoch ? this.#session?.authed : undefined
  }

  /**
   * The authenticated InnerTube to read live chat with when logged in, or undefined when logged
   * out (callers fall back to the anonymous reader). Reading authenticated is what surfaces the
   * moderator-only renderers — automod "held for review" messages — that an anonymous poll never
   * receives. Always read the *current* instance per use: it's rebuilt on cookie rotation/recovery.
   */
  readerInnertube(): Innertube | undefined {
    return this.#session?.authed
  }

  /** The account's channels (default identity plus any brand channels). Empty when logged out. */
  getChannels(): YouTubeChannel[] {
    return this.#session?.channels ?? []
  }

  /** The selected `YouTubeChannel.id`, or undefined when logged out. */
  getSelectedId(): string | undefined {
    return this.#session?.selectedId
  }

  /**
   * Restore the stored login at startup. The stored cookies are deleted only when they are shown
   * to be dead (see {@link #restoreCandidate}); a transport failure or a sign-in YouTube did not
   * confirm leaves them for the next launch, with every cookie YouTube set while they were tried.
   * The end of a restore, signed in or not, is an identity change.
   */
  async init(): Promise<void> {
    const intent = this.#beginIntent()
    const stored = this.#store.get<StoredYouTube>(STORE_KEY)
    if (stored?.cookie === undefined || stored.cookie === '') {
      return
    }
    this.#phase = 'restoring'
    const jar = parseJar(stored.cookie)
    const restored = await this.#restoreCandidate(jar, stored.channelId, intent)
    if (intent !== this.#intentSeq) {
      // A login, logout or channel switch started meanwhile: it owns the state and the store.
      return
    }
    if (restored === 'dead') {
      this.#store.delete(STORE_KEY)
    } else if (jarString(jar) !== stored.cookie) {
      // YouTube set cookies while the restore tried them (a refresh, a rotation): they are the
      // newest set, whether or not the session came up, and the ones they replaced may no longer
      // be valid. The stored channel choice stays.
      this.#store.set(STORE_KEY, { ...stored, cookie: jarString(jar) })
    }
    if (typeof restored !== 'string') {
      this.#install(restored, intent, false)
      return
    }
    this.#phase = 'logged-out'
    this.#identityChanged()
  }

  /**
   * Build a session from the stored cookies in `jar`, which keeps every cookie YouTube sets
   * meanwhile. They are validated as they are first; only if the channel list is refused with
   * HTTP 401/403 or YouTube reports them signed out (the browser rotated `__Secure-1PSIDTS` while
   * the app was closed) are they rotated once and tried again: rotating is single-use and
   * invalidates the browser's copy of the token.
   *
   * The session, or `dead` when the cookies are shown not to be a signed-in session (the jar lacks
   * the identity cookies; or, after a rotation that could be asked for, YouTube still reports them
   * signed out), or `kept` for everything that proves nothing: a transport failure, an unconfirmed
   * sign-in, an HTTP 401/403 after the rotation, a later intent overtaking the restore. Never
   * throws.
   */
  async #restoreCandidate(
    jar: Map<string, string>,
    channelId: string | undefined,
    intent: number
  ): Promise<Candidate | 'dead' | 'kept'> {
    const first = await this.#restoreAttempt(jar, channelId)
    if (first !== 'signed-out' && first !== 'refused') {
      // The session, or a jar without the identity cookies (no rotating token to refresh), or
      // nothing learnt: none of them is helped by a rotation.
      return first === 'unconfirmed' ? 'kept' : first
    }
    if (intent !== this.#intentSeq) {
      return 'kept'
    }
    this.#log('restored session is stale — rotating cookies once and retrying')
    const rotation = await this.#rotateCookies(jar)
    if (intent !== this.#intentSeq) {
      return 'kept'
    }
    const second = await this.#restoreAttempt(jar, channelId)
    if (typeof second !== 'string') {
      return second
    }
    const dead = (second === 'signed-out' || second === 'dead') && rotation !== 'transport-error'
    return dead ? 'dead' : 'kept'
  }

  /**
   * One try at building the stored session: the session; `dead` when the jar lacks the identity
   * cookies; `signed-out` when YouTube reports it so; `refused` on an HTTP 401/403 (from the
   * channel list, after YouTube confirmed the sign-in); `unconfirmed` on anything else.
   */
  async #restoreAttempt(
    jar: Map<string, string>,
    channelId: string | undefined
  ): Promise<Candidate | 'dead' | 'signed-out' | 'refused' | 'unconfirmed'> {
    try {
      return await this.#buildCandidate(jar, channelId)
    } catch (error) {
      this.#log(`restore attempt failed: ${error instanceof Error ? error.message : error}`)
      if (error instanceof ServerSignedOutError) {
        return 'signed-out'
      }
      if (error instanceof NotLoggedInError) {
        return 'dead'
      }
      return isAuthError(error) ? 'refused' : 'unconfirmed'
    }
  }

  /**
   * Authenticate from pasted browser cookies. Throws, leaving any existing session and the stored
   * cookies intact, if YouTube does not confirm them as signed in (see {@link #buildCandidate}), or
   * (`SessionChangedError`) if a later login, logout or channel switch started before this one
   * finished.
   */
  async setCookies(rawCookies: string): Promise<void> {
    const jar = parseJar(rawCookies)
    if (jar.size === 0) {
      throw new Error('No cookies found — paste the youtube.com Cookie header')
    }
    const intent = this.#beginIntent()
    const storedChannelId = this.#store.get<StoredYouTube>(STORE_KEY)?.channelId
    let candidate: Candidate
    try {
      candidate = await this.#buildCandidate(jar, storedChannelId)
    } catch (error) {
      this.#settleFailedIntent(intent)
      throw error
    }
    if (!this.#install(candidate, intent, true)) {
      throw new SessionChangedError()
    }
  }

  /**
   * Switch which channel sends go out as. Throws if the channel isn't one of the account's, if the
   * delegated client can't be built (the previous selection stays), or (`SessionChangedError`) if
   * the session was replaced, or a later switch, login or logout started, before this one
   * finished. The delegated client is built before the switch takes its intent, so a switch that
   * fails disturbs nothing else in flight.
   */
  async selectChannel(channelId: string): Promise<void> {
    const session = this.#session
    if (session === undefined) {
      throw new Error('Log in to YouTube first')
    }
    if (channelId === session.selectedId) {
      return
    }
    if (!session.channels.some((channel) => channel.id === channelId)) {
      throw new Error('That channel is not available on this account')
    }
    this.#switchSeq += 1
    const switchSeq = this.#switchSeq
    const intentAtStart = this.#intentSeq
    const onBehalfOfUser = channelId === DEFAULT_CHANNEL ? undefined : channelId
    // Same account, same cookies: the delegated client shares the session's jar, so a rotation
    // captured while it is validated is not lost whichever way the switch ends.
    const authed = await this.#createAuthed(session.jar, onBehalfOfUser)
    const overtaken =
      switchSeq !== this.#switchSeq ||
      intentAtStart !== this.#intentSeq ||
      this.#session !== session
    if (overtaken) {
      throw new SessionChangedError()
    }
    this.#install({ ...session, authed, selectedId: channelId }, this.#beginIntent(), true)
  }

  logout(): void {
    this.#beginIntent()
    this.#session = undefined
    this.#phase = 'logged-out'
    this.#store.delete(STORE_KEY)
    this.#identityChanged()
  }

  /**
   * Start a login, logout, channel switch or restore: it supersedes every earlier one still in
   * flight, detaches callers from a recovery of the session it may replace, and lets the next
   * recovery rotate straight away.
   */
  #beginIntent(): number {
    this.#intentSeq += 1
    this.#recovery = undefined
    this.#lastRotationAt = Number.NEGATIVE_INFINITY
    return this.#intentSeq
  }

  /**
   * Install `candidate` as the session, persist it (`persist`) and announce the identity change,
   * in one synchronous step. Does nothing and returns false when a later intent has started.
   */
  #install(candidate: Candidate, intent: number, persist: boolean): boolean {
    if (intent !== this.#intentSeq) {
      return false
    }
    this.#clientGen += 1
    this.#session = {
      ...candidate,
      identityEpoch: this.#identityEpoch + 1,
      clientGen: this.#clientGen
    }
    this.#phase = 'logged-in'
    if (persist) {
      this.#persist()
    }
    this.#identityChanged()
    return true
  }

  /**
   * A login attempt failed. The session that was there stays; but if this attempt overtook a
   * startup restore, that restore will never finish, so its phase ends here, signed out (the
   * stored cookies stay for the next launch).
   */
  #settleFailedIntent(intent: number): void {
    if (intent === this.#intentSeq && this.#phase === 'restoring') {
      this.#phase = 'logged-out'
      this.#identityChanged()
    }
  }

  /** Who is acting changed: move the epoch, drop per-identity recovery state, tell the listener. */
  #identityChanged(): void {
    this.#identityEpoch += 1
    this.#recovery = undefined
    this.#lastRotationAt = Number.NEGATIVE_INFINITY
    this.#signedIn = undefined
    this.#signInCheck = undefined
    this.#onIdentityChange()
  }

  /**
   * Build and validate a session from `jar` without touching live state: the non-delegated base
   * client, YouTube's own word that it is signed in (the library's `logged_in` flag stays true on
   * dead cookies), the account's channels, and the client bound to the previously selected channel
   * via `on_behalf_of_user`. Throws `NotLoggedInError` when the jar lacks the identity cookies or
   * YouTube reports it signed out, `SignInUnknownError` when YouTube gave no usable answer, and the
   * request's own error on an HTTP 401/403 or a transport failure.
   */
  async #buildCandidate(
    jar: Map<string, string>,
    storedChannelId: string | undefined
  ): Promise<Candidate> {
    const base = await this.#createAuthed(jar)
    const evidence = await this.#signInOf(base)
    if (evidence === 'signed-out') {
      throw new ServerSignedOutError()
    }
    if (evidence === 'unknown') {
      throw new SignInUnknownError()
    }
    const channels = await this.#enumerateChannels(base)
    const selectedId =
      storedChannelId !== undefined && channels.some((channel) => channel.id === storedChannelId)
        ? storedChannelId
        : DEFAULT_CHANNEL
    const authed = selectedId === DEFAULT_CHANNEL ? base : await this.#createAuthed(jar, selectedId)
    return { jar, base, authed, channels, selectedId }
  }

  /**
   * List the channels this account can post as. The selected identity becomes the
   * `default` entry (no delegation); brand channels carry their page id. `getInfo(true)`
   * must run on a non-delegated instance, so this is only called from {@link #buildCandidate}.
   */
  async #enumerateChannels(base: Innertube): Promise<YouTubeChannel[]> {
    try {
      const accounts = await base.account.getInfo(true)
      const channels: YouTubeChannel[] = []
      for (const item of accounts) {
        if (!item.has_channel) {
          continue
        }
        const id = item.is_selected ? DEFAULT_CHANNEL : extractPageId(item)
        if (id === undefined) {
          continue
        }
        const channel: YouTubeChannel = { id, name: item.account_name.toString() }
        const handle = item.channel_handle.toString()
        if (handle !== '') {
          channel.handle = handle
        }
        const avatar = largestThumbnailUrl(item.account_photo)
        if (avatar !== undefined) {
          channel.avatarUrl = avatar
        }
        channels.push(channel)
      }
      return channels
    } catch (error) {
      // An auth error here means the cookies are stale or dead — propagate it so a restore
      // rotates them once and a login is refused.
      if (isAuthError(error)) {
        throw error
      }
      // Any other failure is transient: keep the session, just without the channel list.
      return []
    }
  }

  /**
   * Whether YouTube treats the current session as signed in, asked of the account menu on the
   * non-delegated base client (also when a brand channel is selected). A `signed-in` answer is
   * reused for {@link SIGN_IN_CACHE_MS} per client unless `fresh`; concurrent callers share one
   * request; `unknown` is never remembered. `unknown` too when `lease` is no longer the current
   * identity. youtubei.js's `session.logged_in` is not consulted: it stays true on dead cookies.
   */
  async checkSignIn(lease: SessionLease, fresh: boolean): Promise<SignInEvidence> {
    const session = this.#session
    if (session === undefined || session.identityEpoch !== lease.identityEpoch) {
      return 'unknown'
    }
    const clientGen = session.clientGen
    const known = this.#signedIn
    if (!fresh && known?.clientGen === clientGen && Date.now() - known.at < SIGN_IN_CACHE_MS) {
      return 'signed-in'
    }
    if (this.#signInCheck?.clientGen !== clientGen) {
      this.#signInCheck = { clientGen, evidence: this.#askSignIn(session) }
    }
    return this.#signInCheck.evidence
  }

  /** The one account-menu request in flight for `session`'s client; remembers a `signed-in`. */
  async #askSignIn(session: Session): Promise<SignInEvidence> {
    const evidence = await this.#signInOf(session.base)
    // `clientGen` never repeats, so a check registered under this one is this request.
    if (this.#signInCheck?.clientGen === session.clientGen) {
      this.#signInCheck = undefined
    }
    if (evidence === 'signed-in' && this.#session === session) {
      this.#signedIn = { clientGen: session.clientGen, at: Date.now() }
    }
    return evidence
  }

  /**
   * Ask the account menu whether `client` is signed in: an HTTP 200 answer holding an
   * `accountName` is `signed-in`, an HTTP 200 answer without one is `signed-out`, and everything
   * else (any HTTP error, a network failure, a timeout, a body that is not a JSON object) is
   * `unknown`. Never throws.
   */
  async #signInOf(client: Innertube): Promise<SignInEvidence> {
    try {
      const response = await this.#step(() =>
        client.actions.execute('/account/account_menu', { parse: false })
      )
      const data: unknown = response.data
      if (typeof data !== 'object' || data === null || Array.isArray(data)) {
        return 'unknown'
      }
      return containsKey(data, 'accountName') ? 'signed-in' : 'signed-out'
    } catch (error) {
      this.#log(`sign-in check failed: ${error instanceof Error ? error.message : error}`)
      return 'unknown'
    }
  }

  /**
   * Run one network step of shared auth work (a recovery, a sign-in check) under its own
   * {@link AUTH_STEP_TIMEOUT_MS} deadline instead of the caller's ambient request signal, so one
   * caller's deadline never aborts work other callers share. At the deadline the step's requests
   * are aborted and the step rejects, whether or not the transport acknowledges the abort.
   */
  async #step<T>(work: () => Promise<T>): Promise<T> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error('The YouTube sign-in request timed out'))
      }, AUTH_STEP_TIMEOUT_MS)
    })
    try {
      return await Promise.race([withRequestSignal(controller.signal, work), deadline])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Send a chat message to a live video as the logged-in channel. `emojiMap` (`:shortcut:` → emojiId
   * for the chat's proprietary emojis) converts typed shortcuts into emoji segments so they render as
   * images instead of literal text. Replicates the web client's send_message request with rich text
   * segments and a hand-built `params` token — youtubei.js's own `LiveChat.sendMessage` only sends
   * plain text. `parse: false`: the raw response is read by {@link #confirmDelivery} — a strict
   * parse would throw on any unmodeled sibling action and report a delivered message as failed.
   * Failure modes are those of {@link #write}.
   */
  async sendMessage(
    videoId: string,
    channelId: string | undefined,
    text: string,
    emojiMap: Map<string, string> = new Map()
  ): Promise<void> {
    await this.#write('Log in to YouTube to send messages', async (use) => {
      // The send only needs the video + channel id; the source usually knows both, skipping
      // youtubei.js's heavy `getInfo` (a full watch-page fetch + parse).
      const targetChannelId = channelId ?? (await this.#fetchChannelId(use(), videoId))
      const yt = use()
      const trace = sendDebug()
      const postStartedAt = trace ? performance.now() : 0
      const response = await this.#dispatch(() =>
        yt.actions.execute('/live_chat/send_message', {
          richMessage: { textSegments: buildTextSegments(text, emojiMap) },
          clientMessageId: randomUUID(),
          client: 'WEB',
          params: encodeSendParams(videoId, targetChannelId),
          parse: false
        })
      )
      if (trace) {
        this.#sendLog(`send_message request ${Math.round(performance.now() - postStartedAt)}ms`)
      }
      this.#confirmDelivery(response.data)
    })
  }

  /**
   * The right-click actions available on a chat message for the signed-in account, from YouTube's
   * per-message "⋮" menu. The returned set already reflects the account's role in that chat (viewer
   * block, or moderator/streamer remove/timeout/ban), so the client surfaces it as-is. Returns
   * undefined (the menu couldn't be read) when logged out, on any failure, or when the login
   * changed while it was read — chat actions are best-effort UI. A refused read is retried once if
   * {@link #afterAuthError} refreshed the session.
   */
  async getMessageActions(menuToken: string): Promise<ChatAction[] | undefined> {
    return this.#read<ChatAction[] | undefined>(undefined, async (yt) => {
      const response = await yt.actions.execute('live_chat/get_item_context_menu', {
        params: menuToken,
        parse: false
      })
      const actions = parseMenuActions(response.data)
      this.#log(`message actions: [${actions.map((a) => `${a.id}:${a.label}`).join(', ')}]`)
      return actions
    })
  }

  /**
   * The moderator channel-activity panel for one chat author, built from the broadcaster channel,
   * the live video and the author's channel. YouTube answers it only to the chat's moderators and
   * owner: every other account, signed in or not, gets HTTP 403. So a refusal is settled by
   * {@link #afterAuthError}: `refused` when YouTube confirms the session is signed in (and when a
   * refreshed session is refused again), `failed` when it can't say or the refresh didn't go
   * through, `logged-out` when the session turned out to be dead, and the panel when a refreshed
   * session is answered. `logged-out` without a session, `identity-changed` when the login changed
   * while it was read (the data is withheld), `failed` on any other error. Requests follow the
   * caller's ambient request signal. Inside a panel-scheduler turn ({@link currentPanelTurn}) the
   * retry waits for its spacing, and is not made (`failed`) once the turn has been stopped.
   */
  async readChannelActivity(
    broadcasterChannelId: string,
    videoId: string,
    targetChannelId: string
  ): Promise<ChannelActivityRead> {
    const session = this.#session
    if (session === undefined) {
      return { kind: 'logged-out' }
    }
    const epoch = session.identityEpoch
    const params = encodeChannelActivityParams(broadcasterChannelId, videoId, targetChannelId)
    const first = await this.#readPanel(session.authed, epoch, params)
    if (first !== 'auth-error') {
      return first
    }
    const verdict = await this.#afterAuthError(session)
    if (verdict !== 'retry') {
      return PANEL_READ_BY_VERDICT[verdict]
    }
    if ((await currentPanelTurn()?.nextRequest()) === false) {
      return { kind: 'failed' }
    }
    const rebuilt = this.clientForEpoch(epoch)
    if (rebuilt === undefined) {
      return { kind: 'identity-changed' }
    }
    const second = await this.#readPanel(rebuilt, epoch, params)
    return second === 'auth-error' ? { kind: 'refused' } : second
  }

  async #readPanel(
    yt: Innertube,
    epoch: number,
    params: string
  ): Promise<ChannelActivityRead | 'auth-error'> {
    try {
      const response = await yt.actions.execute('get_panel', {
        panelId: 'PAlc_channel_activity',
        params,
        parse: false
      })
      return epoch === this.#identityEpoch
        ? { kind: 'panel', data: response.data }
        : { kind: 'identity-changed' }
    } catch (error) {
      if (epoch !== this.#identityEpoch) {
        return { kind: 'identity-changed' }
      }
      return isAuthError(error) ? 'auth-error' : { kind: 'failed' }
    }
  }

  /**
   * Run one of {@link getMessageActions}'s actions on a message. Re-fetches the menu (the token is
   * stable) and executes the chosen item's endpoint. An endpoint that opens a confirmation dialog
   * (block) is first resolved to the dialog's confirm button — the UI already confirmed the action.
   * A moderation action (remove / timeout / hide-user / unhide / block) carries a
   * `moderateLiveChatEndpoint` whose params the web client POSTs to `live_chat/moderate`; do exactly
   * that as the signed-in (and, for a brand channel, delegated) account. Any other endpoint is
   * executed verbatim from the response. Throws with a user-facing message on failure; failure
   * modes of the session are those of {@link #write}.
   */
  async runMessageAction(
    menuToken: string,
    actionId: string,
    timeoutSeconds?: number
  ): Promise<void> {
    await this.#write('Log in to YouTube to use chat actions', async (use) => {
      const response = await use().actions.execute('live_chat/get_item_context_menu', {
        params: menuToken,
        parse: false
      })
      const menuEndpoint = findActionEndpoint(response.data, actionId)
      if (menuEndpoint === undefined) {
        throw new Error('That action is no longer available')
      }
      const endpoint = resolveConfirmDialog(menuEndpoint)
      if (endpoint === undefined) {
        throw new Error('YouTube changed how this action works — nothing was done')
      }
      // Remove / hide carry a direct moderate endpoint. A timeout instead opens a duration dialog
      // whose options each hold YouTube's own per-duration moderate params; pick the chosen one.
      const params =
        timeoutSeconds !== undefined
          ? timeoutParams(endpoint, timeoutSeconds)
          : moderationParams(endpoint)
      if (params === undefined && timeoutSeconds !== undefined) {
        throw new Error('That timeout duration is no longer available')
      }
      const yt = use()
      if (params !== undefined) {
        this.#log(`running moderation action ${actionId} via live_chat/moderate`)
        await this.#moderateOrThrow(yt, params)
        return
      }
      this.#log(`running message action ${actionId}`)
      await this.#dispatch(() =>
        new YTNodes.NavigationEndpoint(endpoint).call(yt.actions, { parse: false })
      )
    })
  }

  /**
   * Hide a message's author on this channel with nobody confirming it (pre-ban). Stricter than
   * {@link runMessageAction}: the menu is read again and must hold exactly one item that is
   * provably hide-user (see {@link unattendedHideParams}), otherwise nothing is sent (`refused`).
   * `proceed` is asked once that menu is in hand, immediately before the request, and a false
   * answer sends nothing (`abandoned`). Only that item's own token is POSTed to
   * `live_chat/moderate`; no dialog is confirmed and no other endpoint is run. Throws like
   * {@link runMessageAction}.
   */
  async runUnattendedHide(menuToken: string, proceed: () => boolean): Promise<UnattendedBanResult> {
    return this.#write('Log in to YouTube to use chat actions', async (use) => {
      const response = await use().actions.execute('live_chat/get_item_context_menu', {
        params: menuToken,
        parse: false
      })
      const params = unattendedHideParams(response.data)
      if (params === undefined) {
        this.#log('unattended hide refused: the menu has no single hide-user item')
        return 'refused'
      }
      const yt = use()
      if (!proceed()) {
        return 'abandoned'
      }
      this.#log('running unattended hide via live_chat/moderate')
      return (await this.#moderate(yt, params)) ? 'sent' : 'unconfirmed'
    })
  }

  /**
   * Run a held-for-review message's inline action (its {@link HeldAction.token}, an opaque encoding
   * of YouTube's own button endpoint). A held review button carries a `moderateLiveChatEndpoint`
   * whose params the web client POSTs to `live_chat/moderate`; replay that exactly. A token that does
   * not resolve to such params is rejected — never executed as an arbitrary endpoint — so a forged
   * token or YouTube shape drift can't drive the authed account to an unintended endpoint. Throws
   * with a user-facing message on failure; failure modes of the session are those of
   * {@link #write}.
   */
  async runHeldAction(token: string): Promise<void> {
    if (this.#session === undefined) {
      throw new Error('Log in to YouTube to use chat actions')
    }
    const endpoint = decodeHeldToken(token)
    const params = endpoint === undefined ? undefined : deepModerationParams(endpoint)
    if (params === undefined) {
      throw new Error('That action is no longer available')
    }
    await this.#write('Log in to YouTube to use chat actions', async (use) => {
      const yt = use()
      this.#log('running held action via live_chat/moderate')
      await this.#moderateOrThrow(yt, params)
    })
  }

  /**
   * POST one moderation token to `live_chat/moderate` through {@link #dispatch}. True only when
   * YouTube's answer carries its success marker ({@link moderateConfirmed}); a 2xx without it may or
   * may not have taken effect.
   */
  async #moderate(yt: Innertube, params: string): Promise<boolean> {
    const response = await this.#dispatch(() =>
      yt.actions.execute('live_chat/moderate', { params, parse: false })
    )
    return moderateConfirmed(response.data)
  }

  /** {@link #moderate} for an action someone asked for: an unconfirmed answer is said, not hidden. */
  async #moderateOrThrow(yt: Innertube, params: string): Promise<void> {
    if (!(await this.#moderate(yt, params))) {
      throw new DeliveryUnknownError(new Error('live_chat/moderate answered without success'))
    }
  }

  /**
   * Whether the signed-in user is currently blocked from chatting on a live video, and why.
   * Returns the restriction text (e.g. "Subscribers-only mode") when YouTube would reject a send,
   * or undefined when the user can chat or we can't tell. Probed from an authenticated
   * `get_live_chat`, whose action panel reflects the requesting account — so it captures
   * subscribers-only / members-only chat that a logged-out read can't see. A probe failure must not
   * block sending (the send path still reports a held message), so it degrades to undefined; a
   * refused probe is retried once if {@link #afterAuthError} refreshed the session.
   */
  async checkSendRestriction(continuation: string): Promise<string | undefined> {
    return this.#read<string | undefined>(undefined, async (yt) => {
      const response = await yt.actions.execute('live_chat/get_live_chat', {
        continuation,
        parse: false
      })
      return restrictionReason(response.data as RawChatRestriction)
    })
  }

  /**
   * The live-chat initial snapshot, fetched as the signed-in moderator from the `live_chat` HTML
   * page (`ytInitialData`) — the same data the browser's chat iframe loads. The reader extracts the
   * "Moderation activity" continuation from this snapshot and switches its polling to it, so the
   * held-for-review queue keeps arriving. The shape matches a `get_live_chat` response
   * (`continuationContents.liveChatContinuation`), so the reader processes it identically. The
   * brand-channel page id rides in the URL (as on the browser's chat iframe) so the page renders the
   * moderator's view. `epoch` is the identity the caller is connecting as: undefined is returned
   * when it is no longer current (before or after the fetch), when logged out, and on any failure —
   * the reader then just polls the API. A refused page is retried once if {@link #afterAuthError}
   * refreshed the session.
   */
  async fetchLiveChatBootstrap(
    continuation: string,
    epoch: number,
    videoId?: string
  ): Promise<unknown | undefined> {
    const session = this.#session
    if (session === undefined || session.identityEpoch !== epoch) {
      return undefined
    }
    try {
      const page = await this.#liveChatPage(session, continuation, videoId)
      if (page === undefined) {
        return undefined
      }
      if (page.html === undefined) {
        this.#log(`live_chat bootstrap: HTTP ${page.status}`)
        return undefined
      }
      const data = extractYtInitialData(page.html)
      if (epoch !== this.#identityEpoch) {
        return undefined
      }
      if (data === undefined) {
        this.#log('live_chat bootstrap: no ytInitialData in page')
        return undefined
      }
      if (this.#debug) {
        // Serializing the whole page snapshot is only for the diagnostic count — skip it otherwise.
        const held = (JSON.stringify(data).match(/liveChatAutoModMessageRenderer/g) ?? []).length
        this.#log(`live_chat bootstrap: loaded (${held} held-for-review item(s))`)
      }
      return data
    } catch (error) {
      this.#log(`live_chat bootstrap failed: ${error instanceof Error ? error.message : error}`)
      return undefined
    }
  }

  /**
   * The `live_chat` page for `session`; after an HTTP 401/403, the page of one more attempt on
   * the refreshed session, or undefined when there is no refreshed session to try.
   */
  async #liveChatPage(
    session: Session,
    continuation: string,
    videoId: string | undefined
  ): Promise<LiveChatPage | undefined> {
    const page = await this.#fetchLiveChatPage(session, continuation, videoId)
    if (page.status !== 401 && page.status !== 403) {
      return page
    }
    if ((await this.#afterAuthError(session)) !== 'retry') {
      return undefined
    }
    const rebuilt = this.#session
    if (rebuilt === undefined || rebuilt.identityEpoch !== session.identityEpoch) {
      return undefined
    }
    return this.#fetchLiveChatPage(rebuilt, continuation, videoId)
  }

  /**
   * One GET of the `live_chat` page, headers and body together inside
   * {@link BOOTSTRAP_TIMEOUT_MS}: past it the request is aborted and this rejects, whether the
   * connection never answered or the body stopped arriving.
   */
  async #fetchLiveChatPage(
    session: Session,
    continuation: string,
    videoId: string | undefined
  ): Promise<LiveChatPage> {
    const pageId =
      session.selectedId === DEFAULT_CHANNEL
        ? ''
        : `&pageId=${encodeURIComponent(session.selectedId)}`
    const query = `continuation=${encodeURIComponent(continuation)}${pageId}`
    const url = `https://www.youtube.com/live_chat?${query}`
    // Mirror the browser's plain navigation GET (HTML Accept + watch-page Referer), not an
    // XHR/iframe.
    const headers: Record<string, string> = {
      'User-Agent': this.#userAgent,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-GB,en;q=0.9'
    }
    if (videoId !== undefined) {
      headers['Referer'] = `https://www.youtube.com/live/${videoId}`
    }
    // This GET sits on the critical path that gates the reader's first poll. A hung connection
    // or a body that stalls would never reject, so bound both: on timeout the abort makes the
    // fetch reject (and ends a body still being read) and the reader falls back to plain polling.
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort()
    }, BOOTSTRAP_TIMEOUT_MS)
    try {
      const response = await this.#makeFetch(session.jar)(url, {
        headers,
        signal: controller.signal
      })
      if (!response.ok) {
        return { status: response.status }
      }
      const html = await unlessAborted(response.text(), controller.signal)
      return { status: response.status, html }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * The chat's proprietary emoji catalog, fetched as the signed-in user — the emoji picker rides on
   * the authenticated message-input renderer, which the anonymous reader never sees. Returns an
   * empty list when logged out or on any failure (the picker just won't list YouTube emojis). A
   * refused read is retried once if {@link #afterAuthError} refreshed the session.
   */
  async getEmojiCatalog(continuation: string): Promise<YouTubeEmoji[]> {
    return this.#read<YouTubeEmoji[]>([], async (yt) => {
      const response = await yt.actions.execute('live_chat/get_live_chat', {
        continuation,
        parse: false
      })
      const emojis = collectEmojis(response.data)
      this.#log(`emoji catalog — ${emojis.length} emojis`)
      return emojis
    })
  }

  /**
   * Run a write (a send, a moderation action, a held-queue action) as the session that is current
   * when it starts. `operation` calls `use()` for the client after every await and right before
   * each request: it throws `SessionChangedError` once the login, logout or channel selection has
   * changed, so a write never goes out as another identity, and it picks up a client that a
   * same-identity refresh installed meanwhile.
   *
   * A write refused with HTTP 401/403 was not acted on (ASSUMPTION from HTTP semantics: the server
   * refuses before acting). A 403 also refuses a signed-in account that may not do this here (a
   * chat it does not moderate), so the account menu is asked first: unless it reports the session
   * signed out, a user-facing refusal is thrown and nothing is rotated. A 401, or a 403 on a session
   * reported signed out, is run once more after a recovery of the same identity succeeded;
   * otherwise it throws: `SessionChangedError` if the login changed, the session-expired message if
   * the recovery found the session dead, a try-again message if the session couldn't be refreshed
   * or the write is refused again. Only a recovery ends the login, never the write itself. Other
   * errors (`DeliveryUnknownError`, a held or rejected send, an unavailable action) pass unchanged.
   */
  async #write<T>(
    loggedOutMessage: string,
    operation: (use: () => Innertube) => Promise<T>
  ): Promise<T> {
    const bound = this.#session
    if (bound === undefined) {
      throw new Error(loggedOutMessage)
    }
    const epoch = bound.identityEpoch
    let used = bound
    const use = (): Innertube => {
      const session = this.#session
      if (session === undefined || session.identityEpoch !== epoch) {
        throw new SessionChangedError()
      }
      used = session
      return session.authed
    }
    try {
      return await operation(use)
    } catch (error) {
      if (!isAuthError(error)) {
        throw error
      }
      if (
        httpStatusOf(error) === 403 &&
        (await this.checkSignIn(leaseOf(used), true)) !== 'signed-out'
      ) {
        this.#log('write refused (403) on a session not reported signed out — the refusal stands')
        throw new Error(REFUSED_MESSAGE)
      }
      this.#log('write rejected (auth) — recovering the session before one retry')
      await this.#recoverForWrite(epoch, used.clientGen)
    }
    try {
      return await operation(use)
    } catch (error) {
      throw isAuthError(error) ? new Error(REJECTED_MESSAGE) : error
    }
  }

  /** Returns once the identity `epoch` has a client newer than `clientGen`; throws otherwise. */
  async #recoverForWrite(epoch: number, clientGen: number): Promise<void> {
    const outcome = await this.#recover(epoch, clientGen)
    if (outcome === 'recovered') {
      return
    }
    if (outcome === 'superseded') {
      throw new SessionChangedError()
    }
    throw new Error(outcome === 'expired' ? EXPIRED_MESSAGE : REJECTED_MESSAGE)
  }

  /**
   * Dispatch a write request. An HTTP answer below 500 passes through as it is (YouTube answered).
   * No answer at all (a network error, an abort, a timeout, an unreadable body) or a 5xx becomes
   * `DeliveryUnknownError`: the write may have taken effect, so nothing replays it.
   */
  async #dispatch<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request()
    } catch (error) {
      const status = httpStatusOf(error)
      if (status !== undefined && status < 500) {
        throw error
      }
      throw new DeliveryUnknownError(error)
    }
  }

  /**
   * Run a best-effort authed read (the per-message action menu, send-restriction probe, emoji
   * catalog) as the session that is current when it starts. Returns `fallback` when logged out, on
   * any failure, and when the login changed before the answer arrived (data read as one identity is
   * never handed to another). A read refused with HTTP 401/403 is retried once if
   * {@link #afterAuthError} refreshed the session. Never throws.
   */
  async #read<T>(fallback: T, operation: (yt: Innertube) => Promise<T>): Promise<T> {
    const session = this.#session
    if (session === undefined) {
      return fallback
    }
    const epoch = session.identityEpoch
    try {
      const result = await operation(session.authed)
      return epoch === this.#identityEpoch ? result : fallback
    } catch (error) {
      if (!isAuthError(error) || (await this.#afterAuthError(session)) !== 'retry') {
        return fallback
      }
    }
    const rebuilt = this.clientForEpoch(epoch)
    if (rebuilt === undefined) {
      return fallback
    }
    try {
      const result = await operation(rebuilt)
      return epoch === this.#identityEpoch ? result : fallback
    } catch {
      return fallback
    }
  }

  /**
   * Decide what an HTTP 401/403 on a read made with `session` means. YouTube refuses some reads to
   * signed-in accounts (the moderator panel, for everyone who doesn't moderate), so the account
   * menu is asked first: `signed-in` → the refusal stands, nothing is rotated; `unknown` →
   * `failed`; `signed-out` → the shared recovery runs, and `retry` says a refreshed client is
   * installed (at once, when a recovery replaced `session`'s client while the read was in flight).
   * `identity-changed` when the login changed meanwhile, `logged-out` when the recovery found the
   * session dead and ended it.
   */
  async #afterAuthError(session: Session): Promise<AuthErrorVerdict> {
    const lease = leaseOf(session)
    const current = this.#session
    if (current?.identityEpoch === lease.identityEpoch && current.clientGen > lease.clientGen) {
      return 'retry'
    }
    const evidence = await this.checkSignIn(lease, true)
    if (this.#identityEpoch !== lease.identityEpoch) {
      return 'identity-changed'
    }
    if (evidence !== 'signed-out') {
      return evidence === 'signed-in' ? 'signed-in' : 'failed'
    }
    return VERDICT_BY_RECOVERY[await this.#recover(lease.identityEpoch, lease.clientGen)]
  }

  /**
   * Refresh the session after a request that anyone may make (a live-chat poll) was refused with
   * HTTP 401/403 for the identity `epoch`: that can only mean stale cookies, so the shared
   * recovery is joined, or started, without asking the account menu first. Does nothing when
   * `epoch` is no longer the current identity or its rotation is in cooldown. Like every recovery
   * it ends the login only when the rotated session is reported signed out with no transport
   * error. Never throws.
   */
  async recoverSession(epoch: number): Promise<void> {
    const session = this.#session
    if (session === undefined || session.identityEpoch !== epoch) {
      return
    }
    await this.#recover(epoch, session.clientGen)
  }

  /**
   * Get the identity `epoch` a client newer than `clientGen`: `recovered` at once if it already has
   * one, else the outcome of the one recovery in flight, started here if none is. `cooldown`,
   * without rotating, when this identity started a rotation less than {@link ROTATION_COOLDOWN_MS}
   * ago (rotating is single-use and invalidates the browser's copy of the token). The recovery runs
   * with the caller's ambient request signal cleared: every caller shares it.
   */
  #recover(epoch: number, clientGen: number): Promise<RecoveryOutcome> {
    const session = this.#session
    if (session === undefined || epoch !== this.#identityEpoch) {
      return Promise.resolve('superseded')
    }
    if (session.clientGen > clientGen) {
      return Promise.resolve('recovered')
    }
    if (this.#recovery !== undefined) {
      return this.#recovery
    }
    if (Date.now() - this.#lastRotationAt < ROTATION_COOLDOWN_MS) {
      return Promise.resolve('cooldown')
    }
    this.#lastRotationAt = Date.now()
    const intent = this.#intentSeq
    const recovery: Promise<RecoveryOutcome> = withRequestSignal(undefined, () =>
      this.#runRecovery(session, intent)
    )
      .catch((error: unknown): RecoveryOutcome => {
        this.#log(`recovery failed: ${error instanceof Error ? error.message : error}`)
        return 'failed'
      })
      .finally(() => {
        if (this.#recovery === recovery) {
          this.#recovery = undefined
        }
      })
    this.#recovery = recovery
    return recovery
  }

  /**
   * Refresh `session`: rotate the cookies in its own jar, which its clients keep sending from and
   * which keeps every cookie YouTube sets meanwhile (stored by {@link #makeFetch} while `session`
   * is current), rebuild its clients from that jar, and ask YouTube whether the rebuilt base
   * client is signed in. Rotating changes only the `SIDCC` and `PSIDTS` cookies, never the
   * `SAPISID` the clients sign their requests with, so the clients in use keep working on the
   * rotated jar. Then, only if the identity is still `session`'s and no login, logout or channel
   * switch has started:
   * - signed in → install the rebuilt clients as the next `clientGen` and persist the cookies
   *   (`recovered`; the identity is unchanged, so nothing is announced);
   * - signed out, with no transport error during the rotation → the session is dead: end it
   *   (`expired`);
   * - anything else (a network failure, a timeout, clients that could not be rebuilt, an
   *   unconfirmed sign-in) → `failed`: the session and its client stay, with the cookies YouTube
   *   set in its jar.
   */
  async #runRecovery(session: Session, intent: number): Promise<RecoveryOutcome> {
    this.#log('rotating cookies and rebuilding the session')
    const rotation = await this.#step(() => this.#rotateCookies(session.jar)).catch(
      (): RotationOutcome => 'transport-error'
    )
    const rebuilt = await this.#rebuildClients(session.jar, session.selectedId).catch(
      (error: unknown) => {
        this.#log(`session rebuild failed: ${error instanceof Error ? error.message : error}`)
        return undefined
      }
    )
    const evidence = rebuilt === undefined ? 'unknown' : await this.#signInOf(rebuilt.base)
    if (this.#identityEpoch !== session.identityEpoch) {
      return 'superseded'
    }
    if (this.#intentSeq !== intent || this.#session !== session) {
      return 'failed'
    }
    if (evidence === 'signed-in' && rebuilt !== undefined) {
      this.#clientGen += 1
      this.#session = { ...session, ...rebuilt, clientGen: this.#clientGen }
      this.#persist()
      return 'recovered'
    }
    if (evidence === 'signed-out' && rotation !== 'transport-error') {
      this.#log('the rotated session is signed out — ending the login')
      this.#expire()
      return 'expired'
    }
    return 'failed'
  }

  /** The base and selected-channel clients for `jar`, each built under its own step deadline. */
  async #rebuildClients(
    jar: Map<string, string>,
    selectedId: string
  ): Promise<Pick<Candidate, 'base' | 'authed'>> {
    const base = await this.#step(() => this.#createAuthed(jar))
    const authed =
      selectedId === DEFAULT_CHANNEL
        ? base
        : await this.#step(() => this.#createAuthed(jar, selectedId))
    return { base, authed }
  }

  /** The session is dead: drop it and its stored cookies, and announce the identity change. */
  #expire(): void {
    this.#session = undefined
    this.#phase = 'logged-out'
    this.#store.delete(STORE_KEY)
    this.#identityChanged()
  }

  /** Unconditional stdout line for send tracing (gated at the call site by sendDebug()). */
  #sendLog(message: string): void {
    console.log(`[send] youtube: ${message}`)
  }

  /** Fallback when the caller doesn't know the stream's channel id: fetch it (slow path). */
  async #fetchChannelId(yt: Innertube, videoId: string): Promise<string> {
    const trace = sendDebug()
    const infoStartedAt = trace ? performance.now() : 0
    const info = await yt.getInfo(videoId)
    if (trace) {
      this.#sendLog(
        `getInfo fallback (no channelId) ${Math.round(performance.now() - infoStartedAt)}ms`
      )
    }
    if (!info.livechat) {
      throw new Error('This stream has no live chat')
    }
    const channelId = info.basic_info.channel_id
    if (channelId === undefined) {
      throw new Error("Could not determine this stream's channel — try again")
    }
    return channelId
  }

  /**
   * Throw a user-facing error when the raw send_message response shows the message was not
   * delivered: a *held* message echoes a `dimChatItemAction` (YouTube telling its client to dim the
   * optimistic copy it showed), and an explicit error payload is a rejection. Anything else on an
   * HTTP-ok response counts as posted (see {@link classifySendResponse}) — reporting a delivered
   * message as failed invites duplicate resends.
   */
  #confirmDelivery(data: unknown): void {
    const outcome = classifySendResponse(data)
    if (outcome.kind === 'held') {
      this.#log('send held by YouTube (dim-chat-item echo)')
      throw new Error(
        'YouTube held your message — it was not posted (held for review, a duplicate, or sent too fast)'
      )
    }
    if (outcome.kind === 'rejected') {
      this.#log(`send rejected by YouTube — ${outcome.message ?? 'no error message'}`)
      throw new Error(
        outcome.message === undefined
          ? 'YouTube returned an error — delivery is unconfirmed, check the chat before resending'
          : `YouTube rejected your message: ${outcome.message}`
      )
    }
  }

  /**
   * Build an authenticated InnerTube bound to `jar`; does not mutate live state. Refuses a jar
   * youtubei.js itself sees as not logged in (the identity cookies are missing); a jar it accepts
   * is not thereby signed in — see {@link #signInOf}. `onBehalfOfUser` (a channel page id) makes
   * write actions post as that brand channel.
   */
  async #createAuthed(jar: Map<string, string>, onBehalfOfUser?: string): Promise<Innertube> {
    const visitorData = this.#getVisitorData()
    // Never enable player retrieval / session caching / OAuth here without an explicit cache
    // directory under userData: youtubei.js's default cache path resolves inside app.asar
    // (read-only), so it works in dev but crashes every packaged build on first write.
    const yt = await Innertube.create({
      cookie: jarString(jar),
      user_agent: this.#userAgent,
      retrieve_player: false,
      fetch: this.#makeFetch(jar),
      ...(visitorData !== undefined ? { visitor_data: visitorData } : {}),
      ...(onBehalfOfUser !== undefined ? { on_behalf_of_user: onBehalfOfUser } : {})
    })
    if (!yt.session.logged_in) {
      throw new NotLoggedInError()
    }
    return yt
  }

  /**
   * Fetch bound to a specific jar: sends it (so rotated cookies go out) and captures
   * `Set-Cookie` back into it. Persists only when `jar` is the current session's jar, so a
   * candidate being validated and a replaced session never write over the stored cookies.
   * youtubei.js bakes its own copy of the cookie at create time and derives the SAPISIDHASH from
   * it, so when a rotation here diverges from that copy, writes 401 — the recovery rebuilds the
   * clients from the refreshed cookies.
   */
  #makeFetch(jar: Map<string, string>): typeof fetch {
    return async (input, init) => {
      // A caller whose deadline already passed gets no request: nothing is traced or sent for it.
      // `proxiedFetch` merges the ambient signal into the request and checks again at dispatch.
      currentRequestSignal()?.throwIfAborted()
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined)
      )
      // Attach the Google session cookies (and accept Set-Cookie back) only for YouTube hosts,
      // so a cross-origin redirect or future reuse of this instance can't leak the jar elsewhere.
      const youtube = isYouTubeRequest(input)
      const cookie = jarString(jar)
      if (youtube && cookie !== '') {
        headers.set('Cookie', cookie)
      }
      // Isolate the send_message request's network time from youtubei.js's surrounding
      // param-building and response parse (`parse: true`), to see how much of the send is YouTube.
      const traceSend = sendDebug() && /\/live_chat\/send_message/.test(requestUrl(input))
      const fetchStartedAt = traceSend ? performance.now() : 0
      if (traceSend) {
        // The shape of the rich message being sent (text and emoji segment counts), whichever
        // path built it.
        this.#sendLog(`send_message body ${sendBodySummary(init?.body)}`)
      }
      // Pass `init` through (body, method, signal, ...). youtubei.js calls this
      // fetch as fetch(request, { body: contextInjectedBody, ... }); dropping init
      // would send a body without the required InnerTube `context`, breaking sends.
      const response = await proxiedFetch(input, { ...init, headers })
      if (traceSend) {
        // Flag whether the request tunneled through a debugging proxy (PROXY_URL): a local
        // TLS-intercepting proxy adds latency to every request, including this send.
        const proxy = redactedProxyUrl()
        const route = proxy !== undefined ? `via proxy ${proxy}` : 'direct'
        const ms = Math.round(performance.now() - fetchStartedAt)
        this.#sendLog(`network only (send_message fetch) ${ms}ms [${route}]`)
      }
      // Merge Set-Cookie only when both the request and the final response are YouTube hosts,
      // so a redirect to another origin can't inject cookies into the persisted Google jar.
      if (youtube && isYouTubeRequest(response.url)) {
        const setCookies = response.headers.getSetCookie?.() ?? []
        const changed = setCookies.length > 0 ? applySetCookies(jar, setCookies) : []
        if (changed.length > 0 && jar === this.#session?.jar) {
          this.#persist()
          this.#log(`cookies rotated: ${changed.join(', ')}`)
        }
      }
      return response
    }
  }

  /**
   * Refresh the rotating session cookies (`__Secure-1PSIDTS`/`__Secure-3PSIDTS`) in `jar` via
   * YouTube's RotateCookies endpoint — the only way to keep a pasted session alive like a browser.
   * A one-time token is read from the RotateCookiesPage JS, then POSTed to RotateCookies; the
   * fresh `Set-Cookie` is captured into `jar` by `#makeFetch`. `rotated` when both requests were
   * answered OK; `rejected` when YouTube answered but would not rotate (HTTP 401/403, or a page
   * without a token); `transport-error` when it could not be asked (a network failure, a timeout,
   * any other HTTP status) — the one outcome that says nothing about the session.
   */
  async #rotateCookies(jar: Map<string, string>): Promise<RotationOutcome> {
    const fetcher = this.#makeFetch(jar)
    try {
      const page = await fetcher(ROTATE_PAGE_URL, { headers: { 'User-Agent': this.#userAgent } })
      if (!page.ok) {
        this.#log(`rotate: RotateCookiesPage ${page.status}`)
        return rotationFailure(page.status)
      }
      const token = /init\(\s*['"](-?\d+)['"]/.exec(await page.text())?.[1]
      if (token === undefined) {
        this.#log('rotate: no rotation token found')
        return 'rejected'
      }
      const result = await fetcher(ROTATE_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://www.youtube.com',
          'User-Agent': this.#userAgent
        },
        body: JSON.stringify([null, token, 1])
      })
      await result.body?.cancel().catch(() => {
        // ignore
      })
      this.#log(`rotate: RotateCookies ${result.status}`)
      return result.ok ? 'rotated' : rotationFailure(result.status)
    } catch (error) {
      this.#log(`rotate failed: ${error instanceof Error ? error.message : error}`)
      return 'transport-error'
    }
  }

  #persist(): void {
    const session = this.#session
    if (session === undefined) {
      return
    }
    const stored: StoredYouTube = { cookie: jarString(session.jar) }
    if (session.selectedId !== DEFAULT_CHANNEL) {
      stored.channelId = session.selectedId
    }
    this.#store.set(STORE_KEY, stored)
  }
}

/** A non-OK rotation answer: a refusal says the session is stale, anything else says nothing. */
function rotationFailure(status: number): RotationOutcome {
  return status === 401 || status === 403 ? 'rejected' : 'transport-error'
}

const PANEL_READ_BY_VERDICT: Record<Exclude<AuthErrorVerdict, 'retry'>, ChannelActivityRead> = {
  'signed-in': { kind: 'refused' },
  failed: { kind: 'failed' },
  'identity-changed': { kind: 'identity-changed' },
  'logged-out': { kind: 'logged-out' }
}

const VERDICT_BY_RECOVERY: Record<RecoveryOutcome, AuthErrorVerdict> = {
  recovered: 'retry',
  superseded: 'identity-changed',
  expired: 'logged-out',
  failed: 'failed',
  cooldown: 'failed'
}
