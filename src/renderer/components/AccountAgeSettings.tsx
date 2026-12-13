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

/**
 * Account-age flagging: flag the messages of chatters whose account is younger than a number of
 * days, for review in the moderation panel. Nothing is sent to the platform. The day count is
 * edited as a draft and applied on Enter, leaving the field or closing the settings, so a
 * half-typed number never becomes the threshold; an invalid draft reverts.
 */
export function AccountAgeSettings({ settings, onChange }: AccountAgeSettingsProps): ReactElement {
  const [draft, setDraft] = useState(String(settings.underDays))
  useEffect(() => {
    setDraft(String(settings.underDays))
  }, [settings.underDays])

  // Closing the settings (Escape, the backdrop) unmounts the field without a blur: apply the
  // draft then too. The ref holds what the cleanup needs from the last render.
  const latest = useRef({ draft, saved: settings.underDays, onChange })
  useEffect(() => {
    latest.current = { draft, saved: settings.underDays, onChange }
  })
  useEffect(
    () => () => {
      const { draft: last, saved, onChange: apply } = latest.current
      const days = pendingAgeDays(last, saved)
      if (days !== undefined) {
        apply({ underDays: days })
      }
    },
    []
  )

  const commit = (): void => {
    const days = pendingAgeDays(draft, settings.underDays)
    if (days !== undefined) {
      onChange({ underDays: days })
    } else if (parseAgeDays(draft) === undefined) {
      setDraft(String(settings.underDays))
    }
  }

  return (
    <div className="pc-rule-list">
      <p className="pc-setting-note">
        Flag chatters whose account is new: when someone first chats, their account&rsquo;s creation
        time is looked up, and an account certainly younger than the threshold has its messages in
        that chat flagged for review (moderation panel, using its sound and notification settings).
        Nothing is sent to Twitch or YouTube. Twitch needs you signed in. YouTube only says how long
        ago a channel joined (&ldquo;Joined 3 days ago&rdquo;), and only to moderators of that live
        chat, so there the age is a range and an account is flagged only when the whole range is
        under the threshold. Each new chatter costs one lookup; on YouTube at most one every 4
        seconds.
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
            setDraft(event.target.value)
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
