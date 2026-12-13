import type { ReactElement } from 'react'
import {
  AGE_TIMEOUT_SECONDS,
  type AccountAgeAction,
  type AccountAgeRule,
  type AccountAgeSettings as Settings,
  MAX_AGE_RULES
} from '@shared/model'

interface AccountAgeSettingsProps {
  settings: Settings
  /** Apply an edit against the latest rules (a function, so a toggle can't overwrite another edit). */
  onRulesChange: (apply: (rules: AccountAgeRule[]) => AccountAgeRule[]) => void
  onToggle: (patch: { enabled?: boolean; dryRun?: boolean }) => void
}

const TIMEOUT_LABEL: Record<number, string> = {
  10: '10 seconds',
  60: '1 minute',
  600: '10 minutes',
  1800: '30 minutes',
  86400: '24 hours'
}

/** The action a select value stands for, keeping the rule's timeout length when there is one. */
function actionFor(kind: string, current: AccountAgeAction): AccountAgeAction {
  if (kind === 'timeout') {
    return { kind, seconds: current.kind === 'timeout' ? current.seconds : 600 }
  }
  return kind === 'ban' ? { kind } : { kind: 'highlight' }
}

/** A whole number of days in the allowed range, from what was typed. */
function clampDays(value: string): number {
  const days = Math.trunc(Number(value))
  return Number.isFinite(days) ? Math.min(365, Math.max(1, days)) : 1
}

/** The smallest threshold no rule uses yet, starting from a week (the common "new account" line). */
function unusedDays(rules: readonly AccountAgeRule[]): number {
  const used = new Set(rules.map((rule) => rule.underDays))
  for (const days of [7, 1, 3, 14, 30]) {
    if (!used.has(days)) {
      return days
    }
  }
  let days = 2
  while (used.has(days)) {
    days += 1
  }
  return days
}

/**
 * Editor for account-age rules: act on chatters whose account is younger than a number of days —
 * ban, time out, or flag their messages for review. Off by default; dry-run by default. Each
 * author gets at most one rule, the strictest their age certainly falls under.
 */
export function AccountAgeSettings({
  settings,
  onRulesChange,
  onToggle
}: AccountAgeSettingsProps): ReactElement {
  const update = (index: number, rule: AccountAgeRule): void => {
    onRulesChange((current) => current.map((existing, i) => (i === index ? rule : existing)))
  }
  const used = new Map<number, number>()
  for (const rule of settings.rules) {
    used.set(rule.underDays, (used.get(rule.underDays) ?? 0) + 1)
  }

  return (
    <div className="pc-rule-list">
      <p className="pc-setting-note">
        Act on chatters whose account is new: when someone first chats, their account's creation
        time is looked up and the strictest rule it is certainly younger than applies. Twitch needs
        you signed in. YouTube only says how long ago a channel joined (&ldquo;Joined 3 days
        ago&rdquo;), and only to moderators of that live chat, so there the age is a range and a
        rule applies only when the whole range is under it. Name rules in the pre-ban list are
        checked first.
      </p>
      <label className="pc-setting">
        <span className="pc-setting-meta">
          <span className="pc-setting-name">enable account-age rules</span>
          <span className="pc-setting-desc">
            Bans and timeouts act on your real account where you moderate; highlights only flag
            messages for your review.
          </span>
        </span>
        <input
          type="checkbox"
          className="pc-switch"
          checked={settings.enabled}
          onChange={(event) => {
            onToggle({ enabled: event.target.checked })
          }}
        />
      </label>
      {settings.enabled ? (
        <label className="pc-setting">
          <span className="pc-setting-meta">
            <span className="pc-setting-name">dry run</span>
            <span className="pc-setting-desc">
              Log what <i>would</i> be banned or timed out (as a column notice) without doing it.
              Highlights still apply.
            </span>
          </span>
          <input
            type="checkbox"
            className="pc-switch"
            checked={settings.dryRun}
            onChange={(event) => {
              onToggle({ dryRun: event.target.checked })
            }}
          />
        </label>
      ) : null}
      {settings.enabled &&
      !settings.dryRun &&
      settings.rules.some((rule) => rule.action.kind !== 'highlight') ? (
        <div className="pc-warnbox">
          ⚠ Live mode: new accounts matching a ban or timeout rule are actioned for real, with your
          account, on their first message (at most 5 actions a minute).
        </div>
      ) : null}
      {settings.rules.map((rule, index) => (
        // Rows aren't reordered, so the index is a stable enough key for this small editor.
        // eslint-disable-next-line react/no-array-index-key
        <div className="pc-hl-row" key={index}>
          <span className="pc-hl-flag">younger than</span>
          <input
            className={
              (used.get(rule.underDays) ?? 0) > 1
                ? 'pc-age-days pc-hl-pattern bad'
                : 'pc-age-days pc-hl-pattern'
            }
            type="number"
            min={1}
            max={365}
            value={rule.underDays}
            aria-label="Account age in days"
            title={
              (used.get(rule.underDays) ?? 0) > 1
                ? 'Another rule uses this many days — only the first is kept'
                : undefined
            }
            onChange={(event) => {
              update(index, { ...rule, underDays: clampDays(event.target.value) })
            }}
          />
          <span className="pc-hl-flag">{rule.underDays === 1 ? 'day:' : 'days:'}</span>
          <select
            className="pc-select"
            value={rule.action.kind}
            aria-label="What to do"
            onChange={(event) => {
              update(index, { ...rule, action: actionFor(event.target.value, rule.action) })
            }}
          >
            <option value="highlight">flag for review</option>
            <option value="timeout">time out</option>
            <option value="ban">ban</option>
          </select>
          {rule.action.kind === 'timeout' ? (
            <select
              className="pc-select"
              value={rule.action.seconds}
              aria-label="Timeout length"
              onChange={(event) => {
                update(index, {
                  ...rule,
                  action: { kind: 'timeout', seconds: Number(event.target.value) }
                })
              }}
            >
              {AGE_TIMEOUT_SECONDS.map((seconds) => (
                <option key={seconds} value={seconds}>
                  {TIMEOUT_LABEL[seconds] ?? `${seconds}s`}
                </option>
              ))}
            </select>
          ) : null}
          <button
            type="button"
            className="pc-x"
            aria-label="Remove account-age rule"
            onClick={() => {
              onRulesChange((current) => current.filter((_, i) => i !== index))
            }}
          >
            ✕
          </button>
        </div>
      ))}
      {settings.rules.length < MAX_AGE_RULES ? (
        <button
          type="button"
          className="pc-hl-add"
          onClick={() => {
            onRulesChange((current) => [
              ...current,
              { underDays: unusedDays(current), action: { kind: 'highlight' } }
            ])
          }}
        >
          + add rule
        </button>
      ) : null}
    </div>
  )
}
