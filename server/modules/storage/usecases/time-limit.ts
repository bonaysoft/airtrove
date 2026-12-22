export async function withinLimit<T>(limitMs: number, late: T, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stopped = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(late), limitMs)
  })
  try {
    return await Promise.race([work(stopped.signal), limit])
  } finally {
    clearTimeout(timer)
    stopped.abort()
  }
}
