import './hand-preview.css'
import {
  CanvasTexture, Color, DirectionalLight, HemisphereLight, PerspectiveCamera, Quaternion,
  Scene, Sprite, SpriteMaterial, SRGBColorSpace, Vector3, WebGLRenderer,
} from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { fitPanelButtons } from './companion/panel-text.ts'
import { bindLiveHandMesh, type LiveHandState } from './xr/live-hand-mesh.ts'
import { createHandSurfaceParticles } from './xr/hand-surface-particles.ts'
import { createHandNeighborOverlay } from './xr/hand-surface-neighbors.ts'
import { createDiagnosticKuramotoField } from './xr/hand-kuramoto.ts'
import { createHandPreviewTiming } from './xr/hand-preview-timing.ts'
import leftAsset from './xr/hand-preview-assets/left.glb?url'
import rightAsset from './xr/hand-preview-assets/right.glb?url'
import assetLicense from './xr/hand-preview-assets/LICENSE.md?url&no-inline'
import leftAnchors from './xr/hand-preview-assets/left-anchors.json'
import rightAnchors from './xr/hand-preview-assets/right-anchors.json'
import leftNeighbors from './xr/hand-preview-assets/left-neighbors.json'
import rightNeighbors from './xr/hand-preview-assets/right-neighbors.json'

const canvas = document.querySelector<HTMLCanvasElement>('#preview-canvas')!
const enter = document.querySelector<HTMLButtonElement>('#enter-vr')!
const mode = document.querySelector<HTMLSelectElement>('#view-mode')!
const status = document.querySelector<HTMLElement>('#preview-status')!
const tracking = document.querySelector<HTMLElement>('#tracking-status')!
document.querySelector<HTMLAnchorElement>('#model-license')!.href = assetLicense

const sides = ['left', 'right'] as const
const stateLabels: Record<LiveHandState, string> = {
  waiting: 'waiting', tracked: 'tracked (25/25)', lost: 'tracking lost',
}

async function setup() {
  const stopTextFit = fitPanelButtons(document.querySelector('main')!)
  const renderer = new WebGLRenderer({ canvas, antialias: true })
  renderer.xr.enabled = true
  renderer.xr.setReferenceSpaceType('local-floor')
  const scene = new Scene()
  scene.background = new Color('#0c1118')
  const camera = new PerspectiveCamera(55, 1, 0.02, 12)
  scene.add(new HemisphereLight(0xffffff, 0x7d8ca5, 2.2))
  const light = new DirectionalLight(0xffffff, 1.6)
  light.position.set(-1, 2, 1)
  scene.add(light)

  const loader = new GLTFLoader()
  const [left, right] = await Promise.all([
    { url: leftAsset, anchors: leftAnchors, neighbors: leftNeighbors },
    { url: rightAsset, anchors: rightAnchors, neighbors: rightNeighbors },
  ].map(async ({ url, anchors, neighbors }, i) => {
    const { scene: model } = await loader.loadAsync(url)
    const hand = bindLiveHandMesh(model)
    const particles = createHandSurfaceParticles(model, hand.mesh, anchors)
    const graph = createHandNeighborOverlay(model, hand.mesh, neighbors)
    const motion = createDiagnosticKuramotoField(anchors.anchors.length, neighbors.edges, i + 1)
    scene.add(model, hand.markers, particles.object, graph.lines, graph.markers)
    return { ...hand, particles, graph, motion }
  }))
  const hands = { left, right }

  const display = document.createElement('canvas')
  display.width = 512
  display.height = 160
  const displayContext = display.getContext('2d')
  if (!displayContext) throw new Error('Could not initialize the tracking display.')
  const context = displayContext
  const texture = new CanvasTexture(display)
  texture.colorSpace = SRGBColorSpace
  const hud = new Sprite(new SpriteMaterial({ map: texture, depthTest: false, depthWrite: false, toneMapped: false }))
  hud.scale.set(0.46, 0.144, 1)
  hud.renderOrder = 2
  hud.visible = false
  scene.add(hud)
  const headRotation = new Quaternion()
  const hudOffset = new Vector3()
  const states: Record<(typeof sides)[number], LiveHandState> = { left: 'waiting', right: 'waiting' }
  const timing = createHandPreviewTiming()
  let frameRateText = ''
  let handTimeText = ''
  let lastTrackingText = ''
  function showTracking() {
    const leftText = `Left: ${stateLabels[states.left]}`
    const rightText = `Right: ${stateLabels[states.right]}`
    const trackingText = [leftText, rightText, frameRateText, handTimeText].filter(Boolean).join(' · ')
    if (trackingText === lastTrackingText) return
    lastTrackingText = trackingText
    tracking.textContent = trackingText
    context.fillStyle = '#141d27'
    context.fillRect(0, 0, display.width, display.height)
    context.font = '600 30px system-ui, sans-serif'
    context.fillStyle = '#f2f5f8'
    context.fillText(leftText, 18, 34)
    context.fillText(rightText, 18, 68)
    context.font = '26px system-ui, sans-serif'
    context.fillText(frameRateText, 18, 108)
    context.fillText(handTimeText, 18, 140)
    texture.needsUpdate = true
  }
  showTracking()

  const resize = () => {
    if (renderer.xr.isPresenting) return
    const width = Math.max(1, canvas.clientWidth)
    const height = Math.max(1, canvas.clientHeight)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setSize(width, height, false)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    renderer.render(scene, camera)
  }
  const observer = new ResizeObserver(resize)
  observer.observe(canvas)
  resize()

  renderer.setAnimationLoop((time, frame) => {
    const space = renderer.xr.getReferenceSpace()
    if (!frame || !space) return
    const handStartedAt = performance.now()
    let leftSource: XRHand | undefined
    let rightSource: XRHand | undefined
    for (const source of frame.session.inputSources) {
      if (!source.hand) continue
      if (source.handedness === 'left') leftSource = source.hand
      if (source.handedness === 'right') rightSource = source.hand
    }

    states.left = hands.left.update(frame, leftSource, space)
    states.right = hands.right.update(frame, rightSource, space)
    const previewMode = mode.value
    const showNeighbors = previewMode === 'surface-neighbors'
    const showMotion = previewMode === 'kuramoto-motion'
    const showParticles = showMotion || showNeighbors || previewMode === 'particles' || previewMode === 'particles-joints'
    for (const side of sides) {
      const { mesh, markers, particles, graph, motion } = hands[side]
      const tracked = states[side] === 'tracked'
      mesh.visible &&= previewMode === 'mesh' || previewMode === 'both'
      markers.visible &&= previewMode === 'joints' || previewMode === 'both' || previewMode === 'particles-joints'
      motion.advance(showMotion && tracked ? time : null)
      particles.update(showParticles && tracked, showMotion ? motion.driver : undefined)
      graph.update(showNeighbors && tracked)
    }
    const sample = timing.record(time, performance.now() - handStartedAt)
    if (sample) {
      frameRateText = `${sample.fps} XR fps · p95 ${sample.p95Ms.toFixed(1)} ms`
      handTimeText = `Hand update ${sample.handMs.toFixed(1)} ms`
    }
    showTracking()

    const viewer = frame.getViewerPose(space)
    hud.visible = viewer !== null
    if (viewer) {
      const { position, orientation } = viewer.transform
      headRotation.set(orientation.x, orientation.y, orientation.z, orientation.w)
      hudOffset.set(0, 0.24, -0.85).applyQuaternion(headRotation)
      hud.position.set(position.x, position.y, position.z).add(hudOffset)
    }
    renderer.render(scene, camera)
  })

  renderer.xr.addEventListener('sessionend', () => {
    for (const side of sides) {
      hands[side].reset()
      hands[side].particles.update(false)
      hands[side].graph.update(false)
      hands[side].motion.reset()
      states[side] = 'waiting'
    }
    timing.reset()
    frameRateText = handTimeText = ''
    hud.visible = false
    showTracking()
    status.textContent = 'Session ended. Select Enter VR to try again.'
    enter.textContent = 'Enter VR'
    enter.disabled = false
    mode.disabled = false
    resize()
  })

  const xr = window.isSecureContext ? navigator.xr : undefined
  if (!xr) {
    status.textContent = window.isSecureContext
      ? 'Both models loaded. Open this page in Quest Browser to start an immersive session.'
      : 'Both models loaded. Serve this page over HTTPS to enter VR.'
  } else if (await xr.isSessionSupported('immersive-vr').catch(() => false)) {
    status.textContent = 'Both models loaded. Ready to enter VR.'
    enter.disabled = false
    enter.addEventListener('click', async () => {
      const active = renderer.xr.getSession()
      if (active) {
        await active.end().catch(() => { status.textContent = 'Use the Quest system menu to exit VR.' })
        return
      }

      enter.disabled = true
      let session: XRSession | undefined
      try {
        session = await xr.requestSession('immersive-vr', { requiredFeatures: ['local-floor', 'hand-tracking'] })
        await renderer.xr.setSession(session)
        if (renderer.xr.getSession() !== session || !renderer.xr.isPresenting) return
        mode.disabled = true
        enter.textContent = 'Exit VR'
        status.textContent = 'Immersive session active. Hold both hands in view.'
      } catch {
        await session?.end().catch(() => undefined)
        status.textContent = 'Could not start hand tracking. Enable hands on Quest and try again.'
      } finally {
        enter.disabled = false
      }
    })
  } else {
    status.textContent = 'Both models loaded. Immersive VR is unavailable in this browser.'
  }

  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return
    observer.disconnect()
    stopTextFit()
    renderer.setAnimationLoop(null)
    void renderer.xr.getSession()?.end().catch(() => undefined)
    renderer.dispose()
  })
}

void setup().catch((error: unknown) => {
  status.textContent = error instanceof Error ? `Preview unavailable. ${error.message}` : 'Preview unavailable.'
})
