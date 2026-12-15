import { type ReactElement, useEffect, useRef, useState } from 'react'
import { type AccountAgeSettings as Settings, DEFAULT_AGE_DAYS } from '@shared/model'

interface AccountAgeSettingsProps {
  settings: Settings
  onChange: (patch: Partial<Settings>) => void
}

/** The threshold a typed draft stands for, or undefined when it isn't a whole number in 1–365. */
export function parseAgeDays(draft: string): number | undefined {
  if (!/^\d{1,3}$/u.test(draft.trim())) {
    return undefined
  }
  const days = Number(draft.trim())
  return days >= 1 && days <= 365 ? days : undefined
}

/** The threshold to apply from a draft: valid and different from `saved`, else undefined. */
export function pendingAgeDays(draft: string, saved: number): number | undefined {
  const days = parseAgeDays(draft)
  return days !== undefined && days !== saved ? days : undefined
}

/** The day-count field between renders: what is typed, the threshold it was last applied as. */
export interface AgeDraft {
  draft: string
  saved: number
  onChange: (patch: Partial<Settings>) => void
}

/**
 * Apply a typed threshold, once. The draft is consumed before `onChange` is called: `saved`
 * becomes the applied value at once, so a second call for the same draft (a blur and then the
 * unmount, before any re-render) finds nothing left to apply.
 *
 * Returns:
 *   `applied`; `unchanged` when the draft is the saved threshold; `invalid` when it isn't one.
 */
export function commitAgeDraft(pending: AgeDraft): 'applied' | 'unchanged' | 'invalid' {
  if (parseAgeDays(pending.draft) === undefined) {
    return 'invalid'
  }
  const days = pendingAgeDays(pending.draft, pending.saved)
  if (days === undefined) {
    return 'unchanged'
  }
  pending.saved = days
  pending.onChange({ underDays: days })
  return 'applied'
}

/**
 * Account-age flagging: flag the messages of chatters whose account is younger than a number of
 * days, for review in the moderation panel. Looking an age up asks the platform for the account's
 * data; nothing is sent as a moderation action. The day count is edited as a draft and applied on
 * Enter, leaving the field or closing the settings, so a half-typed number never becomes the
 * threshold; an invalid draft reverts.
 */
export function AccountAgeSettings({ settings, onChange }: AccountAgeSettingsProps): ReactElement {
  const [draft, setDraft] = useState(String(settings.underDays))
  // What Enter, leaving the field and closing the settings all apply from. Written when it
  // changes (a keystroke, an applied draft, a new saved threshold), never from a render, so a
  // render with the threshold from before a save can't make an applied draft pending again.
  const latest = useRef<AgeDraft>({ draft, saved: settings.underDays, onChange })
  useEffect(() => {
    latest.current.onChange = onChange
  })
  useEffect(() => {
    latest.current.draft = String(settings.underDays)
    latest.current.saved = settings.underDays
    setDraft(String(settings.underDays))
  }, [settings.underDays])

  const edit = (value: string): void => {
    latest.current.draft = value
    setDraft(value)
  }
  const commit = (): void => {
    if (commitAgeDraft(latest.current) === 'invalid') {
      edit(String(latest.current.saved))
    }
  }
  // Closing the settings (Escape, the backdrop) unmounts the field without a blur: apply the
  // draft then too.
  useEffect(
    () => () => {
      commitAgeDraft(latest.current)
    },
    []
  )

  return (
    <div className="pc-rule-list">
      <p className="pc-setting-note">
        Flag chatters whose account is new: when someone first chats, their account&rsquo;s creation
        time is looked up, and an account certainly younger than the threshold has its messages in
        that chat flagged for review (moderation panel, using its sound and notification settings).
        Each lookup asks Twitch or YouTube, as your signed-in account, for that chatter&rsquo;s
        account data; nothing is ever sent as a moderation action (no ban, timeout or deletion).
        Twitch needs you signed in. YouTube only says how long ago a channel joined (&ldquo;Joined 3
        days ago&rdquo;), and only to moderators of that live chat, so there the age is a range and
        an account is flagged only when the whole range is under the threshold. Each new chatter
        costs one lookup; on YouTube at most one every 4 seconds.
      </p>
      <label className="pc-setting">
        <span className="pc-setting-meta">
          <span className="pc-setting-name">flag new accounts</span>
          <span className="pc-setting-desc">Off: no account ages are looked up.</span>
        </span>
        <input
          type="checkbox"
          className="pc-switch"
          checked={settings.enabled}
          onChange={(event) => {
            onChange({ enabled: event.target.checked })
          }}
        />
      </label>
      <label className="pc-setting">
        <span className="pc-setting-meta">
          <span className="pc-setting-name">younger than (days)</span>
          <span className="pc-setting-desc">
            1–365; default {DEFAULT_AGE_DAYS}. Applied when you press Enter, leave the field or
            close the settings.
          </span>
        </span>
        <input
          className="pc-hl-pattern pc-age-days"
          inputMode="numeric"
          value={draft}
          aria-label="Flag accounts younger than this many days"
          onChange={(event) => {
            edit(event.target.value)
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              commit()
            }
          }}
        />
      </label>
    </div>
  )
}
