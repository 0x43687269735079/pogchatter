/**
 * `promise`, or a rejection once `ms` have passed without it settling. The work behind the promise
 * is not cancelled: its late result is simply ignored by whoever awaited this.
 *
 * Args:
 *   promise: The work to wait for.
 *   ms: How long to wait.
 */
export function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`no answer within ${ms} ms`))
    }, ms)
  })
  return Promise.race([promise, deadline]).finally(() => {
    clearTimeout(timer)
  })
}
