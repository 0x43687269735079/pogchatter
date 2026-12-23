# pogchatter

A Chatterino-style desktop client that merges **Twitch** and **YouTube Live** chat into one
multi-column window. Built with Electron, React, and TypeScript.

- Side-by-side channel columns for Twitch and YouTube
- Send messages, emotes, and YouTube emoji from a unified composer
- Right-click moderation (report/block; remove/timeout/ban when you are a mod or the broadcaster)
- Reveal deleted messages and highlight/ping on specific users or keywords
- A moderation panel of flagged and held messages (optionally open from launch), and a user card
  with private moderator notes that can load a chatter's messages from your local chat logs, for
  the chat you're in or across every logged stream (also opened from a row of the YouTube chat
  stats)
- New-account flagging: messages from chatters whose account is younger than a set number of days
  (7 by default) are flagged for review; off by default, nothing is sent to the platform
- Clear a reviewed user's flags from the moderation panel or the right-click menu, so they leave the
  panel and their account age isn't flagged again in that chat until it's reopened
- Live stream details on each column: viewers, uptime, title, category and likes
- Chatter name colours lightened where needed so dark names (navy, black) stay readable
- 7TV / BTTV / FFZ and Twitch emotes, plus the live YouTube emoji catalog
- A donations tab collecting Super Chats, members, cheers, subs and StreamElements tips for the
  streamers you choose (right-click a tab), grouped per streamer across both platforms, with
  currency conversion, a clear button to start the count again, and a switch to hide the panel
- Right-click a tab to open a streamer's YouTube waiting rooms and live chat in order
- Twitch GIFs shown inline as small tiles, expanded on click (or as text, if you turn embedding off);
  spell-check in the composer (US or UK English)

## Install

Download the installer for your platform from the
[releases page](https://github.com/0x43687269735079/pogchatter/releases): a `.dmg` for macOS
(Apple Silicon), an NSIS `-setup.exe` or portable `.zip` for Windows (x64 and arm64), and an
`.AppImage` for Linux (x64 and arm64).

Builds are **not code-signed**, so the OS warns on first launch:

- **macOS** — Gatekeeper blocks the app the first time. Open it once, then go to
  **System Settings → Privacy & Security** and click **Open Anyway**. Alternatively clear the
  quarantine flag: `xattr -cr "/Applications/Pogchatter.app"`.
- **Windows** — SmartScreen shows "Windows protected your PC". Click **More info → Run anyway**.
  Install (or extract the portable zip) to a **local drive**: Windows cannot start the app from a
  network or VM-shared drive — the window never appears.
- **Linux** — mark the AppImage executable first: `chmod +x Pogchatter-*.AppImage`.

### Updating

There is no auto-updater: download the new version and install it over the old one. Settings,
channels, and saved logins survive updates on every platform.

- **Windows** — run the new `-setup.exe`; it removes the previous version automatically (it asks
  to close Pogchatter if it's running). SmartScreen warns again for each new installer.
- **macOS** — drag the new Pogchatter.app over the old one in Applications, and repeat the
  **Open Anyway** step. The next launch may ask for access to "Pogchatter Safe Storage" in your
  keychain — allow it to keep your saved logins (denying just means logging in again).
- **Linux** — replace the old AppImage file with the new one (`chmod +x` again).

### Run from source

With **Node.js 22+** and **pnpm 11** (`corepack enable`):

```sh
pnpm install
pnpm dev           # launch with hot reload
pnpm build:mac     # or build:win / build:linux — installers land in dist/
```

Build each platform on that platform; cross-compiling is not supported.

Before committing, run `prek install` once in your clone ([prek](https://github.com/j178/prek)).
Its hooks refuse commits, tags and `Co-authored-by` lines whose identity isn't listed in
`.github/commit-identities`, and CI runs the same check on every pull request.

## Logging in

Log in from the chips in the app's title bar. You can read chat without logging in; sending and
moderation need an account.

- **Twitch** uses the standard device-code flow: the app shows a short code, you enter it at
  [twitch.tv/activate](https://www.twitch.tv/activate) in any browser, and the app picks the login
  up from there. A public client id is baked in (a public client carries no secret); when running
  from source, set `TWITCH_CLIENT_ID` in a local `.env` to use your own app registration
  (packaged builds ignore `.env` — launch with the environment variable set instead).
- **YouTube** has no official login for third-party chat clients, so the app signs in with
  browser cookies. Use a **private/incognito window**: sign in to youtube.com there, copy the
  **cookie** request header from DevTools (any `/youtubei/` API call carries it), paste it into
  the login dialog, then close the private window *without signing out*. The private window
  matters — the app keeps the session alive by rotating the cookies, which signs that browser
  session out; pasting from your everyday browser would log it out of YouTube instead.
  **These cookies grant broad access to your Google account — only paste them into a build you
  trust.**

## Where your credentials live

Channel list, settings, and credentials are stored under Electron's per-user data directory:

- macOS — `~/Library/Application Support/Pogchatter/`
- Windows — `%APPDATA%\Pogchatter\`
- Linux — `~/.config/Pogchatter/`

On systems with an OS secret store, credentials are **encrypted at rest** via Electron
`safeStorage`: the macOS Keychain, Windows DPAPI, or a Linux Secret Service (GNOME
Keyring/KWallet) holds the encryption key, and decrypted tokens never leave the app's main
process.

On **Linux without a Secret Service**, there is no key to encrypt with: logins are kept in memory
only and are lost when the app closes. The login dialogs warn when this is the case.
Installing/unlocking a keyring fixes it properly; alternatively, Settings → Credentials offers an
explicit opt-in to persist logins as plaintext (`auth.json`, readable only by your user) if you
accept that risk.

Crash minidumps (under `Crashpad/` in the same directory) can contain decrypted credentials
captured from memory. The app deletes dumps older than a week, but scrub that folder before
sharing diagnostics with anyone.

## Network

Everything the app talks to, so you can judge it for yourself:

- **Twitch** — chat over IRC (`irc-ws.chat.twitch.tv`), the Helix API, and the recent-messages
  history service (`recent-messages.robotty.de`) when Twitch chat history is on.
- **YouTube** — the live-chat and channel endpoints the website itself uses.
- **Emotes** — 7TV, BTTV and FFZ (`7tv.io`, `betterttv.net`, `frankerfacez.com`) and their CDNs.
- **Exchange rates** for the donations panel — `open.er-api.com`, with `frankfurter.dev` as the
  fallback; one request a day, carrying only a currency code.
- **Spelling dictionaries** — on Windows and Linux the built-in spell-checker downloads its
  Hunspell dictionary once from Chromium's CDN (a Google host). macOS uses the system checker and
  downloads nothing. Turn spelling off in Settings to avoid it.
- **Twitch GIFs** — a GIF message is shown inline as a small tile (click it to see the GIF at its
  own size), loaded from GIPHY's CDN (`*.giphy.com`, the only host accepted) the same way twitch.tv
  loads it. GIPHY refuses these URLs as a page you open directly, so there is no "open in browser"
  for them. Turning **Twitch GIFs** off in Settings → Emotes shows each GIF's name as text instead,
  and then nothing is fetched from GIPHY.

Nothing else is contacted. The optional **raw message log** (Settings → Advanced) writes every
inbound Twitch and YouTube message verbatim to a `raw` folder inside the chat-log folder — it stores
full message content, and it is off by default. On macOS and Linux the folder and its files are
created readable by your user only; on Windows they inherit the chat-log folder's permissions. If
the disk can't keep up, lines are dropped rather than queued, and a `{"dropped": N}` line records
the gap.

## Disclaimer

pogchatter is not affiliated with, endorsed by, or sponsored by YouTube, Google, or Twitch. All
trademarks and registered trademarks belong to their respective owners.

The YouTube side is built on the same private ("InnerTube") APIs that youtube.com itself uses —
not a public, versioned API. YouTube can change them at any time without notice, and when that
happens chat features may break until the app's parsers catch up. Expect the app to stop working
at any point, without warning.

## AI usage

This project doubles as a study in prompt engineering and orchestrating AI coding agents: most of
the code was written by AI models under human direction. Design decisions were made by hand, and
the generated code around account logins and moderation actions was human-reviewed and verified
on real hardware. The AI tools used so far:

- Claude Code (Claude Opus 4.8, Claude Fable 5)
- OpenAI Codex (Codex CLI)
- claude.ai

## License

**MIT** — see [LICENSE](LICENSE). License and notice texts for all bundled dependencies are in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
