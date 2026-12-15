/**
 * youtubei.js surfaces an HTTP error as `…failed with status code <n>`; a 401/403 means the
 * session's rotating cookie (`__Secure-1PSIDTS`) aged out. Shared by the auth manager's write
 * recovery and the live reader's read recovery so both classify the same failure identically.
 */
export function isAuthError(error: unknown): boolean {
  return error instanceof Error && /failed with status code (401|403)/.test(error.message)
}

/**
 * The pasted cookies built a session but it is not logged in (incomplete or expired identity
 * cookies). Distinct from {@link isAuthError} (an HTTP 401/403): there's no rotating-token to refresh,
 * the cookies are simply not a signed-in session — so restore must discard them rather than keep
 * retrying a session that can never authenticate.
 */
export class NotLoggedInError extends Error {
  constructor() {
    super('Those cookies are not signed in to YouTube — copy them while logged in')
    this.name = 'NotLoggedInError'
  }
}

/** The HTTP status youtubei.js reported for a failed InnerTube request, if the error has one. */
export function httpStatusOf(error: unknown): number | undefined {
  if (!(error instanceof Error)) {
    return undefined
  }
  const match = /failed with status code (\d{3})/.exec(error.message)
  return match?.[1] === undefined ? undefined : Number(match[1])
}

/**
 * The login, logout or channel selection changed while an operation that began under the earlier
 * session was still running. The operation stopped without sending, installing or deleting
 * anything.
 */
export class SessionChangedError extends Error {
  constructor() {
    super('Your YouTube login changed while this was in progress — try again')
    this.name = 'SessionChangedError'
  }
}

/**
 * A write (a chat message or a moderation action) was dispatched but YouTube's answer never arrived
 * (network error, abort, timeout), was a 5xx, or (for a moderation action) arrived without YouTube's
 * success marker, so it may or may not have taken effect. It is never sent again automatically: a
 * replay could post or act twice.
 */
export class DeliveryUnknownError extends Error {
  constructor(cause: unknown) {
    super('YouTube did not confirm this — check the chat before trying again', { cause })
    this.name = 'DeliveryUnknownError'
  }
}
