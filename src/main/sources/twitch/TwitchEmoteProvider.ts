import type { ResolvedEmote } from '@main/emotes/types'
import type { HelixFetch } from '@main/sources/twitch/TwitchAuthManager'

const HELIX = 'https://api.twitch.tv/helix'
const USER_EMOTE_PAGES = 20
const DEFAULT_TEMPLATE =
  'https://static-cdn.jtvnw.net/emoticons/v2/{{id}}/{{format}}/{{theme_mode}}/{{scale}}'

interface HelixEmote {
  id: string
  name: string
  format: string[]
  scale: string[]
  theme_mode: string[]
}
interface HelixEmoteResponse {
  data?: HelixEmote[]
  template?: string
  pagination?: { cursor?: string }
}

/** The account's emotes as read; `complete` is false when a later page failed. */
export interface UserEmotes {
  emotes: ResolvedEmote[]
  complete: boolean
}

/** Build the CDN URL for one emote from Helix's `template`, preferring animated/dark/2x. */
export function emoteFromHelix(raw: HelixEmote, template: string): ResolvedEmote {
  const animated = raw.format.includes('animated')
  const scale = raw.scale.includes('2.0') ? '2.0' : (raw.scale[0] ?? '1.0')
  const theme = raw.theme_mode.includes('dark') ? 'dark' : (raw.theme_mode[0] ?? 'light')
  const url = template
    .replace('{{id}}', raw.id)
    .replace('{{format}}', animated ? 'animated' : 'static')
    .replace('{{theme_mode}}', theme)
    .replace('{{scale}}', scale)
  return { code: raw.name, provider: 'twitch', url, zeroWidth: false, animated }
}

/**
 * Fetches the Twitch native emote catalogs from Helix for the input picker/autocomplete:
 * global emotes, the channel's emotes, and (with the `user:read:emotes` scope) the
 * emotes this account is entitled to send. Helix requires a Client-Id and a user token,
 * so callers pass them in. Each fetch answers `undefined` when it failed (transport or API
 * error, including a missing scope), distinct from an empty list Helix answered as empty.
 */
export class TwitchEmoteProvider {
  /** Twitch's global emotes, or `undefined` when the fetch failed. */
  fetchGlobal(helix: HelixFetch): Promise<ResolvedEmote[] | undefined> {
    return this.#fetchPage(`${HELIX}/chat/emotes/global`, helix)
  }

  /**
   * This channel's native emotes, or `undefined` when the fetch itself failed (transport/API error)
   * — distinct from `[]` for a channel with no emotes, so a refresh can clear a stale catalog on a
   * valid-empty result without a failed fetch wiping good emotes.
   */
  fetchChannel(roomId: string, helix: HelixFetch): Promise<ResolvedEmote[] | undefined> {
    const url = `${HELIX}/chat/emotes?broadcaster_id=${encodeURIComponent(roomId)}`
    return this.#fetchPage(url, helix)
  }

  /**
   * The emotes the account can send (paginated), or `undefined` when the first page failed (a
   * scope that wasn't granted included). When a later page fails, the pages read come back with
   * `complete: false`, so a caller can tell them from the whole list.
   */
  async fetchUser(userId: string, helix: HelixFetch): Promise<UserEmotes | undefined> {
    const out: ResolvedEmote[] = []
    let cursor: string | undefined
    for (let page = 0; page < USER_EMOTE_PAGES; page += 1) {
      const base = `${HELIX}/chat/emotes/user?user_id=${encodeURIComponent(userId)}`
      const url = cursor === undefined ? base : `${base}&after=${encodeURIComponent(cursor)}`
      const body = await this.#fetchRaw(url, helix)
      if (body === undefined) {
        return page === 0 ? undefined : { emotes: out, complete: false }
      }
      const template = body.template ?? DEFAULT_TEMPLATE
      for (const raw of body.data ?? []) {
        out.push(emoteFromHelix(raw, template))
      }
      cursor = body.pagination?.cursor
      if (cursor === undefined || cursor === '') {
        break
      }
    }
    return { emotes: out, complete: true }
  }

  async #fetchPage(url: string, helix: HelixFetch): Promise<ResolvedEmote[] | undefined> {
    const body = await this.#fetchRaw(url, helix)
    if (body === undefined) {
      return undefined
    }
    const template = body.template ?? DEFAULT_TEMPLATE
    return (body.data ?? []).map((raw) => emoteFromHelix(raw, template))
  }

  async #fetchRaw(url: string, helix: HelixFetch): Promise<HelixEmoteResponse | undefined> {
    try {
      const response = await helix(url)
      if (response === undefined || !response.ok) {
        return undefined
      }
      return (await response.json()) as HelixEmoteResponse
    } catch {
      return undefined
    }
  }
}
