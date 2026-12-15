import type { EmoteLink } from '@shared/model'

/** The link between two scope keys, the smaller (in code-unit order) as `a`. */
export function emoteLinkOf(x: string, y: string): EmoteLink {
  return x < y ? { a: x, b: y } : { a: y, b: x }
}

/** The other side of every link in `links` that holds `key`, in list order. */
export function linkedKeys(links: readonly EmoteLink[], key: string): string[] {
  const keys: string[] = []
  for (const link of links) {
    if (link.a === key) {
      keys.push(link.b)
    } else if (link.b === key) {
      keys.push(link.a)
    }
  }
  return keys
}

/**
 * Link two scope keys, or unlink them: the list without their link when it holds it, otherwise
 * with it appended. The input list is left as it was, and so is the order of the other links (the
 * settings store checks, sorts and caps what it saves).
 */
export function toggleEmoteLink(links: readonly EmoteLink[], x: string, y: string): EmoteLink[] {
  const link = emoteLinkOf(x, y)
  const others = links.filter((item) => item.a !== link.a || item.b !== link.b)
  return others.length === links.length ? [...links, link] : others
}
