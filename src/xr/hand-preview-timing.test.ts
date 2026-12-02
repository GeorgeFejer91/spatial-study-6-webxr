import { expect, test } from 'vitest'
import { createHandPreviewTiming } from './hand-preview-timing.ts'

test('reports callback rate and hand CPU work, then starts fresh for the next session', () => {
  const timing = createHandPreviewTiming()
  for (let frame = 0; frame < 60; frame++) expect(timing.record(frame * 1000 / 60, 2)).toBeNull()
  const result = timing.record(1000, 2)
  expect(result).toEqual({ fps: 60, p95Ms: expect.closeTo(1000 / 60, 5), handMs: 2 })
  timing.reset()
  expect(timing.record(30_000, 1)).toBeNull()
})
