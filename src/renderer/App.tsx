import {
  type CSSProperties,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import {
  type AppSettings,
  type Author,
  type AuthState,
  type ChannelInfo,
  type ChatEvent,
  type ChatMessage,
  DEFAULT_SETTINGS,
  type AccountAgeSettings,
  type BanRule,
  type Favourite,
  type HiddenSevenTvSet,
  type HighlightRule,
  type ModerationRule,
  type Platform,
  type SendResult,
  type SettingsSaveResult
} from '@shared/model'
import { type RenderPrefs, RenderPrefsContext } from '@renderer/renderPrefs'
import { AddChannelModal } from '@renderer/components/AddChannelModal'
import { AddColumn } from '@renderer/components/AddColumn'
import { ChannelColumn } from '@renderer/components/ChannelColumn'
import { CombinedColumn } from '@renderer/components/CombinedColumn'
import { TabContextMenu, type TabContextMenuItem } from '@renderer/components/TabContextMenu'
import { ChatterStatsModal } from '@renderer/components/ChatterStatsModal'
import { statsAuthor } from '@renderer/chatterStatsView'
import { INITIAL_NOTES_VIEW, NotesLoader, type NotesView } from '@renderer/userNotes'
import { DonationThreadModal } from '@renderer/components/DonationThreadModal'
import { DonationsPanel } from '@renderer/components/DonationsPanel'
import {
  applyDonationEvents,
  applyDonationsSnapshot,
  type DonationsState,
  EMPTY_DONATIONS,
  unreadCount
} from '@renderer/donationsState'
import { ThreadModal } from '@renderer/components/ThreadModal'
import { buildThreadView } from '@renderer/threads'
import { SearchModal } from '@renderer/components/SearchModal'
import { ModalShell } from '@renderer/components/ModalShell'
import { MonitorComposer } from '@renderer/components/MonitorComposer'
import { UserActivityModal } from '@renderer/components/UserActivityModal'
import {
  keysToRollBack,
  rollBackSettings,
  saveErrorAfter,
  SettingsModal,
  SettingsSaveError
} from '@renderer/components/SettingsModal'
import { StatusBar } from '@renderer/components/StatusBar'
import { Titlebar } from '@renderer/components/Titlebar'
import { TwitchLoginModal } from '@renderer/components/TwitchLoginModal'
import { YouTubeChannelModal } from '@renderer/components/YouTubeChannelModal'
import { YouTubeLoginModal } from '@renderer/components/YouTubeLoginModal'
import { seenIdCapacity, SeenMessageIds } from '@renderer/chatEvents'
import { ingestChatBatch, type IngestResult } from '@renderer/chatIngestion'
import { BacklogGate } from '@renderer/backlogGate'
import { toggleFavourite, toggleHiddenSet } from '@renderer/favourites'
import { applyEventsToChannels, type MessageMap, resolveHeldMessage } from '@renderer/chatState'
import {
  DONATIONS_COLUMN_ID,
  FLAGGED_COLUMN_ID,
  insertAfter,
  moveColumnBy,
  moveColumnTo,
  reconcileColumnOrder,
  savedColumnOrder,
  type Column
} from '@renderer/columnOrder'
import { playPing, showPing } from '@renderer/ping'
import { isOnline } from '@renderer/status'
import {
  emoteLinkEntries,
  type OpenTabMenu,
  streamsTargetFor,
  withLinkMenu
} from '@renderer/tabMenu'
import { toggleEmoteLink } from '@shared/emoteLinks'
import { composerFor, focusContext, routesToComposer } from '@renderer/typeToFocus'
import { flaggedViewVisible } from '@renderer/moderation'
import { clearUnread, type UnreadLevel } from '@renderer/unread'
import type { JumpTarget } from '@renderer/useColumnFollow'
import { TabBar } from '@renderer/components/TabBar'
import { THEME_PALETTES } from '@renderer/theme'

const DEFAULT_COL_WIDTH = 340
const INITIAL_AUTH: AuthState = {
  twitch: { configured: false, loggedIn: false },
  youtube: { loggedIn: false, channels: [] },
  // Optimistic until main reports the real mode, so the UI doesn't flash a warning at startup.
  credentialStorage: 'encrypted'
}

/** Sending is enabled once logged in to that channel's platform and not blocked by a chat restriction. */
function canSendTo(channel: ChannelInfo, auth: AuthState): boolean {
  if (channel.platform === 'twitch') {
    return auth.twitch.loggedIn
  }
  return auth.youtube.loggedIn && channel.sendRestriction === undefined
}

export function App(): ReactElement {
  const [channels, setChannels] = useState<ChannelInfo[]>([])
  const [messages, setMessages] = useState<MessageMap>({})
  const [auth, setAuth] = useState<AuthState>(INITIAL_AUTH)
  const [prompt, setPrompt] = useState<
    { userCode: string; verificationUri: string; error?: string } | undefined
  >(undefined)
  const [authError, setAuthError] = useState<string | undefined>(undefined)
  const [youtubeModalOpen, setYouTubeModalOpen] = useState(false)
  const [channelModalOpen, setChannelModalOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [composerOpen, setComposerOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  // The author + chat whose user card ("User activity" view) is open, if any.
  const [userActivity, setUserActivity] = useState<
    { channelId: string; platform: Platform; author: Author } | undefined
  >(undefined)
  // The Super Chat reply thread that's open, if any.
  const [donationThread, setDonationThread] = useState<
    { channelId: string; threadToken: string; parentAuthor: string } | undefined
  >(undefined)
  // The Twitch reply thread that's open, if any (rebuilt from the channel's buffer by root id).
  // `replyToId` is the message its composer targets — the one the user opened the thread from, or
  // picked inside it; undefined means "no explicit pick", which targets the newest reply.
  const [threadView, setThreadView] = useState<
    { channelId: string; rootId: string; replyToId?: string } | undefined
  >(undefined)
  // Donations are owned by main and projected here; the tab's badge derives from this list.
  const [donations, setDonations] = useState<DonationsState>(EMPTY_DONATIONS)
  // The donations panel's streamer-chip selection ('all' or a streamer key); a view concern, not
  // part of the projected DonationsState.
  const [selectedStreamer, setSelectedStreamer] = useState<string | undefined>(undefined)
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // Latest settings for the stable onEvents handler (set up once on mount); kept current below.
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  // Refs the stable onEvents handler reads for tab-bar unread tracking — it's set up once in a
  // []-effect, so these must be refs (a closure would capture the first render's values).
  const layoutRef = useRef(settings.layout)
  layoutRef.current = settings.layout
  const activeIdRef = useRef<string | undefined>(undefined)
  const flaggedVisibleRef = useRef(false)
  // Settings keys the user edited before the persisted settings finished loading, so hydration
  // can adopt the stored values without clobbering those early edits (and an early edit can't
  // pin the whole session to defaults).
  const hydratedRef = useRef(false)
  const preHydrationEditsRef = useRef(new Set<string>())
  // Each settings save gets the next number, and each key remembers the save that last carried
  // it: a failed save rolls a key back only while no later edit has touched it.
  const settingsSaveSeqRef = useRef(0)
  const settingsEditSeqRef = useRef(new Map<keyof AppSettings, number>())
  // Why the last failed settings save failed; shown until dismissed or a later save succeeds.
  const [settingsSaveError, setSettingsSaveError] = useState<string | undefined>(undefined)
  // Columns opened or closed whose channel list couldn't be saved. No later save writes them, so
  // this stays until dismissed.
  const [channelWarning, setChannelWarning] = useState<string | undefined>(undefined)
  // Per-channel timestamp of the last highlight, so a column can flash when one of its users pings.
  const [pingedAt, setPingedAt] = useState<Record<string, number>>({})
  const autoPromptedRef = useRef(false)
  const ytLoggedInRef = useRef(false)
  const ytUserLogoutRef = useRef(false)
  const [order, setOrder] = useState<string[]>([])
  // The latest order for async callers: a discovery that resolves seconds later must insert into
  // the order as it is *now*, not the one captured when the request started.
  const orderRef = useRef<string[]>([])
  orderRef.current = order
  const [widths, setWidths] = useState<Record<string, number>>({})
  const [activeIdState, setActiveId] = useState<string | undefined>(undefined)
  // Per-column unread level for the tabs layout (none/activity/alert); transient, never persisted.
  const [unread, setUnread] = useState<ReadonlyMap<string, UnreadLevel>>(new Map())
  // The tab/header context menu, if open, and a count of its openings to match link answers by.
  const [tabMenu, setTabMenu] = useState<OpenTabMenu | undefined>(undefined)
  const tabMenuRequestRef = useRef(0)
  // Moderator notes by account, with where loading them stands. The loader owns the state (one
  // request at a time, events folded in); the editor stays off until the notes are known, so it
  // can't save over one unseen. It asks main only when told to: at mount, when a card is opened
  // while the notes are unavailable, and from the editor's Retry button.
  const [notesView, setNotesView] = useState<NotesView>(INITIAL_NOTES_VIEW)
  const [notesLoader] = useState(
    () => new NotesLoader(() => window.chat.getUserNotes(), setNotesView)
  )
  const retryNotes = useCallback((): void => {
    notesLoader.load()
  }, [notesLoader])
  // The YouTube column whose creator's chatter stats are open, if any.
  const [chatterStatsFor, setChatterStatsFor] = useState<
    { channelId: string; label: string } | undefined
  >(undefined)
  // Streams targets with a request in flight, so the menu item disables rather than double-fires.
  const [streamsInFlight, setStreamsInFlight] = useState<ReadonlySet<string>>(new Set())
  // Transient add-streams result note, per origin column id (tab menu / header context menu).
  const [columnNotes, setColumnNotes] = useState<Record<string, string>>({})
  // The latest "go to message"; only the target chat's column receives it, and clears it once
  // handled, so a column mounted again later (a tab switch, a layout change) doesn't repeat it.
  const [jumpTarget, setJumpTarget] = useState<JumpTarget | undefined>(undefined)
  const consumeJump = useCallback((seq: number): void => {
    setJumpTarget((prev) => (prev?.seq === seq ? undefined : prev))
  }, [])

  // Total messages received; StatusBar samples it at 1 Hz for the msg/s rate, so the per-second
  // re-render stays scoped there instead of cascading through the whole column tree.
  const messageCountRef = useRef(0)

  // Message ids already delivered, so a YouTube re-send/replay can't re-ring sounds, re-flash
  // columns, re-notify, or inflate the msg/s rate (chatState's in-buffer dedup stays as backstop).
  const seenIdsRef = useRef(new SeenMessageIds())

  // Live batches held until main's backlog is folded; a ref so a StrictMode remount (dev)
  // inherits batches the first mount already drained from the preload queue (see BacklogGate).
  const backlogGateRef = useRef(new BacklogGate())

  // Channels whose buffer trimming is paused because a column showing them is scrolled up,
  // keyed by the reporting column — a channel stays paused while any column holds it.
  const pausedByColumnRef = useRef(new Map<string, readonly string[]>())
  const reportScrollPause = useCallback((columnId: string, channelIds: readonly string[]): void => {
    if (channelIds.length === 0) {
      pausedByColumnRef.current.delete(columnId)
    } else {
      pausedByColumnRef.current.set(columnId, channelIds)
    }
  }, [])

  // Latched by the first row to review (held, or flagged for account age) and kept for the
  // session, so the flagged view doesn't unmount mid-review once that row ages out of the buffers.
  const [heldSeen, setHeldSeen] = useState(false)
  // Whether the settings load has settled (loaded, or failed and left on the defaults).
  const [settingsSettled, setSettingsSettled] = useState(false)

  // The buffers, tab levels, age-alert record and review latch as last committed. A batch is
  // folded in the event callback that delivers it, against these refs, and React is handed the
  // resulting values, never an updater function: StrictMode calls updaters and renders twice, and
  // a batch folded there would count, sound, flash and notify twice. Every writer of `messages`
  // and `unread` goes through the two commit functions, so the refs never fall behind the state.
  // Those touch only refs and state setters, so any render's copy of them is correct.
  const messagesRef = useRef<MessageMap>({})
  const unreadRef = useRef<ReadonlyMap<string, UnreadLevel>>(new Map())
  const ageAlertedRef = useRef<ReadonlySet<string>>(new Set())
  const reviewLatchedRef = useRef(false)
  function commitMessages(next: MessageMap): void {
    messagesRef.current = next
    setMessages(next)
  }
  function commitUnread(next: ReadonlyMap<string, UnreadLevel>): void {
    unreadRef.current = next
    setUnread(next)
  }

  // Fold one batch into the buffers and commit what it changed, once: drop already-delivered
  // messages, then let ingestChatBatch apply the rest and derive the alerts from the rows that
  // changed. A replay (main's backlog) restores rows and the review latch and alerts nothing.
  const ingest = useCallback(
    (events: ChatEvent[], replay: boolean): { fresh: ChatEvent[]; result: IngestResult } => {
      const current = settingsRef.current
      const fresh = seenIdsRef.current.filter(events, seenIdCapacity(current.bufferSize))
      const result = ingestChatBatch(messagesRef.current, fresh, {
        settings: current,
        paused: new Set([...pausedByColumnRef.current.values()].flat()),
        prevUnread: unreadRef.current,
        activeId: activeIdRef.current,
        flaggedColumnId: FLAGGED_COLUMN_ID,
        // The latch counts before the render that shows the view, so the next batch's review
        // items still raise its tab.
        wasFlaggedVisible: flaggedVisibleRef.current || reviewLatchedRef.current,
        ageAlerted: ageAlertedRef.current,
        suppressSideEffects: replay
      })
      commitMessages(result.messages)
      commitUnread(result.unread)
      ageAlertedRef.current = result.ageAlerted
      if (result.latchReviewPanel) {
        reviewLatchedRef.current = true
        setHeldSeen(true)
      }
      return { fresh, result }
    },
    []
  )

  // A live batch: commit it, then fire its effects here in the callback, once per batch.
  const applyLive = useCallback(
    (events: ChatEvent[]): void => {
      const { fresh, result } = ingest(events, false)
      if (result.auth !== undefined) {
        setAuth(result.auth)
      }
      messageCountRef.current += result.added
      setChannels((prev) => applyEventsToChannels(prev, fresh))
      setDonations((prev) => applyDonationEvents(prev, fresh))
      notesLoader.applyEvents(fresh)
      if (result.flashed.size > 0) {
        const now = Date.now()
        setPingedAt((prev) => {
          const next = { ...prev }
          for (const id of result.flashed) {
            next[id] = now
          }
          return next
        })
      }
      if (result.sound) {
        playPing()
      }
      if (result.notify !== undefined) {
        showPing(result.notify.title, result.notify.body)
      }
    },
    [ingest, notesLoader]
  )

  useEffect(() => {
    let active = true
    void window.chat.listChannels().then((list) => {
      if (active) {
        // Seed only if no channels event has populated state yet, so we don't clobber a fresher list.
        setChannels((prev) => (prev.length > 0 ? prev : list))
      }
    })
    void window.chat.getAuthState().then((state) => {
      if (active) {
        setAuth(state)
      }
    })
    void window.chat.getSettings().then(
      (loaded) => {
        // Adopt the persisted settings, but keep any key the user already edited while the load
        // was in flight — a slow load must never clobber an early edit (e.g. unticking a
        // highlight's sound right after launch).
        if (active) {
          hydratedRef.current = true
          setSettings((prev) => {
            const merged = { ...loaded } as unknown as Record<string, unknown>
            const edited = prev as unknown as Record<string, unknown>
            for (const key of preHydrationEditsRef.current) {
              merged[key] = edited[key]
            }
            return merged as unknown as AppSettings
          })
          setSettingsSettled(true)
        }
      },
      (error: unknown) => {
        // The stored settings are unavailable: chat still has to flow, on the defaults. The
        // failure itself stays unhandled, as it was, so it is reported and not swallowed.
        if (active) {
          setSettingsSettled(true)
        }
        throw error
      }
    )

    // Hold live batches until main's replay arrives (requested by the effect below once the
    // settings have loaded), so replayed history fills the buffers first and live messages append
    // after it. The replay restores rows without firing alert side effects: these lines were
    // alerted on first delivery, or predate this renderer. Tagging still runs so highlights and
    // the flagged review view survive a reload.
    const gate = backlogGateRef.current
    const foldReplay = (events: ChatEvent[]): void => {
      ingest(events, true)
    }
    const unsubscribe = window.chat.onEvents((events) => {
      gate.deliver(events, applyLive, foldReplay)
    })

    // The donations panel opens from main's durable store, not from the chat buffers.
    notesLoader.load()
    void window.chat
      .getDonations()
      .then((snapshot) => {
        if (active) {
          setDonations((prev) => applyDonationsSnapshot(prev, snapshot))
        }
      })
      .catch(() => {
        // Panel opens empty; live donations still arrive as events.
      })

    return () => {
      active = false
      unsubscribe()
    }
  }, [notesLoader, applyLive, ingest])

  // First processing waits for the settings load to settle and for the render that adopts it
  // (`settingsRef` is current by the time this effect runs), so the backlog and the batches held
  // meanwhile are tagged and alerted by the stored rules, not the defaults.
  useEffect(() => {
    if (!settingsSettled) {
      return
    }
    let active = true
    const gate = backlogGateRef.current
    // Main answers by sending its replay ring (startup backlog, crash-reload history) through the
    // event stream, where the gate folds it. If the request fails no replay will come, so the held
    // batches go out as live. After cleanup the gate stays armed for the remount's request.
    void window.chat.requestBacklog().catch(() => {
      if (active) {
        gate.release(applyLive)
      }
    })
    return () => {
      active = false
      gate.rearm()
    }
  }, [settingsSettled, applyLive])

  // Turning account-age flagging off forgets who was alerted, so flags raised after it is turned
  // back on alert again. (While it is off, ingestion records nobody.)
  const ageFlagging = settings.accountAge.enabled
  useEffect(() => {
    if (!ageFlagging) {
      ageAlertedRef.current = new Set()
    }
  }, [ageFlagging])

  useEffect(() => {
    if (auth.twitch.loggedIn) {
      setPrompt(undefined)
      setAuthError(undefined)
    }
  }, [auth.twitch.loggedIn])

  // Prompt for a channel once per login when the account can post as more than one and is
  // still on the default identity — a restored brand-channel choice is left untouched.
  useEffect(() => {
    if (!auth.youtube.loggedIn) {
      autoPromptedRef.current = false
      // A session drop closes the picker outright: leaving the flag set would keep the global
      // shortcuts disabled behind an invisible "modal" and pop the stale picker back up after
      // the next login.
      setChannelModalOpen(false)
      return
    }
    const onDefault = auth.youtube.selectedChannelId === 'default'
    if (!autoPromptedRef.current && onDefault && auth.youtube.channels.length > 1) {
      autoPromptedRef.current = true
      setChannelModalOpen(true)
    }
  }, [auth.youtube.loggedIn, auth.youtube.selectedChannelId, auth.youtube.channels.length])

  // If the YouTube session drops without the user logging out (expired/lost after a restart),
  // open the login modal so they can re-authenticate.
  useEffect(() => {
    const loggedIn = auth.youtube.loggedIn
    if (ytLoggedInRef.current && !loggedIn && !ytUserLogoutRef.current) {
      setYouTubeModalOpen(true)
    }
    ytLoggedInRef.current = loggedIn
    ytUserLogoutRef.current = false
  }, [auth.youtube.loggedIn])

  // The built-in flagged-messages view (see flaggedViewVisible): from launch when the setting asks,
  // otherwise once the moderation watchlist has a configured term or a YouTube automod "held for
  // review" message has appeared (only moderators receive those).
  const alwaysShowModeration = settings.alwaysShowModerationPanel
  const hasModerationRules = settings.moderation.rules.some((rule) => rule.pattern.trim() !== '')
  // `heldSeen` latches when a batch commits a row to review (see `ingest`) and stays for the
  // session, whatever shows the view meanwhile, so turning the setting off or removing the last
  // watchlist term later keeps a panel that had something to review.
  const flaggedVisible = flaggedViewVisible({
    alwaysShow: alwaysShowModeration,
    hasRules: hasModerationRules,
    heldSeen
  })
  flaggedVisibleRef.current = flaggedVisible
  // Every open chat feeds the flagged view; memoized so its merge isn't recomputed on every render.
  const allChannelIds = useMemo(() => channels.map((channel) => channel.id), [channels])
  const renderPrefs = useMemo<RenderPrefs>(
    () => ({
      embedGifs: settings.embedGifs,
      theme: settings.theme,
      notes: notesView.notes,
      notesStatus: notesView.status,
      ...(notesView.problem !== undefined ? { notesProblem: notesView.problem } : {}),
      retryNotes
    }),
    [settings.embedGifs, settings.theme, notesView, retryNotes]
  )

  const monitorIds = useMemo(
    () => new Set(settings.monitors.map((monitor) => monitor.id)),
    [settings.monitors]
  )
  // The persisted order is applied exactly once (after settings hydrate); later changes come only
  // from explicit moves, which write straight back to settings.
  const storedOrderAppliedRef = useRef(false)
  // Set when a failed save rolled `columnOrder` back: the next reconcile shows the saved order.
  const restoreSavedOrderRef = useRef(false)

  // Keep a local column order that survives status/channel updates within a session; reconcile
  // against the authoritative membership (chat channels from main + monitor views from settings +
  // the flagged view when moderation rules exist). Columns the user has placed (this session, or
  // persisted in settings.columnOrder) stay put; everything else slots in by the default rule —
  // flagged leftmost, monitors second, chats after (see columnOrder.ts).
  useEffect(() => {
    const membership = {
      flaggedVisible,
      donationsVisible: settings.donationsPanel,
      monitorIds,
      channelIds: channels.map((channel) => channel.id)
    }
    // The rollback replaced settings.columnOrder with main's copy, which re-ran this effect.
    if (restoreSavedOrderRef.current) {
      restoreSavedOrderRef.current = false
      setOrder(savedColumnOrder(membership, settingsRef.current.columnOrder))
      return
    }
    // Decide (and consume) the one-shot stored-order application here, not inside the updater:
    // StrictMode double-invokes updaters, and a ref mutation in the first pass would make the
    // second pass return the default order, dropping the persisted arrangement in development.
    const applyStored = !storedOrderAppliedRef.current && hydratedRef.current
    if (applyStored) {
      storedOrderAppliedRef.current = true
    }
    const stored = applyStored ? settingsRef.current.columnOrder : undefined
    setOrder((prev) => reconcileColumnOrder(prev, { ...membership, stored }))
  }, [channels, monitorIds, flaggedVisible, settings.columnOrder, settings.donationsPanel])

  // Chat columns and monitor views in one ordered list, so both move and reorder the same way.
  const orderedColumns = order
    .map((id): Column | undefined => {
      if (id === FLAGGED_COLUMN_ID) {
        return flaggedVisible ? { kind: 'flagged', id } : undefined
      }
      if (id === DONATIONS_COLUMN_ID) {
        return settings.donationsPanel ? { kind: 'donations', id } : undefined
      }
      const channel = channels.find((c) => c.id === id)
      if (channel !== undefined) {
        return { kind: 'channel', id, channel }
      }
      const monitor = settings.monitors.find((m) => m.id === id)
      if (monitor !== undefined) {
        return { kind: 'monitor', id, monitor }
      }
      return undefined
    })
    .filter((column): column is Column => column !== undefined)
  // Chat channels only, for the pickers (monitor composer, chat-log scope).
  const orderedChannels = orderedColumns.flatMap((column) =>
    column.kind === 'channel' ? [column.channel] : []
  )
  // The selected column: this session's pick if still present, else the tab restored from the last
  // session (tabs layout), else the leftmost column.
  const exists = (id: string | undefined): id is string =>
    id !== undefined && orderedColumns.some((column) => column.id === id)
  const activeId =
    (exists(activeIdState) ? activeIdState : undefined) ??
    (exists(settings.activeTabId) ? settings.activeTabId : undefined) ??
    orderedColumns[0]?.id
  const activeColumn = orderedColumns.find((column) => column.id === activeId)
  activeIdRef.current = activeId

  // Switching into the tabs layout starts with a clean slate — nothing is "unread" the moment you
  // arrive (every column was visible in scroll mode).
  useEffect(() => {
    if (settings.layout === 'tabs') {
      commitUnread(new Map())
    }
  }, [settings.layout])

  // An explicit move persists the whole arrangement, so it survives restarts; unmoved columns keep
  // slotting in by the default rule. Both the ±1 step (buttons / Alt+Arrow) and the drag-to-index
  // (tab bar) route through here so scroll and tabs share one ordering source of truth.
  function commitOrder(next: string[]): void {
    if (next === order) {
      return
    }
    setOrder(next)
    updateSettings({ columnOrder: next })
  }

  function moveColumn(id: string, direction: -1 | 1): void {
    commitOrder(moveColumnBy(order, id, direction))
  }

  /** Drag-to-reorder a tab to a target index (its position once removed). */
  function moveColumnToIndex(id: string, toIndex: number): void {
    commitOrder(moveColumnTo(order, id, toIndex))
  }

  // Show a transient note on a column's header (tab-menu add-streams feedback), auto-clearing after
  // a few seconds — mirrors ChannelColumn's own streamsNote timing for the ⤓ button.
  function showColumnNote(columnId: string, note: string): void {
    setColumnNotes((prev) => ({ ...prev, [columnId]: note }))
    setTimeout(() => {
      setColumnNotes((prev) => {
        if (prev[columnId] !== note) {
          return prev // a newer note already replaced it
        }
        const next = { ...prev }
        delete next[columnId]
        return next
      })
    }, 5000)
  }

  // Run the tab/header menu's "add this streamer's other streams": adds the columns, inserts them
  // right after the tab/column that opened the menu, and reports the result as a transient note.
  async function addStreamsFromMenu(originColumnId: string, target: string): Promise<void> {
    setStreamsInFlight((prev) => new Set(prev).add(target))
    try {
      const result = await window.chat.addYouTubeStreams(target, originColumnId)
      if (result.ok) {
        commitOrder(insertAfter(orderRef.current, originColumnId, result.channelIds))
        showColumnNote(originColumnId, `added ${result.added}/${result.total} streams`)
        showChannelWarning(result.warning)
      } else {
        showColumnNote(originColumnId, result.error)
      }
    } finally {
      setStreamsInFlight((prev) => {
        const next = new Set(prev)
        next.delete(target)
        return next
      })
    }
  }

  /** Forget every collected donation, main's store and this view alike; the list restarts empty. */
  function clearDonations(): void {
    void window.chat.clearDonations().then(() => {
      setDonations((prev) => ({ ...prev, donations: [] }))
    })
  }

  /**
   * The tab/header menu's "count this streamer's donations" item: a toggle on the streamer key, so
   * every open chat of that streamer — on either platform — counts as one. A YouTube column opened
   * by video id has no certain key until its creator resolves, so the item waits for that.
   */
  function donationItem(channel: ChannelInfo): TabContextMenuItem {
    const key = channel.streamerKey
    const ready =
      channel.platform === 'twitch' ||
      channel.id.startsWith('youtube:@') ||
      channel.creatorId !== undefined
    if (!ready) {
      return { label: 'Count donations', disabled: true, hint: 'resolving…', onSelect: () => {} }
    }
    const counted = settings.donationStreamers.includes(key)
    return {
      label: counted ? `Stop counting ${key}'s donations` : `Count ${key}'s donations`,
      disabled: false,
      onSelect: () => {
        setTabMenu(undefined)
        updateSettings({
          donationStreamers: counted
            ? settings.donationStreamers.filter((entry) => entry !== key)
            : [...settings.donationStreamers, key]
        })
      }
    }
  }

  /** The tab/header menu's "chatter stats" item for a YouTube chat (its creator's regulars). */
  function chatterStatsItem(channel: ChannelInfo): TabContextMenuItem {
    return {
      label: 'Chatter stats',
      disabled: false,
      onSelect: () => {
        setTabMenu(undefined)
        setChatterStatsFor({ channelId: channel.id, label: channel.label })
      }
    }
  }

  /** Open the tab/header context menu for a chat column's channel (right-click on a tab or header). */
  function openTabMenu(channel: ChannelInfo, x: number, y: number): void {
    tabMenuRequestRef.current += 1
    const request = tabMenuRequestRef.current
    setTabMenu({ channel, anchor: { x, y }, request })
    // Ask main what this column can link its emotes with; the answer lands only on this opening.
    window.chat.getEmoteLinkMenu(channel.id).then(
      (links) => {
        setTabMenu((open) => withLinkMenu(open, request, links))
      },
      () => {
        // Shown as a disabled entry saying so; reopening the menu asks again.
        setTabMenu((open) => withLinkMenu(open, request, 'failed'))
      }
    )
  }

  /**
   * The tab/header menu's emote-link items: link the column's channel with an open channel on the
   * other platform, or unlink a manual link, through the settings against the latest list.
   */
  function emoteLinkItems(menu: OpenTabMenu): TabContextMenuItem[] {
    const own = typeof menu.links === 'object' ? menu.links.scope : undefined
    return emoteLinkEntries(menu.links, settings.emoteLinks.length).map((entry) => {
      const target = entry.scope
      return {
        id: entry.id,
        label: entry.label,
        disabled: entry.disabled,
        hint: entry.hint,
        onSelect:
          own === undefined || target === undefined
            ? () => {}
            : () => {
                setTabMenu(undefined)
                updateSettings({
                  emoteLinks: toggleEmoteLink(settingsRef.current.emoteLinks, own, target)
                })
              }
      }
    })
  }

  /** The tab/header menu's single item, resolved from the channel that opened it. */
  function tabMenuItem(channel: ChannelInfo): TabContextMenuItem {
    const resolved = streamsTargetFor(channel)
    if (resolved.target === undefined) {
      return { label: resolved.label, disabled: true, hint: resolved.reason, onSelect: () => {} }
    }
    const target = resolved.target
    const busy = streamsInFlight.has(target)
    return {
      label: resolved.label,
      disabled: busy,
      hint: busy ? 'already adding…' : undefined,
      onSelect: () => {
        setTabMenu(undefined)
        void addStreamsFromMenu(channel.id, target)
      }
    }
  }

  /** Select a tab, clear its unread indicator, and remember it across restarts (tabs reopen it). */
  function selectTab(id: string): void {
    setActiveId(id)
    commitUnread(clearUnread(unreadRef.current, id))
    updateSettings({ activeTabId: id })
  }

  /** Remove a column from its tab (a chat or a monitor; the flagged view is pinned). */
  function removeColumn(id: string): void {
    if (id === activeId) {
      // Move to the right neighbour (else the left) so the pane doesn't jump to the leftmost tab.
      const ids = orderedColumns.map((column) => column.id)
      const i = ids.indexOf(id)
      const neighbour = ids[i + 1] ?? ids[i - 1]
      if (neighbour !== undefined) {
        selectTab(neighbour)
      }
    }
    const column = orderedColumns.find((c) => c.id === id)
    if (column?.kind === 'monitor') {
      removeMonitor(id)
    } else if (column?.kind === 'channel') {
      closeChannel(id)
    }
  }

  function closeChannel(id: string): void {
    void window.chat.removeChannel(id).then((result) => {
      showChannelWarning(result.ok ? result.warning : result.error)
    })
  }

  // A channel change whose save failed still took effect; say so until the user dismisses it,
  // keeping each distinct warning.
  function showChannelWarning(warning: string | undefined): void {
    if (warning === undefined) {
      return
    }
    setChannelWarning((shown) => {
      if (shown === undefined) {
        return warning
      }
      return shown.includes(warning) ? shown : `${shown} ${warning}`
    })
  }

  // Whether any overlay is open — the global shortcuts below stand down so keystrokes can't
  // reach (or move) the columns behind a dimmed backdrop.
  const modalOpen =
    prompt !== undefined ||
    authError !== undefined ||
    youtubeModalOpen ||
    // Mirrors the render condition below: the picker only exists while logged in, and a gate
    // term with no visible overlay would silently disable every global shortcut.
    (channelModalOpen && auth.youtube.loggedIn) ||
    addOpen ||
    composerOpen ||
    searchOpen ||
    settingsOpen ||
    userActivity !== undefined ||
    chatterStatsFor !== undefined ||
    donationThread !== undefined ||
    threadView !== undefined

  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      // Open search on ⌘F / Ctrl+F — handled before the input-focus bail, so it works while typing
      // in a composer too (but never underneath an already-open modal).
      if ((event.metaKey || event.ctrlKey) && (event.key === 'f' || event.key === 'F')) {
        if (modalOpen) {
          return
        }
        event.preventDefault()
        setSearchOpen(true)
        return
      }
      // Tabs layout: ⌘/Ctrl + 1–9 jumps to a tab (9 = last), ⌘/Ctrl+Tab cycles — handled before the
      // input-focus bail so they work while a composer is focused, like ⌘F.
      if (
        layoutRef.current === 'tabs' &&
        (event.metaKey || event.ctrlKey) &&
        (event.key === 'Tab' || /^[1-9]$/.test(event.key))
      ) {
        if (modalOpen) {
          return
        }
        event.preventDefault()
        const ids = orderedColumns.map((column) => column.id)
        if (ids.length === 0) {
          return
        }
        if (event.key === 'Tab') {
          const current = activeId !== undefined ? ids.indexOf(activeId) : 0
          const base = current < 0 ? 0 : current
          const next = ids[(base + (event.shiftKey ? -1 : 1) + ids.length) % ids.length]
          if (next !== undefined) {
            selectTab(next)
          }
          return
        }
        const target = event.key === '9' ? ids[ids.length - 1] : ids[Number(event.key) - 1]
        if (target !== undefined) {
          selectTab(target)
        }
        return
      }
      const el = document.activeElement
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement
      ) {
        return
      }
      if (modalOpen) {
        return
      }
      // Typing with no field focused (after clicking a tab, the stream, or refocusing the window)
      // starts a message instead of vanishing. Focus moves during keydown, so Chromium delivers
      // the character itself to the composer.
      if (activeId !== undefined && routesToComposer(event, focusContext(el))) {
        const composer = composerFor(activeId)
        if (composer !== undefined) {
          // Scrolled into view on purpose: in the scroll layout the active column can be
          // off-screen, and text (and an Enter) must never go to a chat the user can't see.
          composer.focus()
          return
        }
      }
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
        return
      }
      event.preventDefault()
      const direction = event.key === 'ArrowLeft' ? -1 : 1
      const ids = orderedColumns.map((column) => column.id)
      if (event.altKey) {
        if (activeId !== undefined) {
          moveColumn(activeId, direction)
        }
        return
      }
      const current = activeId !== undefined ? ids.indexOf(activeId) : -1
      const target = ids[Math.max(0, Math.min(ids.length - 1, current + direction))]
      if (target !== undefined) {
        // In tabs mode go through selectTab (clears the tab's unread + persists it); in scroll mode
        // just move the in-session focus.
        if (layoutRef.current === 'tabs') {
          selectTab(target)
        } else {
          setActiveId(target)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
    // moveColumn is recreated per render (it reads the current order to persist explicit moves);
    // this listener already re-subscribes whenever the column set changes, so that's free.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderedColumns, activeId, moveColumn, modalOpen])

  async function handleTwitchLogin(): Promise<void> {
    setAuthError(undefined)
    const result = await window.chat.loginTwitch()
    if ('error' in result) {
      setPrompt(undefined)
      setAuthError(result.error)
      return
    }
    setPrompt({ userCode: result.userCode, verificationUri: result.verificationUri })
    // Success closes the modal via the auth event; a denial/expiry/network death lands here.
    const completion = await window.chat.twitchLoginResult()
    if (!completion.ok) {
      setPrompt((prev) => (prev === undefined ? prev : { ...prev, error: completion.error }))
    }
  }

  // Apply the change immediately for a responsive toggle, then persist.
  function updateSettings(patch: Partial<AppSettings>): void {
    // Optimistic, then persist. A successful save is deliberately NOT reconciled from main's
    // result: the highlights editor makes rapid edits (a freshly-added rule starts with an empty
    // pattern, and patterns are typed character by character), and overwriting state from the async
    // round-trip would drop the in-progress empty rule and could revert in-flight keystrokes. The
    // store sanitizes on its side. A failed save rolls back the keys nothing has edited since.
    const keys = Object.keys(patch) as (keyof AppSettings)[]
    if (!hydratedRef.current) {
      for (const key of keys) {
        preHydrationEditsRef.current.add(key)
      }
    }
    settingsSaveSeqRef.current += 1
    const saveSeq = settingsSaveSeqRef.current
    for (const key of keys) {
      settingsEditSeqRef.current.set(key, saveSeq)
    }
    setSettings((prev) => ({ ...prev, ...patch }))
    window.chat.setSettings(patch).then(
      // Main answers nothing at all to a sender it doesn't trust.
      (result: SettingsSaveResult | undefined) => {
        if (result !== undefined && !result.ok) {
          rollBackFailedSave(keys, saveSeq, result.settings)
        }
        showSaveOutcome(result)
      },
      () => {
        showSaveOutcome(undefined)
      }
    )
  }

  // One error per run of failed saves, cleared by the next save that succeeds. A failure shows
  // main's answer as it stands; an unanswered save keeps a restart warning still on screen.
  function showSaveOutcome(outcome: SendResult | undefined): void {
    setSettingsSaveError((shown) => saveErrorAfter(shown, outcome))
  }

  // Put the keys of a failed save that nothing has edited since back to what main holds. The
  // columns shown follow a rolled-back order; the tab picked this session stays selected.
  function rollBackFailedSave(
    keys: readonly (keyof AppSettings)[],
    saveSeq: number,
    saved: AppSettings
  ): void {
    const stale = keysToRollBack(keys, saveSeq, settingsEditSeqRef.current)
    for (const key of stale) {
      // The edit never landed, so a load still in flight should adopt the stored value.
      preHydrationEditsRef.current.delete(key)
    }
    if (stale.includes('columnOrder')) {
      restoreSavedOrderRef.current = true
    }
    setSettings((prev) => rollBackSettings(prev, saved, stale))
  }

  // Apply a highlights edit against the latest rules (settingsRef is current as of the last render),
  // so toggling one rule's alert never overwrites another in-flight edit.
  function updateHighlights(apply: (rules: HighlightRule[]) => HighlightRule[]): void {
    updateSettings({ highlights: apply(settingsRef.current.highlights) })
  }

  // Edit the moderation watchlist against the latest rules (same anti-clobber pattern as highlights).
  function updateModerationRules(apply: (rules: ModerationRule[]) => ModerationRule[]): void {
    const moderation = settingsRef.current.moderation
    updateSettings({ moderation: { ...moderation, rules: apply(moderation.rules) } })
  }

  function setModerationAlert(patch: { sound?: boolean; notify?: boolean }): void {
    updateSettings({ moderation: { ...settingsRef.current.moderation, ...patch } })
  }

  // Edit the pre-ban rules against the latest list (same anti-clobber pattern as highlights).
  function updatePrebanRules(apply: (rules: BanRule[]) => BanRule[]): void {
    const preban = settingsRef.current.preban
    updateSettings({ preban: { ...preban, rules: apply(preban.rules) } })
  }

  function setPrebanToggles(patch: { enabled?: boolean; dryRun?: boolean }): void {
    updateSettings({ preban: { ...settingsRef.current.preban, ...patch } })
  }

  // Account-age flagging, patched against the latest settings (same anti-clobber pattern).
  function updateAccountAge(patch: Partial<AccountAgeSettings>): void {
    updateSettings({ accountAge: { ...settingsRef.current.accountAge, ...patch } })
  }

  // Hide a source's 7TV set in a channel, or show it again, against the latest list (same
  // anti-clobber pattern): one settings update, however many entries a show removes. The column's
  // emote list follows through its own re-fetch.
  function toggleHiddenSevenTvSet(entries: readonly HiddenSevenTvSet[]): void {
    updateSettings({
      hiddenSevenTvSets: toggleHiddenSet(settingsRef.current.hiddenSevenTvSets, entries)
    })
  }

  // Star an emote or emoji in the picker, or unstar it, against the latest list (same
  // anti-clobber pattern).
  function toggleFavouriteEntry(favourite: Favourite): void {
    updateSettings({ favourites: toggleFavourite(settingsRef.current.favourites, favourite) })
  }

  // Add/remove a user-card Monitor entry against the latest list (same anti-clobber pattern).
  function toggleMonitoredUser(platform: Platform, userId: string, handle: string): void {
    const monitored = settingsRef.current.monitoredUsers
    const exists = monitored.some((user) => user.platform === platform && user.userId === userId)
    updateSettings({
      monitoredUsers: exists
        ? monitored.filter((user) => !(user.platform === platform && user.userId === userId))
        : [...monitored, { platform, userId, handle, addedAt: Date.now() }]
    })
  }

  // Monitored authors as '<platform>:<userId>' keys for the rows. Memoized on the list itself, so
  // the Set's identity changes only on toggle — the memoized rows re-render then, not per message.
  const monitoredKeys = useMemo(
    () => new Set(settings.monitoredUsers.map((user) => `${user.platform}:${user.userId}`)),
    [settings.monitoredUsers]
  )

  // From a combined monitor view, open and focus a message's own column so the mod acts there.
  // Stable so the memoized rows aren't invalidated as messages arrive (selectTab only touches state
  // setters, refs and IPC, so its first-render copy stays correct).
  // With a message id, the chat's column also scrolls to that message and stops following chat.
  const jumpToChannel = useCallback((channelId: string, messageId?: string): void => {
    selectTab(channelId)
    if (messageId !== undefined) {
      setJumpTarget((prev) => ({ channelId, messageId, seq: (prev?.seq ?? 0) + 1 }))
    }
    const el = document.querySelector(`[data-colid="${channelId.replace(/"/g, '\\"')}"]`)
    el?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
  }, [])

  // Open the user card for a message's author in its chat. Stable for the memoized rows. Opening a
  // card is also when notes that couldn't be loaded are asked for again, so one failure doesn't
  // keep note editing off for the rest of the session.
  const openUserActivity = useCallback(
    (message: ChatMessage): void => {
      notesLoader.retryIfUnavailable()
      setUserActivity({
        channelId: message.channelId,
        platform: message.platform,
        author: message.author
      })
    },
    [notesLoader]
  )

  // Open the reply thread of the Super Chat a message replies to. Stable for the memoized rows.
  const openDonationThread = useCallback((message: ChatMessage): void => {
    const token = message.reply?.threadToken
    if (token === undefined) {
      return
    }
    setDonationThread({
      channelId: message.channelId,
      threadToken: token,
      parentAuthor: message.reply?.parentAuthor ?? ''
    })
  }, [])

  // Open the Twitch reply thread a message belongs to, keyed by its root id (a reply's threadId, or
  // the message's own id when it is the root). Stable for the memoized rows. Browsing a thread
  // ("View thread") picks no target, so its composer defaults to the newest reply.
  const openThread = useCallback((message: ChatMessage): void => {
    setThreadView({
      channelId: message.channelId,
      rootId: message.reply?.threadId ?? message.id
    })
  }, [])

  // Replying to a message that's already in a thread: open that thread with this message as the
  // composer's target, so the reply answers the message the user picked rather than the root.
  const openThreadReply = useCallback((message: ChatMessage): void => {
    setThreadView({
      channelId: message.channelId,
      rootId: message.reply?.threadId ?? message.id,
      replyToId: message.id
    })
  }, [])

  // Run a held message's Show/Hide review action, then resolve the row locally to its decided state
  // (struck if hidden, regular if shown) so the moderation card clears immediately rather than only
  // when YouTube echoes the change back. Left in place on failure so the moderator can retry.
  const handleHeldAction = useCallback(
    async (
      channelId: string,
      messageId: string,
      token: string,
      hides: boolean | undefined
    ): Promise<SendResult> => {
      const result = await window.chat.runHeldAction(channelId, token)
      if (result.ok) {
        commitMessages(resolveHeldMessage(messagesRef.current, channelId, messageId, hides))
      }
      return result
    },
    []
  )

  function createMonitor(label: string, members: string[]): void {
    const monitor = { id: `mon-${Date.now()}`, label, members }
    updateSettings({ monitors: [...settingsRef.current.monitors, monitor] })
    // The reconcile effect slots it by the default rule: after the flagged view, before the chats.
    setActiveId(monitor.id)
    setComposerOpen(false)
  }

  function removeMonitor(id: string): void {
    updateSettings({ monitors: settingsRef.current.monitors.filter((m) => m.id !== id) })
  }

  const twitchOnline = channels.some(
    (channel) => channel.platform === 'twitch' && isOnline(channel.status)
  )
  const youtubeOnline = channels.some(
    (channel) => channel.platform === 'youtube' && isOnline(channel.status)
  )

  // Theme + chat text size come from settings; the username palette follows the theme.
  const theme = settings.theme
  const palette = THEME_PALETTES[theme]

  // One column (chat / monitor / flagged), rendered as a scroll-layout column or, with `inTab`, as
  // the single full-width tab pane (its move/resize/remove chrome suppressed — that lives on the tab).
  function renderColumn(column: Column, index: number, inTab: boolean): ReactElement {
    const canMoveLeft = !inTab && index > 0
    const canMoveRight = !inTab && index < orderedColumns.length - 1
    const active = column.id === activeId
    const width = widths[column.id] ?? DEFAULT_COL_WIDTH
    if (column.kind === 'channel') {
      return (
        <ChannelColumn
          key={column.id}
          channel={column.channel}
          messages={messages[column.id] ?? []}
          canSend={canSendTo(column.channel, auth)}
          pingedAt={pingedAt[column.id]}
          active={active}
          palette={palette}
          width={width}
          canMoveLeft={canMoveLeft}
          canMoveRight={canMoveRight}
          inTab={inTab}
          onActivate={setActiveId}
          onRemove={closeChannel}
          onSaveWarning={showChannelWarning}
          onMove={moveColumn}
          onResize={(channelId, value) => {
            setWidths((prev) => ({ ...prev, [channelId]: value }))
          }}
          onUserActivity={openUserActivity}
          onDonationReplies={openDonationThread}
          onViewThread={openThread}
          onReplyInThread={openThreadReply}
          onHeldAction={handleHeldAction}
          onScrollPause={reportScrollPause}
          monitoredKeys={monitoredKeys}
          onHeaderContextMenu={openTabMenu}
          menuNote={columnNotes[column.id]}
          jumpTo={jumpTarget?.channelId === column.id ? jumpTarget : undefined}
          onJumpHandled={consumeJump}
          hiddenSevenTvSets={settings.hiddenSevenTvSets}
          emoteLinks={settings.emoteLinks}
          onToggleHiddenSevenTvSet={toggleHiddenSevenTvSet}
          favourites={settings.favourites}
          onToggleFavourite={toggleFavouriteEntry}
          emoteProviders={settings.emoteProviders}
        />
      )
    }
    if (column.kind === 'monitor') {
      return (
        <CombinedColumn
          key={column.id}
          id={column.monitor.id}
          label={column.monitor.label}
          memberIds={column.monitor.members}
          members={column.monitor.members
            .map((id) => channels.find((channel) => channel.id === id))
            .filter((channel): channel is ChannelInfo => channel !== undefined)}
          messagesByChannel={messages}
          cap={settings.bufferSize}
          active={active}
          palette={palette}
          width={width}
          canMoveLeft={canMoveLeft}
          canMoveRight={canMoveRight}
          inTab={inTab}
          onActivate={setActiveId}
          onJump={jumpToChannel}
          onUserActivity={openUserActivity}
          onDonationReplies={openDonationThread}
          onViewThread={openThread}
          onHeldAction={handleHeldAction}
          onMove={moveColumn}
          onRemove={removeMonitor}
          onResize={(monitorId, value) => {
            setWidths((prev) => ({ ...prev, [monitorId]: value }))
          }}
          onScrollPause={reportScrollPause}
          monitoredKeys={monitoredKeys}
        />
      )
    }
    if (column.kind === 'donations') {
      return (
        <DonationsPanel
          key={column.id}
          id={column.id}
          state={donations}
          channels={channels}
          showConverted={settings.showConvertedAmounts}
          active={active}
          width={width}
          canMoveLeft={canMoveLeft}
          canMoveRight={canMoveRight}
          inTab={inTab}
          countedStreamers={settings.donationStreamers}
          selectedStreamer={selectedStreamer}
          onSelectStreamer={setSelectedStreamer}
          onActivate={setActiveId}
          onJump={jumpToChannel}
          onMarkRead={(ids, read) => {
            void window.chat.markDonationsRead(ids, read)
          }}
          onClear={clearDonations}
          onMarkAllRead={() => {
            void window.chat.markAllDonationsRead()
          }}
          onMove={moveColumn}
          onResize={(viewId, value) => {
            setWidths((prev) => ({ ...prev, [viewId]: value }))
          }}
        />
      )
    }
    return (
      <CombinedColumn
        key={column.id}
        id={column.id}
        label="messages flagged for moderation"
        memberIds={allChannelIds}
        members={channels}
        messagesByChannel={messages}
        cap={settings.bufferSize}
        flaggedOnly
        active={active}
        palette={palette}
        width={width}
        canMoveLeft={canMoveLeft}
        canMoveRight={canMoveRight}
        inTab={inTab}
        onActivate={setActiveId}
        onJump={jumpToChannel}
        onUserActivity={openUserActivity}
        onDonationReplies={openDonationThread}
        onViewThread={openThread}
        onHeldAction={handleHeldAction}
        onMove={moveColumn}
        onResize={(viewId, value) => {
          setWidths((prev) => ({ ...prev, [viewId]: value }))
        }}
        onScrollPause={reportScrollPause}
        monitoredKeys={monitoredKeys}
      />
    )
  }

  const addColumn = (
    <AddColumn
      variant={settings.layout === 'tabs' ? 'compact' : 'column'}
      onOpen={() => {
        setAddOpen(true)
      }}
    />
  )

  // Rebuild the open Twitch thread from the live buffer each render so a just-posted reply appears.
  // Twitch has no chat-history API, so an unbuffered root surfaces as a note inside the modal.
  const thread =
    threadView !== undefined
      ? buildThreadView(messages[threadView.channelId] ?? [], threadView.rootId)
      : undefined
  const threadChannel =
    threadView !== undefined
      ? channels.find((channel) => channel.id === threadView.channelId)
      : undefined

  return (
    <RenderPrefsContext.Provider value={renderPrefs}>
      <div
        className={`pc-app theme-${theme}`}
        style={{ '--chat-fs': `${settings.fontSize}px` } as CSSProperties}
      >
        <Titlebar
          auth={auth}
          onAdd={() => {
            setAddOpen(true)
          }}
          onSearch={() => {
            setSearchOpen(true)
          }}
          onSettings={() => {
            setSettingsOpen(true)
          }}
          onTwitchLogin={() => {
            void handleTwitchLogin()
          }}
          onTwitchLogout={() => {
            void window.chat.logoutTwitch()
          }}
          onYouTubeLogin={() => {
            setYouTubeModalOpen(true)
          }}
          onYouTubeLogout={() => {
            ytUserLogoutRef.current = true
            void window.chat.logoutYouTube()
          }}
          onYouTubePickChannel={() => {
            setChannelModalOpen(true)
          }}
        />
        {settingsSaveError !== undefined && !settingsOpen ? (
          // Saves also come from outside the settings dialog (a tab switch, a column move), so a
          // failure shows here without blocking the chats or the shortcuts; the dialog shows it
          // inline instead.
          <div className="pc-savebanner">
            <SettingsSaveError
              error={settingsSaveError}
              onDismiss={() => {
                setSettingsSaveError(undefined)
              }}
            />
          </div>
        ) : null}
        {channelWarning !== undefined ? (
          <div className="pc-savebanner">
            <SettingsSaveError
              error={channelWarning}
              onDismiss={() => {
                setChannelWarning(undefined)
              }}
            />
          </div>
        ) : null}
        <div className="pc-screen">
          {settings.layout === 'tabs' ? (
            <>
              <TabBar
                columns={orderedColumns}
                channels={channels}
                activeId={activeId}
                unread={unread}
                donationsUnread={unreadCount(donations)}
                onSelect={selectTab}
                onRemove={removeColumn}
                onReorder={moveColumnToIndex}
                onTabContextMenu={openTabMenu}
                trailing={addColumn}
              />
              <div className="pc-body pc-body-tabs">
                {activeColumn !== undefined ? renderColumn(activeColumn, 0, true) : null}
              </div>
            </>
          ) : (
            <div className="pc-body">
              {orderedColumns.map((column, index) => renderColumn(column, index, false))}
              {addColumn}
            </div>
          )}
        </div>
        <StatusBar
          channelCount={channels.length}
          twitchOnline={twitchOnline}
          youtubeOnline={youtubeOnline}
          messageCountRef={messageCountRef}
          user={auth.twitch.userName ?? 'guest'}
        />
        {prompt !== undefined ? (
          <TwitchLoginModal
            userCode={prompt.userCode}
            verificationUri={prompt.verificationUri}
            credentialStorage={auth.credentialStorage}
            linuxKeyringBackend={auth.linuxKeyringBackend}
            error={prompt.error}
            onRetry={() => {
              void handleTwitchLogin()
            }}
            onClose={() => {
              setPrompt(undefined)
            }}
          />
        ) : null}
        {authError !== undefined ? (
          <ModalShell
            onClose={() => {
              setAuthError(undefined)
            }}
          >
            <div className="mh">
              <span className="tag tw">TW</span>
              twitch login failed
            </div>
            <div className="mb">
              <div className="pc-modal-err">{authError}</div>
            </div>
            <div className="mf">
              <button
                type="button"
                className="pc-mbtn"
                onClick={() => {
                  setAuthError(undefined)
                }}
              >
                close
              </button>
            </div>
          </ModalShell>
        ) : null}
        {addOpen ? (
          <AddChannelModal
            onClose={() => {
              setAddOpen(false)
            }}
            onAdd={async (platform, target) => {
              const result = await window.chat.addChannel(platform, target)
              if (result.ok) {
                showChannelWarning(result.warning)
              }
              return result
            }}
            onAddStreams={async (target) => {
              const result = await window.chat.addYouTubeStreams(target)
              if (result.ok) {
                showChannelWarning(result.warning)
              }
              return result
            }}
            onCompose={() => {
              setAddOpen(false)
              setComposerOpen(true)
            }}
          />
        ) : null}
        {composerOpen ? (
          <MonitorComposer
            channels={orderedChannels}
            onCreate={createMonitor}
            onClose={() => {
              setComposerOpen(false)
            }}
          />
        ) : null}
        {chatterStatsFor !== undefined ? (
          <ChatterStatsModal
            channelId={chatterStatsFor.channelId}
            label={chatterStatsFor.label}
            recording={settings.chatterStats}
            onOpenUser={(chatter) => {
              // Opened above the stats, which keep their filter, sort and scroll beneath the card.
              const channelId = chatterStatsFor.channelId
              notesLoader.retryIfUnavailable()
              setUserActivity({
                channelId,
                platform: 'youtube',
                author: statsAuthor(chatter, messages[channelId] ?? [])
              })
            }}
            onClose={() => {
              setChatterStatsFor(undefined)
            }}
          />
        ) : null}
        {userActivity !== undefined ? (
          <UserActivityModal
            // A different account is a different card: nothing of the last one's state carries over.
            key={`${userActivity.platform}:${userActivity.channelId}:${userActivity.author.id}`}
            author={userActivity.author}
            platform={userActivity.platform}
            loggingEnabled={settings.chatLog.enabled}
            channelId={userActivity.channelId}
            channelLabel={
              channels.find((channel) => channel.id === userActivity.channelId)?.label ??
              userActivity.channelId
            }
            messages={(messages[userActivity.channelId] ?? []).filter(
              (message) => message.author.id === userActivity.author.id
            )}
            palette={palette}
            monitoredKeys={monitoredKeys}
            monitored={monitoredKeys.has(`${userActivity.platform}:${userActivity.author.id}`)}
            onToggleMonitor={() => {
              toggleMonitoredUser(
                userActivity.platform,
                userActivity.author.id,
                userActivity.author.name
              )
            }}
            onJump={(channelId, messageId) => {
              jumpToChannel(channelId, messageId)
              setUserActivity(undefined)
              // A card opened from the stats sits on them; the chat must be visible after the jump.
              setChatterStatsFor(undefined)
            }}
            onClose={() => {
              setUserActivity(undefined)
            }}
          />
        ) : null}
        {donationThread !== undefined ? (
          <DonationThreadModal
            channelId={donationThread.channelId}
            threadToken={donationThread.threadToken}
            parentAuthor={donationThread.parentAuthor}
            palette={palette}
            monitoredKeys={monitoredKeys}
            onJump={(channelId, messageId) => {
              jumpToChannel(channelId, messageId)
              setDonationThread(undefined)
            }}
            onClose={() => {
              setDonationThread(undefined)
            }}
          />
        ) : null}
        {threadView !== undefined && thread !== undefined ? (
          <ThreadModal
            channelId={threadView.channelId}
            messages={thread.messages}
            rootId={threadView.rootId}
            rootAuthor={thread.rootAuthor}
            rootBuffered={thread.rootBuffered}
            replyToId={threadView.replyToId}
            canSend={threadChannel !== undefined && canSendTo(threadChannel, auth)}
            palette={palette}
            monitoredKeys={monitoredKeys}
            onSelectReplyTarget={(messageId) => {
              setThreadView((current) => {
                if (current === undefined) {
                  return current
                }
                // Clearing the pick drops the key entirely, so the composer falls back to the default
                // (newest reply) rather than carrying an explicit `undefined`.
                const { replyToId: _cleared, ...rest } = current
                return messageId === undefined ? rest : { ...rest, replyToId: messageId }
              })
            }}
            onJump={(channelId, messageId) => {
              jumpToChannel(channelId, messageId)
              setThreadView(undefined)
            }}
            onClose={() => {
              setThreadView(undefined)
            }}
          />
        ) : null}
        {searchOpen ? (
          <SearchModal
            channels={channels}
            messagesByChannel={messages}
            cap={settings.bufferSize}
            palette={palette}
            monitoredKeys={monitoredKeys}
            onJump={jumpToChannel}
            onUserActivity={openUserActivity}
            onDonationReplies={openDonationThread}
            onClose={() => {
              setSearchOpen(false)
            }}
          />
        ) : null}
        {settingsOpen ? (
          <SettingsModal
            settings={settings}
            credentialStorage={auth.credentialStorage}
            linuxKeyringBackend={auth.linuxKeyringBackend}
            onChange={updateSettings}
            onHighlightsChange={updateHighlights}
            onModerationChange={updateModerationRules}
            onModerationAlert={setModerationAlert}
            onPrebanChange={updatePrebanRules}
            onPrebanToggle={setPrebanToggles}
            onAccountAgeChange={updateAccountAge}
            saveError={settingsSaveError}
            onDismissSaveError={() => {
              setSettingsSaveError(undefined)
            }}
            onClose={() => {
              setSettingsOpen(false)
            }}
          />
        ) : null}
        {youtubeModalOpen ? (
          <YouTubeLoginModal
            credentialStorage={auth.credentialStorage}
            linuxKeyringBackend={auth.linuxKeyringBackend}
            onSubmit={(cookies) => window.chat.loginYouTube(cookies)}
            onClose={() => {
              setYouTubeModalOpen(false)
            }}
          />
        ) : null}
        {tabMenu !== undefined ? (
          <TabContextMenu
            anchor={tabMenu.anchor}
            items={[
              tabMenuItem(tabMenu.channel),
              donationItem(tabMenu.channel),
              ...(tabMenu.channel.platform === 'youtube'
                ? [chatterStatsItem(tabMenu.channel)]
                : []),
              ...emoteLinkItems(tabMenu)
            ]}
            onClose={() => {
              setTabMenu(undefined)
            }}
          />
        ) : null}
        {channelModalOpen && auth.youtube.loggedIn ? (
          <YouTubeChannelModal
            channels={auth.youtube.channels}
            selectedChannelId={auth.youtube.selectedChannelId}
            onSelect={(channelId) => window.chat.selectYouTubeChannel(channelId)}
            onClose={() => {
              setChannelModalOpen(false)
            }}
          />
        ) : null}
      </div>
    </RenderPrefsContext.Provider>
  )
}
