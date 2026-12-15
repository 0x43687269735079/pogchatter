import {
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
  useMemo,
  useRef,
  useState
} from 'react'
import {
  type ColumnEmotes,
  type EmoteProviderSettings,
  type Favourite,
  type HiddenSevenTvSet,
  MAX_FAVOURITES,
  MAX_HIDDEN_SEVENTV_SETS
} from '@shared/model'
import { type EmojiCatalog, buildSuggestions, groupEmoteSets } from '@renderer/emoji'
import { type FavouriteTile, favouriteKey, resolveFavourites } from '@renderer/favourites'
import { type GridDirection, moveGridIndex } from '@renderer/listNav'

const TAB_ICON: Record<string, string> = {
  people: '😀',
  nature: '🐶',
  foods: '🍔',
  activity: '⚽️',
  places: '✈️',
  objects: '💡',
  symbols: '❤️',
  flags: '🏳️'
}

const FAVOURITES_TAB = 'favourites'
const EMOTES_TAB = 'emotes'

const GRID_KEY: Record<string, GridDirection | undefined> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down'
}

/** Roving arrow-key navigation over the visible grid cells (Enter activates the focused cell). */
function handleGridKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
  const direction = GRID_KEY[event.key]
  if (direction === undefined) {
    return
  }
  // Arrows are grid-local: never let them bubble to the window-level column-switch/reorder
  // shortcuts (a focused cell is a button, so App's input-focus bail doesn't cover it).
  event.stopPropagation()
  // Modified arrows (Alt+Arrow is the column-reorder chord) neither move grid focus nor fall
  // through to the global handlers.
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) {
    return
  }
  const grid = event.currentTarget
  const cells = [...grid.querySelectorAll<HTMLButtonElement>('.pc-picker-cell')]
  const index = cells.findIndex((cell) => cell === document.activeElement)
  if (index === -1) {
    return
  }
  event.preventDefault()
  const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').length
  const next = cells[moveGridIndex(index, direction, columns, cells.length)]
  next?.focus()
  next?.scrollIntoView({ block: 'nearest' })
}

/**
 * What an Enter does on a cell. A fresh Shift+Enter toggles the star; every repeated Enter, with
 * or without Shift, is swallowed, so holding Shift+Enter toggles (and saves) once, and a held
 * Enter whose focus moved to a neighbour (an unstar removed the tile), or whose Shift was released
 * mid-repeat, never inserts. Undefined for a fresh Enter (the cell inserts) and any other key.
 */
export function starKeyAction(event: {
  key: string
  shiftKey: boolean
  repeat: boolean
}): 'toggle' | 'swallow' | undefined {
  if (event.key !== 'Enter') {
    return undefined
  }
  if (event.repeat) {
    return 'swallow'
  }
  return event.shiftKey ? 'toggle' : undefined
}

/**
 * Which of `count` tiles takes focus when the one at `index` is about to be removed: the next,
 * else the previous; undefined when it is the only one (focus then goes to the search input).
 */
export function focusAfterRemoval(count: number, index: number): number | undefined {
  if (index + 1 < count) {
    return index + 1
  }
  return index > 0 ? index - 1 : undefined
}

type ToggleFavourite = (favourite: Favourite, cell: HTMLButtonElement) => void

interface PickerCellProps {
  favourite: Favourite
  starred: boolean
  title: string
  /** Insert the cell's text. Absent when a click inserts nothing. */
  onPick?: (() => void) | undefined
  /** An unavailable favourite: greyed, and it inserts nothing. */
  unavailable?: boolean
  /** Star or unstar the cell's favourite; `cell` is the cell's button. */
  onToggleFavourite: ToggleFavourite
  children: ReactNode
}

/**
 * One grid cell. A click (or Enter) inserts; a right-click or Shift+Enter only stars or unstars
 * it, never inserting and never reaching the column's handlers behind the picker.
 */
function PickerCell({
  favourite,
  starred,
  title,
  onPick,
  unavailable = false,
  onToggleFavourite,
  children
}: PickerCellProps): ReactElement {
  return (
    <button
      type="button"
      className={unavailable ? 'pc-picker-cell off' : 'pc-picker-cell'}
      title={title}
      aria-disabled={onPick === undefined ? true : undefined}
      onClick={onPick}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onToggleFavourite(favourite, event.currentTarget)
      }}
      onKeyDown={(event) => {
        const action = starKeyAction(event)
        if (action === undefined) {
          return
        }
        event.preventDefault()
        event.stopPropagation()
        if (action === 'toggle') {
          onToggleFavourite(favourite, event.currentTarget)
        }
      }}
    >
      {children}
      {starred ? (
        <span className="pc-picker-star" aria-hidden="true">
          ★
        </span>
      ) : null}
    </button>
  )
}

/** A cell's tooltip and click action, from the text it inserts and its label. */
type CellAction = (
  insert: string,
  label: string
) => { title: string; onPick: (() => void) | undefined }

/**
 * The cells' click action: insert through `onPick`, or, with nowhere to insert (a read-only
 * column), nothing, with a tooltip that says why.
 */
function cellAction(onPick: ((insert: string) => void) | undefined): CellAction {
  if (onPick === undefined) {
    return (_insert, label) => ({
      title: `${label} (read-only column: a click inserts nothing)`,
      onPick: undefined
    })
  }
  return (insert, label) => ({
    title: label,
    onPick: () => {
      onPick(insert)
    }
  })
}

/** A starred emote's snapshot image, or its code once the image fails to load. */
function SnapshotImage({ url, code }: { url: string; code: string }): ReactElement {
  const [failed, setFailed] = useState(false)
  if (failed) {
    return <span className="pc-picker-code">{code}</span>
  }
  return (
    <img
      className="pc-picker-emote"
      src={url}
      alt={code}
      onError={() => {
        setFailed(true)
      }}
    />
  )
}

interface FavouriteCellsProps {
  tiles: FavouriteTile[]
  /** `:shortcode:` by native emoji, for the tooltip; an emoji missing from it shows itself. */
  emojiTitles: ReadonlyMap<string, string>
  action: CellAction
  onToggleFavourite: ToggleFavourite
}

/** The Favourites tab's cells in the order starred, or a hint naming the gesture when empty. */
function FavouriteCells({
  tiles,
  emojiTitles,
  action,
  onToggleFavourite
}: FavouriteCellsProps): ReactElement {
  if (tiles.length === 0) {
    return (
      <div className="pc-picker-empty">
        Right-click or Shift+Enter an emote or emoji to star it.
      </div>
    )
  }
  return (
    <>
      {tiles.map((tile) => {
        if (tile.kind === 'emoji') {
          return (
            <PickerCell
              key={`emoji:${tile.native}`}
              favourite={{ kind: 'emoji', native: tile.native }}
              starred
              {...action(tile.native, emojiTitles.get(tile.native) ?? tile.native)}
              onToggleFavourite={onToggleFavourite}
            >
              <span className="pc-picker-emoji">{tile.native}</span>
            </PickerCell>
          )
        }
        if (!tile.available) {
          return (
            <PickerCell
              key={`emote:${tile.code}`}
              favourite={tile.snapshot}
              starred
              title={`${tile.code} (not available in this channel)`}
              unavailable
              onToggleFavourite={onToggleFavourite}
            >
              {tile.showImage ? (
                <SnapshotImage url={tile.snapshot.url} code={tile.code} />
              ) : (
                <span className="pc-picker-code">{tile.code}</span>
              )}
            </PickerCell>
          )
        }
        const { emote } = tile
        return (
          <PickerCell
            key={`emote:${tile.code}`}
            favourite={emoteFavourite(emote)}
            starred
            {...action(tile.code, tile.code)}
            onToggleFavourite={onToggleFavourite}
          >
            <img className="pc-picker-emote" src={emote.url} alt={tile.code} />
          </PickerCell>
        )
      })}
    </>
  )
}

type EmoteFavourite = Extract<Favourite, { kind: 'emote' }>

/** The favourite starring this emote stores: its code and a snapshot of how it looks. */
function emoteFavourite(emote: Omit<EmoteFavourite, 'kind'>): EmoteFavourite {
  return {
    kind: 'emote',
    code: emote.code,
    provider: emote.provider,
    url: emote.url,
    animated: emote.animated
  }
}

/** What the picker's last star or hide did, for its status line. */
export type PickerOutcome =
  | { kind: 'starred' | 'unstarred'; label: string }
  | { kind: 'favourites-full' }
  | { kind: 'hidden-sets-full' }

/**
 * What toggling `favourite` does: unstar it when `starred`, otherwise star it, unless the list
 * already holds {@link MAX_FAVOURITES} (`count`), when the star is refused.
 */
export function favouriteOutcome(
  favourite: Favourite,
  starred: boolean,
  count: number
): PickerOutcome {
  const label = favourite.kind === 'emoji' ? favourite.native : favourite.code
  if (starred) {
    return { kind: 'unstarred', label }
  }
  return count >= MAX_FAVOURITES ? { kind: 'favourites-full' } : { kind: 'starred', label }
}

/**
 * Whether toggling a 7TV set is refused: hiding one more when {@link MAX_HIDDEN_SEVENTV_SETS}
 * (`count`) are hidden already. A show, or a hide below the cap, goes through with no outcome to
 * report.
 */
export function hiddenSetOutcome(hidden: boolean, count: number): PickerOutcome | undefined {
  return !hidden && count >= MAX_HIDDEN_SEVENTV_SETS ? { kind: 'hidden-sets-full' } : undefined
}

/** The status line's text for `outcome`; empty before any. */
export function outcomeText(outcome: PickerOutcome | undefined): string {
  switch (outcome?.kind) {
    case undefined:
      return ''
    case 'starred':
      return `Starred ${outcome.label}.`
    case 'unstarred':
      return `Unstarred ${outcome.label}.`
    case 'favourites-full':
      return `${MAX_FAVOURITES} favourites already. Unstar one to star another.`
    case 'hidden-sets-full':
      return `${MAX_HIDDEN_SEVENTV_SETS} 7TV sets are hidden already. Show one to hide another.`
  }
}

interface EmojiPickerProps {
  catalog: EmojiCatalog | undefined
  columnEmotes: ColumnEmotes
  /** The settings' favourites, in the order they were starred. */
  favourites: readonly Favourite[]
  /** The settings' emote providers: a switched-off provider's snapshot images are not loaded. */
  emoteProviders: EmoteProviderSettings
  /** Star an emote or emoji, or unstar it, through the settings. */
  onToggleFavourite: (favourite: Favourite) => void
  /** How many 7TV sets the settings hide, across every channel; a hide at the cap is refused. */
  hiddenSetCount: number
  /**
   * Hide a source's 7TV set in this column's channel, or show it again, by the entries its header
   * names: the one that hiding it stores, or every one that hides it now.
   */
  onToggleHiddenSet: (entries: readonly HiddenSevenTvSet[]) => void
  /**
   * Insert a cell's text into the composer. Absent for a read-only column: a click then inserts
   * nothing, while starring and hiding sets still work.
   */
  onPick?: ((insert: string) => void) | undefined
  onClose: () => void
}

/** Tabbed emoji/emote grid with search, floating above the chat input. */
export function EmojiPicker({
  catalog,
  columnEmotes,
  favourites,
  emoteProviders,
  onToggleFavourite,
  hiddenSetCount,
  onToggleHiddenSet,
  onPick,
  onClose
}: EmojiPickerProps): ReactElement {
  const { emotes, channel } = columnEmotes
  const action = cellAction(onPick)
  const emoteSets = useMemo(
    () => groupEmoteSets(columnEmotes.emotes, columnEmotes.sources),
    [columnEmotes]
  )
  const favouriteKeys = useMemo(() => new Set(favourites.map(favouriteKey)), [favourites])
  const favouriteTiles = useMemo(
    () => resolveFavourites(favourites, emotes, emoteProviders),
    [favourites, emotes, emoteProviders]
  )
  const emojiTitles = useMemo(
    () =>
      new Map(
        catalog?.categories.flatMap((category) =>
          category.emojis.map((entry) => [entry.native, `:${entry.shortcode}:`] as const)
        )
      ),
    [catalog]
  )
  const [query, setQuery] = useState('')
  // A hidden set has no emotes but keeps its header, which is the only place to show it again.
  const [tab, setTab] = useState(
    favourites.length > 0 ? FAVOURITES_TAB : emoteSets.length > 0 ? EMOTES_TAB : 'people'
  )
  const [outcome, setOutcome] = useState<PickerOutcome | undefined>(undefined)
  const searchRef = useRef<HTMLInputElement>(null)
  const trimmed = query.trim()

  const results = useMemo(
    () =>
      catalog === undefined || trimmed === '' ? [] : buildSuggestions(trimmed, emotes, catalog, 80),
    [catalog, emotes, trimmed]
  )

  // Showing a set always goes through; hiding one more at the cap is refused here and sends nothing.
  // A show or hide that goes through clears the line, so it never names an older toggle.
  function toggleHiddenSet(entries: readonly HiddenSevenTvSet[], hidden: boolean): void {
    const next = hiddenSetOutcome(hidden, hiddenSetCount)
    setOutcome(next)
    if (next === undefined) {
      onToggleHiddenSet(entries)
    }
  }

  // Unstarring always goes through; starring one more at the cap is refused here and sends nothing.
  function toggleFavourite(favourite: Favourite, cell: HTMLButtonElement): void {
    const starred = favouriteKeys.has(favouriteKey(favourite))
    const next = favouriteOutcome(favourite, starred, favourites.length)
    setOutcome(next)
    if (next.kind === 'favourites-full') {
      return
    }
    // An unstar on the Favourites tab removes the tile, so focus leaves it first.
    if (next.kind === 'unstarred' && tab === FAVOURITES_TAB && trimmed === '') {
      moveFocusOff(cell)
    }
    onToggleFavourite(favourite)
  }

  // Focus goes to the next tile in the grid, else the previous one, else the search input.
  function moveFocusOff(cell: HTMLButtonElement): void {
    if (document.activeElement !== cell) {
      return
    }
    const grid = cell.closest('.pc-picker-grid')
    const cells =
      grid === null ? [] : [...grid.querySelectorAll<HTMLButtonElement>('.pc-picker-cell')]
    const target = focusAfterRemoval(cells.length, cells.indexOf(cell))
    const next = target === undefined ? searchRef.current : cells[target]
    next?.focus()
  }

  const tabs = [
    { id: FAVOURITES_TAB, icon: '★' },
    ...(emoteSets.length > 0 ? [{ id: EMOTES_TAB, icon: '🎭' }] : []),
    ...(catalog?.categories.map((category) => ({
      id: category.id,
      icon: TAB_ICON[category.id] ?? '·'
    })) ?? [])
  ]
  const categoryEmojis = catalog?.categories.find((category) => category.id === tab)?.emojis ?? []

  return (
    <div
      className="pc-picker"
      data-owns-keys
      onKeyDown={(event) => {
        // Escape closes just the picker; never the column/global handlers behind it.
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="pc-picker-search">
        <input
          ref={searchRef}
          autoFocus
          value={query}
          placeholder="search emoji & emotes"
          aria-label="Search emoji and emotes"
          onChange={(event) => {
            setQuery(event.target.value)
          }}
        />
        <button type="button" className="pc-x" aria-label="Close picker" onClick={onClose}>
          ✕
        </button>
      </div>

      {trimmed !== '' ? (
        <div className="pc-picker-grid" onKeyDown={handleGridKeyDown}>
          {results.length === 0 ? <div className="pc-picker-empty">no matches</div> : null}
          {results.map((suggestion) => {
            const favourite: Favourite =
              suggestion.kind === 'emoji'
                ? { kind: 'emoji', native: suggestion.native }
                : emoteFavourite({ ...suggestion, code: suggestion.insert })
            return (
              <PickerCell
                key={suggestion.key}
                favourite={favourite}
                starred={favouriteKeys.has(favouriteKey(favourite))}
                {...action(suggestion.insert, suggestion.label)}
                onToggleFavourite={toggleFavourite}
              >
                {suggestion.kind === 'emoji' ? (
                  <span className="pc-picker-emoji">{suggestion.native}</span>
                ) : (
                  <img className="pc-picker-emote" src={suggestion.url} alt={suggestion.label} />
                )}
              </PickerCell>
            )
          })}
        </div>
      ) : (
        <>
          <div className="pc-picker-tabs">
            {tabs.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className={entry.id === tab ? 'pc-picker-tab on' : 'pc-picker-tab'}
                aria-label={entry.id}
                onClick={() => {
                  setTab(entry.id)
                  setOutcome(undefined)
                }}
              >
                {entry.icon}
              </button>
            ))}
          </div>
          <div className="pc-picker-grid" onKeyDown={handleGridKeyDown}>
            {tab === FAVOURITES_TAB ? (
              <FavouriteCells
                tiles={favouriteTiles}
                emojiTitles={emojiTitles}
                action={action}
                onToggleFavourite={toggleFavourite}
              />
            ) : tab === EMOTES_TAB ? (
              emoteSets.map(({ hideKey, showKeys, ...set }) => (
                <Fragment key={set.id}>
                  <div className="pc-picker-sethead">
                    {set.label}
                    <span className="ct">{set.hidden ? 'hidden' : set.emotes.length}</span>
                    {hideKey !== undefined && channel !== undefined ? (
                      <button
                        type="button"
                        className="pc-x"
                        onClick={() => {
                          const sources = showKeys ?? [hideKey]
                          toggleHiddenSet(
                            sources.map((source) => ({ channel, source })),
                            set.hidden
                          )
                        }}
                      >
                        {set.hidden ? 'Show' : 'Hide'}
                      </button>
                    ) : null}
                  </div>
                  {set.emotes.map((emote) => {
                    const favourite = emoteFavourite(emote)
                    return (
                      <PickerCell
                        key={`${emote.provider}:${emote.code}`}
                        favourite={favourite}
                        starred={favouriteKeys.has(favouriteKey(favourite))}
                        {...action(emote.code, emote.code)}
                        onToggleFavourite={toggleFavourite}
                      >
                        <img className="pc-picker-emote" src={emote.url} alt={emote.code} />
                      </PickerCell>
                    )
                  })}
                </Fragment>
              ))
            ) : (
              categoryEmojis.map((entry) => {
                const favourite: Favourite = { kind: 'emoji', native: entry.native }
                return (
                  <PickerCell
                    key={entry.shortcode}
                    favourite={favourite}
                    starred={favouriteKeys.has(favouriteKey(favourite))}
                    {...action(entry.native, `:${entry.shortcode}:`)}
                    onToggleFavourite={toggleFavourite}
                  >
                    <span className="pc-picker-emoji">{entry.native}</span>
                  </PickerCell>
                )
              })
            )}
          </div>
        </>
      )}
      {/* Outside the scrolling grid, so the last outcome is always in view and announced. */}
      <div className="pc-picker-status" role="status">
        {outcomeText(outcome)}
      </div>
    </div>
  )
}
