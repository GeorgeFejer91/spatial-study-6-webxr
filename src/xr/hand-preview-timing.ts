export function createHandPreviewTiming() {
  const intervals = new Float64Array(256)
  let lastTime: number | null = null
  let count = 0
  let elapsedMs = 0
  let totalHandMs = 0

  return {
    record(timeMs: number, handMs: number) {
      const previousTime = lastTime
      lastTime = timeMs
      if (previousTime === null || timeMs <= previousTime) return null
      const interval = timeMs - previousTime
      intervals[count++] = interval
      elapsedMs += interval
      totalHandMs += handMs
      if (elapsedMs < 1000 && count < intervals.length) return null

      const sorted = intervals.slice(0, count).sort()
      const result = {
        fps: Math.round(count * 1000 / elapsedMs),
        p95Ms: sorted[Math.ceil(count * 0.95) - 1],
        handMs: totalHandMs / count,
      }
      count = elapsedMs = totalHandMs = 0
      return result
    },
    reset() {
      count = elapsedMs = totalHandMs = 0
      lastTime = null
    },
  }
}
