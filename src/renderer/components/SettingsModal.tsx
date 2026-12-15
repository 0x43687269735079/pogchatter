import { type ReactElement, useEffect, useRef, useState } from 'react'
import { emoteRetryBus } from '@renderer/emoteRetry'
import { ModalShell } from '@renderer/components/ModalShell'
import {
  type AppSettings,
  type AccountAgeSettings as AccountAgeConfig,
  type BanRule,
  BUFFER_SIZE_OPTIONS,
  type ChatLogSettings,
  type CredentialStorageMode,
  DEFAULT_FONT_SIZE,
  type EmoteProviderSettings,
  FONT_SIZE_OPTIONS,
  type HighlightRule,
  type LinuxKeyringBackend,
  type ModerationRule,
  PREBAN_RESTART_NOTE,
  type RawLogStatus,
  type SendResult
} from '@shared/model'

const BUFFER_NOTE: Record<number, string> = {
  100: 'minimal',
  500: 'default',
  1000: 'large',
  2000: 'very large',
  5000: 'maximum'
}

/** Formats a byte count for the raw-log size line (`0 B`, `12.3 KB`, `4.1 MB`, `1.2 GB`). */
function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

/**
 * Currencies offered as the donations panel's base. The three a streamer is most likely to want come
 * first; the rest cover the large Super Chat markets. Anything outside this list still *displays*
 * correctly — the base is only what amounts are converted into.
 */
const BASE_CURRENCIES: ReadonlyArray<{ code: string; name: string }> = [
  { code: 'USD', name: 'US dollar' },
  { code: 'EUR', name: 'euro' },
  { code: 'GBP', name: 'pound sterling' },
  { code: 'AUD', name: 'Australian dollar' },
  { code: 'BRL', name: 'Brazilian real' },
  { code: 'CAD', name: 'Canadian dollar' },
  { code: 'CHF', name: 'Swiss franc' },
  { code: 'INR', name: 'Indian rupee' },
  { code: 'JPY', name: 'Japanese yen' },
  { code: 'KRW', name: 'South Korean won' },
  { code: 'MXN', name: 'Mexican peso' },
  { code: 'NOK', name: 'Norwegian krone' },
  { code: 'NZD', name: 'New Zealand dollar' },
  { code: 'PHP', name: 'Philippine peso' },
  { code: 'PLN', name: 'Polish złoty' },
  { code: 'SEK', name: 'Swedish krona' },
  { code: 'SGD', name: 'Singapore dollar' },
  { code: 'TRY', name: 'Turkish lira' },
  { code: 'TWD', name: 'New Taiwan dollar' },
  { code: 'ZAR', name: 'South African rand' }
]

const EMOTE_PROVIDERS: ReadonlyArray<{ key: keyof EmoteProviderSettings; name: string }> = [
  { key: 'sevenTv', name: '7TV' },
  { key: 'bttv', name: 'BTTV' },
  { key: 'ffz', name: 'FFZ' }
]

/**
 * Reload every emote source on demand — for emotes that failed to load at startup and would otherwise
 * stay broken until the background retry. Re-fetches the catalogs (main side), then nudges every
 * broken emote image in the current chat to re-attempt its load.
 */
function EmoteReloadButton(): ReactElement {
  const [busy, setBusy] = useState(false)
  const mounted = useRef(true)
  useEffect(() => () => void (mounted.current = false), [])
  const reload = async (): Promise<void> => {
    setBusy(true)
    try {
      await window.chat.refreshEmotes()
    } catch (error) {
      // The main handler already swallows refresh failures; this guards a raw IPC-layer failure so
      // the click can't surface an unhandled rejection.
      console.warn('Failed to reload emotes', error)
    } finally {
      emoteRetryBus.signalRefresh()
      if (mounted.current) {
        setBusy(false)
      }
    }
  }
  return (
    <button type="button" className="pc-mbtn" disabled={busy} onClick={() => void reload()}>
      {busy ? 'reloading emotes…' : 'reload emotes now'}
    </button>
  )
}
import { HighlightSettings } from '@renderer/components/HighlightSettings'
import { ModerationSettings } from '@renderer/components/ModerationSettings'
import { PrebanSettings } from '@renderer/components/PrebanSettings'
import { AccountAgeSettings } from '@renderer/components/AccountAgeSettings'

interface SettingsModalProps {
  settings: AppSettings
  /** How saved logins are held at rest; the Credentials section appears when not encrypted. */
  credentialStorage: CredentialStorageMode
  /** Why Linux has no keyring, when it doesn't: basic_text = unrecognized desktop. */
  linuxKeyringBackend: LinuxKeyringBackend | undefined
  onChange: (patch: Partial<AppSettings>) => void
  /** Apply a highlights edit against the latest rules (kept separate so edits can't clobber). */
  onHighlightsChange: (apply: (rules: HighlightRule[]) => HighlightRule[]) => void
  /** Apply a moderation-watchlist edit against the latest rules. */
  onModerationChange: (apply: (rules: ModerationRule[]) => ModerationRule[]) => void
  onModerationAlert: (patch: { sound?: boolean; notify?: boolean }) => void
  /** Apply a pre-ban rules edit against the latest rules. */
  onPrebanChange: (apply: (rules: BanRule[]) => BanRule[]) => void
  onPrebanToggle: (patch: { enabled?: boolean; dryRun?: boolean }) => void
  onAccountAgeChange: (patch: Partial<AccountAgeConfig>) => void
  /** Why the last failed settings save failed, until dismissed or a later save succeeds. */
  saveError: string | undefined
  onDismissSaveError: () => void
  onClose: () => void
}

/**
 * The keys a failed save carried that nothing has edited since. A later edit is newer than what
 * main holds, so it stays; its own save reports its own outcome.
 */
export function keysToRollBack(
  keys: readonly (keyof AppSettings)[],
  saveSeq: number,
  lastEditSeq: ReadonlyMap<keyof AppSettings, number>
): (keyof AppSettings)[] {
  return keys.filter((key) => lastEditSeq.get(key) === saveSeq)
}

/** `current` with each of `keys` set back to main's value (a key main lacks is dropped). */
export function rollBackSettings(
  current: AppSettings,
  saved: AppSettings,
  keys: readonly (keyof AppSettings)[]
): AppSettings {
  const next: Partial<AppSettings> = { ...current }
  for (const key of keys) {
    if (key in saved) {
      Object.assign(next, { [key]: saved[key] })
    } else {
      Reflect.deleteProperty(next, key)
    }
  }
  return next as AppSettings
}

/**
 * The save error to show after `incoming`: it replaces what is shown, except that a restart
 * warning still on screen stays (after the new error) until the user dismisses it.
 */
export function nextSaveError(shown: string | undefined, incoming: string): string {
  const keepNote =
    shown?.endsWith(PREBAN_RESTART_NOTE) === true && !incoming.endsWith(PREBAN_RESTART_NOTE)
  return keepNote ? `${incoming} ${PREBAN_RESTART_NOTE}` : incoming
}

// A save main didn't answer (rejected, or refused unanswered): whether the file changed is
// unknown, so nothing is rolled back.
export const UNCONFIRMED_SAVE = "Couldn't confirm that settings were saved; they may not last."

/**
 * The save error to show once a save answers (`undefined`: no answer came). After a success,
 * nothing (the file then holds what the app shows); after a failure, main's reason as it stands,
 * since main adds the restart warning whenever it still applies. Only an unanswered save keeps a
 * restart warning already on screen, as `nextSaveError` combines it.
 */
export function saveErrorAfter(
  shown: string | undefined,
  outcome: SendResult | undefined
): string | undefined {
  if (outcome === undefined) {
    return nextSaveError(shown, UNCONFIRMED_SAVE)
  }
  return outcome.ok ? undefined : outcome.error
}

/** A failed save's reason, as a dismissible alert; the caller decides how long it stays. */
export function SettingsSaveError({
  error,
  onDismiss
}: {
  error: string
  onDismiss: () => void
}): ReactElement {
  return (
    <div className="pc-warnbox" role="alert">
      {error}
      <button type="button" className="pc-x" aria-label="Dismiss" onClick={onDismiss}>
        ✕
      </button>
    </div>
  )
}

/**
 * App settings: chat preferences, highlight rules (ping on specific users/keywords), chat logging,
 * and a Developer section gated behind a switch. Settings persist in the main process.
 */
export function SettingsModal({
  settings,
  credentialStorage,
  linuxKeyringBackend,
  onChange,
  onHighlightsChange,
  onModerationChange,
  onModerationAlert,
  onPrebanChange,
  onPrebanToggle,
  onAccountAgeChange,
  saveError,
  onDismissSaveError,
  onClose
}: SettingsModalProps): ReactElement {
  const log = settings.chatLog
  const isMac = window.win.platform === 'darwin'
  const [defaultDir, setDefaultDir] = useState('')
  const [rawLogStatus, setRawLogStatus] = useState<RawLogStatus | undefined>(undefined)
  useEffect(() => {
    void window.chat.defaultLogDirectory().then(setDefaultDir)
  }, [])
  // Re-read after a toggle or a directory move: main re-opens or closes the log on the same settings
  // write, and the size shown must follow it.
  useEffect(() => {
    void window.chat.rawLogStatus().then(setRawLogStatus)
  }, [settings.rawLog.enabled, log.directory])
  // A stream error (disk full, removed volume) stops the log on main's side without any settings
  // write; poll while it is meant to be on, so an open dialog shows "Logging stopped" within seconds.
  useEffect(() => {
    if (!settings.rawLog.enabled) {
      return undefined
    }
    const timer = setInterval(() => {
      void window.chat.rawLogStatus().then(setRawLogStatus)
    }, 5000)
    return () => {
      clearInterval(timer)
    }
  }, [settings.rawLog.enabled])

  function updateLog(patch: Partial<ChatLogSettings>): void {
    onChange({ chatLog: { ...log, ...patch } })
  }

  async function browseLogDir(): Promise<void> {
    const dir = await window.chat.pickLogDirectory()
    if (dir !== undefined) {
      updateLog({ directory: dir })
    }
  }

  function toggleRawLog(enabled: boolean): void {
    onChange({ rawLog: { enabled } })
  }

  return (
    <ModalShell className="pc-modal-wide" onClose={onClose}>
      <div className="mh">
        <span className="tag acc">CFG</span>
        settings
      </div>
      <div className="mb">
        {saveError !== undefined ? (
          <SettingsSaveError error={saveError} onDismiss={onDismissSaveError} />
        ) : null}
        <label className="pc-setting">
          <span className="pc-setting-meta">
            <span className="pc-setting-name">message history per chat</span>
            <span className="pc-setting-desc">
              How many messages each chat keeps for scrollback, and for the monitor, flagged, and
              search views. More history uses more memory; off-screen rows render lazily, so a large
              buffer stays smooth to scroll.
            </span>
          </span>
          <select
            className="pc-hl-target"
            value={settings.bufferSize}
            aria-label="Message history per chat"
            onChange={(event) => {
              onChange({ bufferSize: Number(event.target.value) })
            }}
          >
            {BUFFER_SIZE_OPTIONS.map((size) => (
              <option key={size} value={size}>
                {size} messages{BUFFER_NOTE[size] !== undefined ? ` (${BUFFER_NOTE[size]})` : ''}
              </option>
            ))}
          </select>
        </label>

        <label className="pc-setting">
          <span className="pc-setting-meta">
            <span className="pc-setting-name">theme</span>
            <span className="pc-setting-desc">
              Pick between the two built-in palettes for the whole window.
            </span>
          </span>
          <select
            className="pc-hl-target"
            value={settings.theme}
            aria-label="Theme"
            onChange={(event) => {
              onChange({ theme: event.target.value === 'midnight' ? 'midnight' : 'ice' })
            }}
          >
            <option value="ice">ice</option>
            <option value="midnight">midnight</option>
          </select>
        </label>

        <label className="pc-setting">
          <span className="pc-setting-meta">
            <span className="pc-setting-name">chat layout</span>
            <span className="pc-setting-desc">
              Side-by-side columns, or a tab bar showing one chat at a time.
            </span>
          </span>
          <select
            className="pc-hl-target"
            value={settings.layout}
            aria-label="Chat layout"
            onChange={(event) => {
              onChange({ layout: event.target.value === 'tabs' ? 'tabs' : 'scroll' })
            }}
          >
            <option value="scroll">side-by-side columns</option>
            <option value="tabs">tabs</option>
          </select>
        </label>

        <label className="pc-setting">
          <span className="pc-setting-meta">
            <span className="pc-setting-name">chat text size</span>
            <span className="pc-setting-desc">
              Scales the chat text; window chrome stays compact.
            </span>
          </span>
          <select
            className="pc-hl-target"
            value={settings.fontSize}
            aria-label="Chat text size"
            onChange={(event) => {
              onChange({ fontSize: Number(event.target.value) })
            }}
          >
            {FONT_SIZE_OPTIONS.map((size) => (
              <option key={size} value={size}>
                {size}px{size === DEFAULT_FONT_SIZE ? ' (default)' : ''}
              </option>
            ))}
          </select>
        </label>

        {window.win.platform === 'darwin' ? (
          <label className="pc-setting">
            <span className="pc-setting-meta">
              <span className="pc-setting-name">keep this Mac awake</span>
              <span className="pc-setting-desc">
                Stop this Mac from idle-sleeping while the app runs, so chat (and chat logging)
                never gaps. Off lets the Mac sleep — and macOS may suspend the app in the
                background, gapping chat until you return.
              </span>
            </span>
            <input
              type="checkbox"
              className="pc-switch"
              checked={settings.keepAwake}
              onChange={(event) => {
                onChange({ keepAwake: event.target.checked })
              }}
            />
          </label>
        ) : null}

        <label className="pc-setting">
          <span className="pc-setting-meta">
            <span className="pc-setting-name">Twitch chat history</span>
            <span className="pc-setting-desc">
              On joining a Twitch channel, show recent messages from before you connected. Twitch
              itself serves no chat history, so this uses a third-party service,
              recent-messages.robotty.de, which collects chat in requested channels.
            </span>
          </span>
          <input
            type="checkbox"
            className="pc-switch"
            checked={settings.twitchHistory}
            onChange={(event) => {
              onChange({ twitchHistory: event.target.checked })
            }}
          />
        </label>

        <label className="pc-setting">
          <span className="pc-setting-meta">
            <span className="pc-setting-name">spelling</span>
            <span className="pc-setting-desc">
              {isMac
                ? 'Spelling is managed by macOS (System Settings → Keyboard); only Off applies here.'
                : 'Underlines misspellings in the composer; right-click a word for suggestions. ' +
                  "On Windows and Linux the dictionary is downloaded once from Chromium's CDN."}
            </span>
          </span>
          <select
            className="pc-select"
            value={isMac && settings.spelling !== 'off' ? 'en-US' : settings.spelling}
            aria-label="Spelling"
            onChange={(event) => {
              const value = event.target.value
              onChange({
                spelling: value === 'en-GB' ? 'en-GB' : value === 'off' ? 'off' : 'en-US'
              })
            }}
          >
            {isMac ? (
              <>
                <option value="en-US">On — system language</option>
                <option value="off">Off</option>
              </>
            ) : (
              <>
                <option value="en-US">English (US)</option>
                <option value="en-GB">English (UK)</option>
                <option value="off">Off</option>
              </>
            )}
          </select>
        </label>

        <label className="pc-setting">
          <span className="pc-setting-meta">
            <span className="pc-setting-name">donations panel</span>
            <span className="pc-setting-desc">
              Show the donations panel and collect paid events for the streamers you have chosen
              (right-click a tab). Off hides the panel and stops collecting until it&rsquo;s back
              on.
            </span>
          </span>
          <input
            type="checkbox"
            className="pc-switch"
            checked={settings.donationsPanel}
            onChange={(event) => {
              onChange({ donationsPanel: event.target.checked })
            }}
          />
        </label>

        <label className="pc-setting">
          <span className="pc-setting-meta">
            <span className="pc-setting-name">YouTube chatter stats</span>
            <span className="pc-setting-desc">
              Keep a local record of who chats in each YouTube stream — messages, and first and last
              seen — to spot regulars (right-click a YouTube tab). Presence means chatting at least
              once; YouTube does not list viewers.
            </span>
          </span>
          <input
            type="checkbox"
            className="pc-switch"
            checked={settings.chatterStats}
            onChange={(event) => {
              onChange({ chatterStats: event.target.checked })
            }}
          />
        </label>

        <label className="pc-setting">
          <span className="pc-setting-meta">
            <span className="pc-setting-name">donation currency</span>
            <span className="pc-setting-desc">
              Currency the donations panel converts amounts into. Leave blank to follow your system.
              Rates come from open.er-api.com (frankfurter.dev if that is unreachable), fetched once
              a day; amounts still show exactly as the platform sent them when rates are
              unavailable.
            </span>
          </span>
          <select
            className="pc-select"
            value={settings.baseCurrency}
            aria-label="Donation base currency"
            onChange={(event) => {
              onChange({ baseCurrency: event.target.value })
            }}
          >
            <option value="">follow system</option>
            {BASE_CURRENCIES.map((option) => (
              <option key={option.code} value={option.code}>
                {option.code} — {option.name}
              </option>
            ))}
          </select>
        </label>

        <label className="pc-setting">
          <span className="pc-setting-meta">
            <span className="pc-setting-name">show converted amounts</span>
            <span className="pc-setting-desc">
              Show an approximate amount in your own currency beside each donation&rsquo;s original.
            </span>
          </span>
          <input
            type="checkbox"
            className="pc-switch"
            checked={settings.showConvertedAmounts}
            onChange={(event) => {
              onChange({ showConvertedAmounts: event.target.checked })
            }}
          />
        </label>

        <label className="pc-setting">
          <span className="pc-setting-meta">
            <span className="pc-setting-name">developer options</span>
            <span className="pc-setting-desc">Show experimental features and debug modes.</span>
          </span>
          <input
            type="checkbox"
            className="pc-switch"
            checked={settings.devMode}
            onChange={(event) => {
              onChange({ devMode: event.target.checked })
            }}
          />
        </label>

        <div className="pc-setting-group">
          <div className="pc-setting-group-title">Emotes</div>
          <p className="pc-setting-note">
            Disabling a provider hides its emotes in new messages and skips its network fetches;
            already-rendered messages keep theirs.
          </p>
          {EMOTE_PROVIDERS.map(({ key, name }) => (
            <label key={key} className="pc-setting">
              <span className="pc-setting-meta">
                <span className="pc-setting-name">{name}</span>
              </span>
              <input
                type="checkbox"
                className="pc-switch"
                checked={settings.emoteProviders[key]}
                onChange={() => {
                  onChange({
                    emoteProviders: {
                      ...settings.emoteProviders,
                      [key]: !settings.emoteProviders[key]
                    }
                  })
                }}
              />
            </label>
          ))}
          <label className="pc-setting">
            <span className="pc-setting-meta">
              <span className="pc-setting-name">Twitch GIFs</span>
              <span className="pc-setting-desc">
                Show GIF messages as images. Off shows each GIF’s name as text instead, and nothing
                is fetched from GIPHY.
              </span>
            </span>
            <input
              type="checkbox"
              className="pc-switch"
              checked={settings.embedGifs}
              onChange={(event) => {
                onChange({ embedGifs: event.target.checked })
              }}
            />
          </label>
          <p className="pc-setting-note">
            If some emotes didn’t load, reload them from every source (7TV/BTTV/FFZ, Twitch,
            YouTube).
          </p>
          <EmoteReloadButton />
        </div>

        <div className="pc-setting-group">
          <div className="pc-setting-group-title">Highlights</div>
          <HighlightSettings rules={settings.highlights} onChange={onHighlightsChange} />
        </div>

        <div className="pc-setting-group">
          <div className="pc-setting-group-title">Moderation alerts</div>
          <label className="pc-setting">
            <span className="pc-setting-meta">
              <span className="pc-setting-name">moderation panel at launch</span>
              <span className="pc-setting-desc">
                Show the messages-flagged-for-moderation panel as soon as the app opens. Off, it
                appears once a moderation term is set or the first held-for-review message arrives.
              </span>
            </span>
            <input
              type="checkbox"
              className="pc-switch"
              checked={settings.alwaysShowModerationPanel}
              onChange={(event) => {
                onChange({ alwaysShowModerationPanel: event.target.checked })
              }}
            />
          </label>
          <ModerationSettings
            settings={settings.moderation}
            onRulesChange={onModerationChange}
            onAlertChange={onModerationAlert}
          />
        </div>

        <div className="pc-setting-group">
          <div className="pc-setting-group-title">Pre-ban list</div>
          <PrebanSettings
            settings={settings.preban}
            onRulesChange={onPrebanChange}
            onToggle={onPrebanToggle}
          />
        </div>

        <div className="pc-setting-group">
          <div className="pc-setting-group-title">New accounts</div>
          <AccountAgeSettings settings={settings.accountAge} onChange={onAccountAgeChange} />
        </div>

        <div className="pc-setting-group">
          <div className="pc-setting-group-title">Chat logging</div>
          <label className="pc-setting">
            <span className="pc-setting-meta">
              <span className="pc-setting-name">log chat to disk</span>
              <span className="pc-setting-desc">
                Write every message and deletion from all open chats to one compact JSONL file per
                stream — a long-term record that survives moderation removals and is easy to search.
              </span>
            </span>
            <input
              type="checkbox"
              className="pc-switch"
              checked={log.enabled}
              onChange={(event) => {
                updateLog({ enabled: event.target.checked })
              }}
            />
          </label>
          {log.enabled ? (
            <div className="pc-log-dir">
              <span
                className="pc-log-path"
                title={log.directory === '' ? defaultDir : log.directory}
              >
                {log.directory === '' ? defaultDir : log.directory}
              </span>
              <button type="button" className="pc-mbtn" onClick={() => void browseLogDir()}>
                browse…
              </button>
              <button
                type="button"
                className="pc-mbtn"
                onClick={() => void window.chat.openLogDirectory()}
              >
                open
              </button>
            </div>
          ) : null}
        </div>

        {credentialStorage !== 'encrypted' ? (
          <div className="pc-setting-group">
            <div className="pc-setting-group-title">Credentials</div>
            <p className="pc-setting-note">
              {linuxKeyringBackend === 'basic_text' ? (
                <>
                  This desktop environment isn't one Electron recognizes, so no keyring was picked
                  and saved logins can't be encrypted at rest. Without one they last one session. If
                  you do run GNOME Keyring or KWallet, relaunch with{' '}
                  <code>--password-store=gnome-libsecret</code> (or <code>kwallet5</code>/
                  <code>kwallet6</code>) to use it.
                </>
              ) : (
                <>
                  No OS keyring is available, so saved logins can't be encrypted at rest. Without a
                  keyring they last one session; installing/unlocking GNOME Keyring or KWallet fixes
                  this properly.
                </>
              )}
            </p>
            <label className="pc-setting">
              <span className="pc-setting-meta">
                <span className="pc-setting-name">keep logins in plaintext</span>
                <span className="pc-setting-desc">
                  Persist the Twitch token and YouTube cookies unencrypted in the app's data folder
                  (readable only by your user account). Anyone with access to your files can read
                  them — enable only if you accept that risk.
                </span>
              </span>
              <input
                type="checkbox"
                className="pc-switch"
                checked={settings.allowPlaintextCredentials}
                onChange={(event) => {
                  onChange({ allowPlaintextCredentials: event.target.checked })
                }}
              />
            </label>
          </div>
        ) : null}

        {settings.devMode ? (
          <div className="pc-setting-group">
            <div className="pc-setting-group-title">Developer</div>
            <p className="pc-setting-note">
              Experimental features and debug modes will appear here. Some verbose tracing is still
              set with environment variables at launch, in development builds only:
            </p>
            <ul className="pc-setting-flags">
              <li>
                <code>POGCHATTER_YT_SIGNALER_DEBUG=1</code> — trace the YouTube push signaler
              </li>
              <li>
                <code>POGCHATTER_SEND_DEBUG=1</code> — time the send round-trip
              </li>
            </ul>
          </div>
        ) : null}

        <div className="pc-setting-group">
          <div className="pc-setting-group-title">Advanced</div>
          <label className="pc-setting">
            <span className="pc-setting-meta">
              <span className="pc-setting-name">raw message log</span>
              <span className="pc-setting-desc">
                Writes every raw Twitch IRC line and YouTube chat action, verbatim, to a{' '}
                <code>raw</code> folder inside the chat-log folder — one file per platform per day.
                This stores full message content. Files are never deleted automatically. On macOS
                and Linux they are readable by your user only; on Windows they inherit the
                folder&apos;s permissions. If the disk can&apos;t keep up, lines are dropped and the
                gap is noted in the file.
              </span>
            </span>
            <input
              type="checkbox"
              className="pc-switch"
              checked={settings.rawLog.enabled}
              onChange={(event) => toggleRawLog(event.target.checked)}
            />
          </label>
          <div className="pc-log-dir">
            <span className="pc-log-path">
              {rawLogStatus === undefined ? '…' : formatBytes(rawLogStatus.bytes)}
            </span>
            <button
              type="button"
              className="pc-mbtn"
              onClick={() => void window.chat.openRawLogDir()}
            >
              show folder
            </button>
          </div>
          {rawLogStatus?.disabledReason !== undefined ? (
            <p className="pc-setting-note">Logging stopped: {rawLogStatus.disabledReason}</p>
          ) : null}
        </div>
      </div>
      <div className="mf">
        <button type="button" className="pc-mbtn" onClick={onClose}>
          close
        </button>
      </div>
    </ModalShell>
  )
}
