import { expect, test } from 'vitest'
import { createHandKuramotoField, KURAMOTO_STEP_MS } from './hand-kuramoto.ts'

const phases = [0, 0, 0, Math.PI / 2, 0, 0, Math.PI / 2, 0, 0]
const frequencyHz = phases.map(() => 0)
const coupling = 3

test('advances coupled neighbors simultaneously and leaves unlinked particles independent', () => {
  const field = createHandKuramotoField({ phases, frequencyHz, edges: [[0, 1, 0.01]], coupling })
  field.advance(0)
  field.advance(KURAMOTO_STEP_MS)
  const pull = coupling * KURAMOTO_STEP_MS / 1000
  expect([...field.driver]).toEqual([
    expect.closeTo(Math.sin(pull), 6), 0, 0, expect.closeTo(Math.cos(pull), 6), 0, 0, 1, 0, 0,
  ])
})

test('runs the same fixed steps at different XR callback rates and resumes without catch-up', () => {
  const setup = { phases, frequencyHz, edges: [[0, 1, 0.01]], coupling }
  const faster = createHandKuramotoField(setup)
  const slower = createHandKuramotoField(setup)
  for (let i = 0; i <= 12; i++) faster.advance(i * KURAMOTO_STEP_MS)
  for (let i = 0; i <= 6; i++) slower.advance(i * 2 * KURAMOTO_STEP_MS)
  expect([...faster.driver]).toEqual([...slower.driver])
  const before = [...slower.driver]
  slower.advance(null)
  slower.advance(10_000)
  slower.advance(12_000)
  expect([...slower.driver]).toEqual(before)
  slower.advance(12_000 + KURAMOTO_STEP_MS)
  expect([...slower.driver]).not.toEqual(before)
  slower.reset()
  expect([...slower.driver]).toEqual([0, 0, 0, 1, 0, 0, 1, 0, 0])
})
