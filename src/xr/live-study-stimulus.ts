import { Group, Vector3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import {
  LIVE_DIAGNOSTIC_PROVIDER_ID,
  type LiveStimulusAttempt, type LiveStimulusFrameReceipt, type LiveStimulusRoles,
} from '../media/live-stimulus-contract.ts'
import type { StimulusStartReceipt } from '../media/stimulus-provider.ts'
import type { ConditionId, VariantId } from '../study/types.ts'
import { createDiagnosticKuramotoField } from './hand-kuramoto.ts'
import { createHandSurfaceParticles } from './hand-surface-particles.ts'
import { bindLiveHandMesh } from './live-hand-mesh.ts'
import { createStudyIcosphereParticles } from './study-icosphere.ts'

export { createStudyIcosphere } from './study-icosphere.ts'

const READY_MAX_AGE_MS = 250
const FIRST_FRAME_DEADLINE_MS = 1000
const TRACKING_LOSS_GRACE_MS = 1000
const RECENTER_DISTANCE_SQUARED = 0.3 ** 2

export function resolveLiveStimulusPlan(variant: VariantId, condition: ConditionId) {
  const highCoherence = condition === 'HC_HE' || condition === 'HC_LE'
  const highEnergy = condition === 'HC_HE' || condition === 'LC_HE'
  const roles: LiveStimulusRoles = variant === 'DHS'
    ? { hands: 'dynamic', icosphere: 'static' } : { hands: 'static', icosphere: 'dynamic' }
  return {
    roles,
    profile: {
      id: `diagnostic.${condition.toLowerCase()}.v1`,
      coupling: highCoherence ? 7.5 : 1.4,
      frequencyMinHz: highEnergy ? 1.15 : 0.53,
      frequencySpanHz: highCoherence ? 0.12 : 0.4,
      displacementMeters: highEnergy ? 0.0065 : 0.0028,
    },
  }
}

async function loadHands() {
  const loader = new GLTFLoader()
  const sources = [
    [import('./hand-preview-assets/left.glb?url'), import('./hand-preview-assets/left-anchors.json'), import('./hand-preview-assets/left-neighbors.json')],
    [import('./hand-preview-assets/right.glb?url'), import('./hand-preview-assets/right-anchors.json'), import('./hand-preview-assets/right-neighbors.json')],
  ] as const
  return Promise.all(sources.map(async ([asset, bindings, graph]) => {
    const [url, anchors, neighbors] = await Promise.all([asset, bindings, graph])
    const { scene: model } = await loader.loadAsync(url.default)
    const tracking = bindLiveHandMesh(model)
    const particles = createHandSurfaceParticles(model, tracking.mesh, anchors.default)
    return { tracking, particles, edges: neighbors.default.edges, count: anchors.default.anchors.length }
  }))
}

type LoadedHand = Awaited<ReturnType<typeof loadHands>>[number]

interface LiveStimulusOptions {
  onFirstFrame: (receipt: LiveStimulusFrameReceipt) => void
  onFault: (attemptId: string, reason: string) => void
}

export function createLiveStudyStimulus({ onFirstFrame, onFault }: LiveStimulusOptions) {
  const root = new Group()
  root.name = 'study6-live-particle-stimulus'
  root.visible = false
  const sphere = createStudyIcosphereParticles()
  root.add(sphere.object)
  const viewerPosition = new Vector3()
  let hands: LoadedHand[] = []
  let trackedAt = -Infinity
  let loadError: unknown
  let disposed = false
  let spherePlaced = false
  let preparation: (LiveStimulusAttempt & ReturnType<typeof resolveLiveStimulusPlan>) | null = null
  let handMotion: ReturnType<typeof createDiagnosticKuramotoField>[] = []
  let sphereMotion: ReturnType<typeof createDiagnosticKuramotoField> | null = null
  let active: StimulusStartReceipt | null = null
  let firstFrameDrawn = false
  let missingSince: number | null = null
  let currentFrame: number | null = null
  let drawn = 0

  function observeDraw(mask: number) {
    if (!active?.barrierId || !preparation || firstFrameDrawn || currentFrame === null) return
    drawn |= mask
    if (drawn !== 7) return
    firstFrameDrawn = true
    const { roles, profile, ...attempt } = preparation
    onFirstFrame({
      ...attempt, roles, profileId: profile.id, providerId: LIVE_DIAGNOSTIC_PROVIDER_ID,
      effect: 'live_first_frame', barrierId: active.barrierId,
      scheduledAudioStartAtPerformanceMs: active.scheduledStartAtPerformanceMs,
      observedAtPerformanceMs: performance.now(), xrFrameTimeMs: currentFrame,
      evidenceScope: 'webxr-renderer-draw-callback',
    })
  }

  sphere.object.onAfterRender = () => observeDraw(4)
  const loaded = loadHands().then((models) => {
    if (disposed) { models.forEach(({ particles }) => particles.dispose()); return }
    hands = models
    hands.forEach(({ particles }, i) => {
      particles.object.onAfterRender = () => observeDraw(1 << i)
      root.add(particles.object)
    })
  }).catch((error: unknown) => { loadError = error })

  function pause() {
    active = null
    currentFrame = null
    root.visible = false
    handMotion.forEach((field) => field.advance(null))
    sphereMotion?.advance(null)
  }

  function fail(reason: string) {
    const attemptId = preparation?.attemptId
    pause()
    if (attemptId) onFault(attemptId, reason)
  }

  return {
    root,
    async prepare(attempt: LiveStimulusAttempt) {
      await loaded
      if (loadError) throw new Error('The live hand assets could not be loaded.', { cause: loadError })
      if (disposed || performance.now() - trackedAt > READY_MAX_AGE_MS) {
        throw new Error('Enter VR and hold both tracked hands in view before starting live particles.')
      }
      pause()
      const { roles, profile } = resolveLiveStimulusPlan(attempt.variantId, attempt.conditionId)
      preparation = { ...attempt, roles, profile }
      handMotion = roles.hands === 'dynamic' ? hands.map(({ count, edges }, i) =>
        createDiagnosticKuramotoField(count, edges, i + 1, profile)) : []
      sphereMotion = roles.icosphere === 'dynamic'
        ? createDiagnosticKuramotoField(sphere.count, sphere.edges, 3, profile) : null
      spherePlaced = false
    },
    start(audio: StimulusStartReceipt) {
      if (!preparation || !audio.barrierId) throw new Error('The live stimulus is missing its block or audio schedule.')
      active = audio
      firstFrameDrawn = false
      missingSince = null
    },
    pause,
    frame(time: number, frame: XRFrame | null, space: XRReferenceSpace | null) {
      currentFrame = null
      root.visible = false
      let left: XRHand | undefined
      let right: XRHand | undefined
      if (frame && space) {
        for (const source of frame.session.inputSources) {
          if (source.handedness === 'left') left = source.hand
          if (source.handedness === 'right') right = source.hand
        }
      }
      const now = performance.now()
      const leftTracked = hands[0]?.tracking.update(frame, left, space) === 'tracked'
      const rightTracked = hands[1]?.tracking.update(frame, right, space) === 'tracked'
      trackedAt = leftTracked && rightTracked ? now : -Infinity
      if (!active || !preparation || now < active.scheduledStartAtPerformanceMs) return
      if (!firstFrameDrawn && now - active.scheduledStartAtPerformanceMs > FIRST_FRAME_DEADLINE_MS) {
        fail('live_stimulus_first_frame_missing')
        return
      }
      const viewer = frame && space ? frame.getViewerPose(space) : null
      if (!leftTracked || !rightTracked || !viewer) {
        handMotion.forEach((field) => field.advance(null))
        sphereMotion?.advance(null)
        missingSince ??= now
        if (now - missingSince >= TRACKING_LOSS_GRACE_MS) fail('live_stimulus_tracking_lost')
        return
      }
      missingSince = null

      const { position, orientation } = viewer.transform
      viewerPosition.set(position.x, position.y, position.z)
      if (!spherePlaced) {
        sphere.object.quaternion.set(orientation.x, orientation.y, orientation.z, orientation.w)
      }
      if (!spherePlaced || sphere.object.position.distanceToSquared(viewerPosition) > RECENTER_DISTANCE_SQUARED) {
        sphere.object.position.copy(viewerPosition)
        spherePlaced = true
      }
      const { displacementMeters } = preparation.profile
      hands.forEach(({ particles }, i) => {
        const motion = handMotion[i]
        motion?.advance(time)
        particles.update(true, motion?.driver, displacementMeters)
      })
      sphereMotion?.advance(time)
      sphere.update(sphereMotion?.driver, displacementMeters)
      sphere.object.visible = true
      drawn = 0
      currentFrame = time
      root.visible = true
    },
    dispose() {
      disposed = true
      pause()
      hands.forEach(({ particles }) => particles.dispose())
      sphere.dispose()
      root.removeFromParent()
    },
  }
}
