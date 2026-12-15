import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Test data stands in for real YouTube accounts, so a channel id in a test or fixture keeps the
 * real format: "UC" and 22 URL-safe base64 characters, 24 in all. Code that checks the format
 * (account lookups, notes, stats) treats a short made-up id as no account at all, so a test using
 * one can pass for the wrong reason. A test that means a malformed id says so on the same line,
 * with an `// invalid-id fixture` comment; keep such an id on a short line of its own (a named
 * constant), where the formatter cannot move the comment away from it.
 */
const INVALID_ID_MARKER = 'invalid-id fixture'
const CHANNEL_ID_LENGTH = 24

/**
 * A `UC…` token standing alone: quoted, in a path, or after `youtube:`. Not one inside a longer
 * word, and not the start of a template that builds the rest of the id (`UC…${…}`), whose length
 * only the running test knows.
 */
const CHANNEL_ID_TOKEN = /(?<![\w-])UC[\w-]+(?![\w-]|\$\{)/gu

const SRC = fileURLToPath(new URL('..', import.meta.url))

function isScanned(relativePath: string): boolean {
  return /\.test\.tsx?$/u.test(relativePath) || /(^|[\\/])__fixtures__[\\/]/u.test(relativePath)
}

/** Every malformed channel id in `text` on a line without the marker, as `line: token`. */
function malformedChannelIds(text: string): string[] {
  return text.split('\n').flatMap((line, index) =>
    line.includes(INVALID_ID_MARKER)
      ? []
      : [...line.matchAll(CHANNEL_ID_TOKEN)]
          .map(([token]) => token)
          .filter((token) => token.length !== CHANNEL_ID_LENGTH)
          .map((token) => `${index + 1}: ${token}`)
  )
}

describe('the channel-id scan', () => {
  const SHORT = 'UCshort' // invalid-id fixture
  const LONG = 'UCaaaaaaaaaaaaaaaaaaaaaaa' // invalid-id fixture
  const VALID = 'UCaaaaaaaaaaaaaaaaaaaaaa'

  it('flags a short or long id, quoted, prefixed or in a path', () => {
    expect(malformedChannelIds(`creatorId: '${SHORT}'`)).toEqual([`1: ${SHORT}`])
    expect(malformedChannelIds(`x\nyoutube:${SHORT}`)).toEqual([`2: ${SHORT}`])
    expect(malformedChannelIds(`'youtube/${SHORT}/'`)).toEqual([`1: ${SHORT}`])
    expect(malformedChannelIds(`id: ${LONG}`)).toEqual([`1: ${LONG}`])
  })

  it('passes a real-format id, UC inside a word, a template prefix and a marked line', () => {
    expect(malformedChannelIds(`'${VALID}' youtube/${VALID}/ youtube:${VALID}`)).toEqual([])
    expect(malformedChannelIds('SUCCESS PRODUCT_UCx')).toEqual([])
    expect(malformedChannelIds('`UCab${suffix}`')).toEqual([])
    expect(malformedChannelIds(`'${SHORT}' // ${INVALID_ID_MARKER}`)).toEqual([])
  })
})

describe('test and fixture channel ids', () => {
  it('keep the 24-character format unless the line marks them as deliberately invalid', () => {
    const offenders = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter(isScanned)
      .flatMap((file) =>
        malformedChannelIds(readFileSync(join(SRC, file), 'utf8')).map((hit) => `${file}:${hit}`)
      )
    expect(offenders).toEqual([])
  })
})
