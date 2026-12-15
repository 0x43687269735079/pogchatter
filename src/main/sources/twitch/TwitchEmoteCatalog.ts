import type { EmoteEngine } from '@main/emotes/EmoteEngine'
import type { ResolvedEmote } from '@main/emotes/types'
import type { TwitchAuthManager } from '@main/sources/twitch/TwitchAuthManager'
import type { TwitchEmoteProvider, UserEmotes } from '@main/sources/twitch/TwitchEmoteProvider'

type CatalogAuth = Pick<TwitchAuthManager, 'isLoggedIn' | 'clientId' | 'userId' | 'helixFetch'>

/** The account's emotes as last applied, for the account they were read for. */
type UserPart = UserEmotes & { userId: string }

/**
 * The Twitch native emote catalogue (global + the account's usable emotes) in the engine: loaded
 * on login and on refresh, cleared on logout. Personal emotes need the `user:read:emotes` scope.
 *
 * A part whose fetch failed keeps what it last loaded, so a failed refresh never turns emotes
 * already shown back into text; a part Helix answered as empty is cleared. While the account's
 * list has only ever been read in part, each read adds to it. The account's part is kept only for
 * the account it was loaded for.
 */
export class TwitchEmoteCatalog {
  readonly #provider: TwitchEmoteProvider
  readonly #engine: Pick<EmoteEngine, 'setTwitchGlobal' | 'clearTwitch'>
  #global: ResolvedEmote[] = []
  #user: UserPart | undefined

  constructor(
    provider: TwitchEmoteProvider,
    engine: Pick<EmoteEngine, 'setTwitchGlobal' | 'clearTwitch'>
  ) {
    this.#provider = provider
    this.#engine = engine
  }

  async load(auth: CatalogAuth): Promise<void> {
    if (!auth.isLoggedIn || auth.clientId === undefined) {
      this.#global = []
      this.#user = undefined
      this.#engine.clearTwitch()
      return
    }
    const helix = (url: string): Promise<Response | undefined> => auth.helixFetch(url)
    const userId = auth.userId
    const [global, user] = await Promise.all([
      this.#provider.fetchGlobal(helix),
      userId === undefined ? Promise.resolve(undefined) : this.#provider.fetchUser(userId, helix)
    ])
    if (!auth.isLoggedIn || auth.userId !== userId) {
      // The login changed while this was read; the load that change started applies instead.
      return
    }
    this.#global = global ?? this.#global
    this.#user = this.#userPart(userId, user)
    this.#engine.setTwitchGlobal([...this.#global, ...(this.#user?.emotes ?? [])])
  }

  /**
   * The account's part after a fetch for `userId` answered `fetched` (undefined: its first page
   * failed). A whole list replaces the part. The pages read before a later page failed are added
   * to a part that is itself partial, which stays partial: an emote read once stays until a whole
   * list says otherwise, since the account's emotes can move between pages from one read to the
   * next. Such pages never replace or add to a whole list. After a first-page failure the part
   * loaded earlier for this account stays; another account's part is never kept.
   */
  #userPart(userId: string | undefined, fetched: UserEmotes | undefined): UserPart | undefined {
    if (userId === undefined) {
      return undefined
    }
    const stored = this.#user?.userId === userId ? this.#user : undefined
    if (fetched === undefined) {
      return stored
    }
    if (fetched.complete || stored === undefined) {
      return { userId, ...fetched }
    }
    if (stored.complete) {
      return stored
    }
    return { ...stored, emotes: mergeByCode(stored.emotes, fetched.emotes) }
  }
}

/**
 * The emotes of both lists, one per code, which is how the engine tells emotes apart; `newer`'s
 * emote stands for a code both have.
 */
function mergeByCode(older: ResolvedEmote[], newer: ResolvedEmote[]): ResolvedEmote[] {
  const byCode = new Map<string, ResolvedEmote>()
  for (const emote of [...older, ...newer]) {
    byCode.set(emote.code, emote)
  }
  return [...byCode.values()]
}
