export const KURAMOTO_STEP_MS = 1000 / 120
const AXES = 3
const TAU = Math.PI * 2
const MAX_CONTINUOUS_GAP_MS = 50

interface FieldOptions {
  phases: ArrayLike<number>
  frequencyHz: ArrayLike<number>
  edges: number[][]
  coupling: number
}

export function createHandKuramotoField({ phases, frequencyHz, edges, coupling }: FieldOptions) {
  if (!phases.length || phases.length % AXES || frequencyHz.length !== phases.length) {
    throw new Error('Invalid oscillator dimensions.')
  }
  const count = phases.length / AXES
  const rows: number[][] = Array.from({ length: count }, () => [])
  for (const [a, b] of edges) {
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || a >= b || b >= count) {
      throw new Error('Invalid hand oscillator edge.')
    }
    rows[a].push(b * AXES)
    rows[b].push(a * AXES)
  }
  const offsets = new Uint32Array(count + 1)
  rows.forEach((row, i) => { offsets[i + 1] = offsets[i] + row.length })
  const adjacent = Uint32Array.from(rows.flat())
  const naturalRates = Float64Array.from(frequencyHz, (hz) => hz * TAU)
  const initial = Float64Array.from(phases)
  let current = initial.slice()
  let next = new Float64Array(current.length)
  const sin = new Float64Array(current.length)
  const cos = new Float64Array(current.length)
  const driver = new Float32Array(current.length)
  let lastTime: number | null = null
  let remainingMs = 0

  function writeDriver() {
    for (let i = 0; i < current.length; i += AXES) {
      const x = Math.sin(current[i]), y = Math.sin(current[i + 1]), z = Math.sin(current[i + 2])
      const scale = 1 / Math.sqrt(Math.max(1, x * x + y * y + z * z))
      driver[i] = x * scale
      driver[i + 1] = y * scale
      driver[i + 2] = z * scale
    }
  }

  function step() {
    for (let i = 0; i < current.length; i++) {
      sin[i] = Math.sin(current[i])
      cos[i] = Math.cos(current[i])
    }
    for (let particle = 0; particle < count; particle++) {
      const begin = offsets[particle], end = offsets[particle + 1]
      const gain = end > begin ? coupling / (end - begin) : 0
      for (let axis = 0; axis < AXES; axis++) {
        const i = particle * AXES + axis
        let pull = 0
        // sin(other - self), using cached sine and cosine for each oscillator.
        for (let edge = begin; edge < end; edge++) {
          const other = adjacent[edge] + axis
          pull += sin[other] * cos[i] - cos[other] * sin[i]
        }
        const phase = current[i] + (naturalRates[i] + gain * pull) * (KURAMOTO_STEP_MS / 1000)
        next[i] = phase - TAU * Math.floor(phase / TAU)
      }
    }
    const previous = current
    current = next
    next = previous
  }

  writeDriver()
  return {
    driver,
    advance(timeMs: number | null) {
      const previousTime = lastTime
      lastTime = timeMs !== null && Number.isFinite(timeMs) ? timeMs : null
      if (previousTime === null || lastTime === null || lastTime < previousTime ||
        lastTime - previousTime > MAX_CONTINUOUS_GAP_MS) {
        remainingMs = 0
        return
      }
      remainingMs += lastTime - previousTime
      const steps = Math.floor((remainingMs + 1e-8) / KURAMOTO_STEP_MS)
      if (steps === 0) return
      remainingMs = Math.max(0, remainingMs - steps * KURAMOTO_STEP_MS)
      for (let i = 0; i < steps; i++) step()
      writeDriver()
    },
    reset() {
      current.set(initial)
      lastTime = null
      remainingMs = 0
      writeDriver()
    },
  }
}

export interface DiagnosticKuramotoTuning {
  frequencyMinHz: number
  frequencySpanHz: number
  coupling: number
}

export function createDiagnosticKuramotoField(
  count: number, edges: number[][], seed: number,
  tuning: DiagnosticKuramotoTuning = { frequencyMinHz: 0.55, frequencySpanHz: 0.29, coupling: 4.2 },
) {
  let state = seed
  const randomUnit = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const phases = Float64Array.from({ length: count * AXES }, () => randomUnit() * TAU)
  const frequencyHz = Float64Array.from({ length: phases.length }, () => tuning.frequencyMinHz + tuning.frequencySpanHz * randomUnit())
  return createHandKuramotoField({ phases, frequencyHz, edges, coupling: tuning.coupling })
}
