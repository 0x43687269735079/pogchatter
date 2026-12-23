import { type ReactElement, useState } from 'react'
import type { AuthState } from '@shared/model'
import { TabContextMenu, type TabContextMenuItem } from '@renderer/components/TabContextMenu'
import { WindowControls } from '@renderer/components/WindowControls'

interface TitlebarProps {
  auth: AuthState
  onAdd: () => void
  onSearch: () => void
  onSettings: () => void
  onTwitchLogin: () => void
  onTwitchLogout: () => void
  onYouTubeLogin: () => void
  onYouTubeLogout: () => void
  onYouTubePickChannel: () => void
}

/**
 * A signed-in account: one button naming it, which opens what can be done with it. In a narrow
 * window the name gives way and only the platform tag stays (see `.pc-titlebar` in styles.css), so
 * the label carries both for a tooltip and a screen reader.
 */
function AccountChip(props: {
  tag: 'tw' | 'yt'
  platform: string
  name: string
  actions: TabContextMenuItem[]
}): ReactElement {
  const { tag, platform, name, actions } = props
  const [anchor, setAnchor] = useState<{ x: number; y: number } | undefined>(undefined)
  const label = `${platform} account: ${name}`
  return (
    <>
      <button
        type="button"
        className="pc-chip act"
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={anchor !== undefined}
        onClick={(event) => {
          // From the button, not the pointer: a key press has no position.
          const rect = event.currentTarget.getBoundingClientRect()
          setAnchor({ x: rect.left, y: rect.bottom + 4 })
        }}
      >
        <span className={`tag ${tag}`}>{tag.toUpperCase()}</span>
        <span className="who">{name}</span>
        <span className="car" aria-hidden="true">
          ▾
        </span>
      </button>
      {anchor !== undefined ? (
        <TabContextMenu
          anchor={anchor}
          items={actions.map((action) => ({
            ...action,
            onSelect: () => {
              setAnchor(undefined)
              action.onSelect()
            }
          }))}
          onClose={() => {
            setAnchor(undefined)
          }}
        />
      ) : null}
    </>
  )
}

function LoginChip(props: {
  tag: 'tw' | 'yt'
  platform: string
  onLogin: () => void
}): ReactElement {
  const { tag, platform, onLogin } = props
  const label = `Log in to ${platform}`
  return (
    <button
      type="button"
      className="pc-chip act"
      title={label}
      aria-label={label}
      onClick={onLogin}
    >
      <span className={`tag ${tag} off`}>{tag.toUpperCase()}</span>
      <span className="who">log in</span>
    </button>
  )
}

function TwitchChip(props: {
  twitch: AuthState['twitch']
  onLogin: () => void
  onLogout: () => void
}): ReactElement {
  const { twitch, onLogin, onLogout } = props
  if (!twitch.configured) {
    return (
      <span className="pc-chip" title="Twitch is read-only: set TWITCH_CLIENT_ID to enable sending">
        <span className="tag tw off">TW</span>
        <span className="who">read-only</span>
      </span>
    )
  }
  if (!twitch.loggedIn) {
    return <LoginChip tag="tw" platform="Twitch" onLogin={onLogin} />
  }
  return (
    <AccountChip
      tag="tw"
      platform="Twitch"
      name={twitch.userName ?? 'signed in'}
      actions={[{ label: 'log out', onSelect: onLogout }]}
    />
  )
}

function YouTubeChip(props: {
  youtube: AuthState['youtube']
  onLogin: () => void
  onLogout: () => void
  onPickChannel: () => void
}): ReactElement {
  const { youtube, onLogin, onLogout, onPickChannel } = props
  if (!youtube.loggedIn) {
    return <LoginChip tag="yt" platform="YouTube" onLogin={onLogin} />
  }
  const selected = youtube.channels.find((channel) => channel.id === youtube.selectedChannelId)
  return (
    <AccountChip
      tag="yt"
      platform="YouTube"
      name={selected?.name ?? 'signed in'}
      actions={[
        ...(youtube.channels.length > 1
          ? [{ label: 'switch channel', onSelect: onPickChannel }]
          : []),
        {
          label: 'update cookies',
          hint: 'Re-paste cookies if the session expires',
          onSelect: onLogin
        },
        { label: 'log out', onSelect: onLogout }
      ]}
    />
  )
}

/**
 * Frameless title bar: wordmark, account chips, add-channel, and platform window controls. It
 * narrows with the window in CSS alone; the window controls and room to drag by are never given up.
 */
export function Titlebar({
  auth,
  onAdd,
  onSearch,
  onSettings,
  onTwitchLogin,
  onTwitchLogout,
  onYouTubeLogin,
  onYouTubeLogout,
  onYouTubePickChannel
}: TitlebarProps): ReactElement {
  const macClass = window.win.platform === 'darwin' ? ' plat-mac' : ''
  const findKeys = window.win.platform === 'darwin' ? '⌘F' : 'Ctrl+F'
  return (
    <header className={`pc-titlebar${macClass}`}>
      <span className="pc-wordmark">
        <span className="pc-logo">
          pog<span className="blk">chatter</span>
        </span>
        <span className="pc-ver" title="pogchatter version">
          v{__APP_VERSION__}
        </span>
      </span>
      <span className="pc-tb-spacer" />
      <TwitchChip twitch={auth.twitch} onLogin={onTwitchLogin} onLogout={onTwitchLogout} />
      <YouTubeChip
        youtube={auth.youtube}
        onLogin={onYouTubeLogin}
        onLogout={onYouTubeLogout}
        onPickChannel={onYouTubePickChannel}
      />
      <button
        type="button"
        className="pc-tb-btn"
        title="Add a channel"
        aria-label="Add a channel"
        onClick={onAdd}
      >
        +<span className="lbl"> channel</span>
      </button>
      <button
        type="button"
        className="pc-tb-btn icon"
        title={`Search chats (${findKeys})`}
        aria-label="Search chats"
        onClick={onSearch}
      >
        🔍
      </button>
      <button
        type="button"
        className="pc-tb-btn icon"
        // The version, too: a narrow window drops it from beside the wordmark.
        title={`Settings (pogchatter v${__APP_VERSION__})`}
        aria-label="Settings"
        onClick={onSettings}
      >
        ⚙
      </button>
      <WindowControls />
    </header>
  )
}
