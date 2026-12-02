// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { SkinnedMesh, type Mesh, type ShaderMaterial } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { expect, test, vi } from 'vitest'
import { createLiveStudyStimulus, createStudyIcosphere, resolveLiveStimulusPlan } from './live-study-stimulus.ts'
import type { StimulusStartReceipt } from '../media/stimulus-provider.ts'
import { CONDITION_IDS } from '../study/types.ts'

test('resolves all four frozen conditions independently of the DHS and SHD role swap', () => {
  const plans = CONDITION_IDS.map((conditionId) => [
    resolveLiveStimulusPlan('DHS', conditionId), resolveLiveStimulusPlan('SHD', conditionId),
  ])
  for (const [hands, sphere] of plans) {
    expect(hands.roles).toEqual({ hands: 'dynamic', icosphere: 'static' })
    expect(sphere.roles).toEqual({ hands: 'static', icosphere: 'dynamic' })
    expect(hands.profile).toEqual(sphere.profile)
  }
  expect(new Set(plans.map(([plan]) => JSON.stringify(plan.profile))).size).toBe(4)
})

test('places one particle at each unique vertex of the level-four icosphere', () => {
  const { points, edges } = createStudyIcosphere()
  expect(points).toHaveLength(2562)
  expect(edges).toHaveLength(7680)
  expect(points.every((point) => Math.abs(point.length() - 1) < 0.000001)).toBe(true)
})

test('emits a receipt after drawing all three assigned carriers and stops on sustained hand loss', async () => {
  const handMaps = new Map<string, Map<string, number[]>>()
  const load = vi.spyOn(GLTFLoader.prototype, 'loadAsync').mockImplementation(async function (url) {
    const side = url.includes('left.glb') ? 'left' : 'right'
    const bytes = await readFile(new URL(`./hand-preview-assets/${side}.glb`, import.meta.url))
    const model = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, '')
    model.scene.updateMatrixWorld(true)
    model.scene.traverse((node) => {
      if (node instanceof SkinnedMesh) handMaps.set(side, new Map(node.skeleton.bones.map((bone) => [
        bone.name, bone.matrixWorld.toArray(),
      ])))
    })
    return model
  })
  let now = 100
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  const onFirstFrame = vi.fn()
  const onFault = vi.fn()
  const stimulus = createLiveStudyStimulus({ onFirstFrame, onFault })
  try {
    await vi.waitFor(() => expect(stimulus.root.children).toHaveLength(3))
    const [sphere, left, right] = stimulus.root.children as Mesh<never, ShaderMaterial>[]
    const allSources = ['left', 'right'].map((side) => ({ handedness: side, hand: handMaps.get(side) }))
    const context = (inputSources = allSources) => ({
      session: { inputSources },
      fillPoses: (spaces: number[][], _reference: unknown, target: Float32Array) => {
        spaces.forEach((matrix, i) => target.set(matrix, i * 16))
        return true
      },
      getViewerPose: () => ({ transform: { position: { x: 0, y: 1.6, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } } }),
    }) as unknown as XRFrame
    const space = {} as XRReferenceSpace
    const audio = { barrierId: 'attempt-a:start', scheduledStartAtPerformanceMs: 200 } as StimulusStartReceipt
    await expect(stimulus.prepare({ attemptId: 'attempt-a', blockOrder: 1, variantId: 'DHS', conditionId: 'HC_HE' })).rejects.toThrow('both tracked hands')
    stimulus.frame(now, context(), space)
    await stimulus.prepare({ attemptId: 'attempt-a', blockOrder: 1, variantId: 'DHS', conditionId: 'HC_HE' })
    stimulus.start(audio)
    stimulus.frame(now, context(), space)
    expect(stimulus.root.visible).toBe(false)
    now = 201
    stimulus.frame(now, context(), space)
    expect(stimulus.root.visible).toBe(true)
    expect([sphere, left, right].map((mesh) => mesh.material.uniforms.animated.value)).toEqual([false, true, true])
    for (const mesh of [left, sphere]) Reflect.apply(mesh.onAfterRender, mesh, [])
    expect(onFirstFrame).not.toHaveBeenCalled()
    Reflect.apply(right.onAfterRender, right, [])
    expect(onFirstFrame).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      attemptId: 'attempt-a', barrierId: 'attempt-a:start', roles: { hands: 'dynamic', icosphere: 'static' },
    }))

    stimulus.pause()
    expect(stimulus.root.visible).toBe(false)
    await stimulus.prepare({ attemptId: 'attempt-b', blockOrder: 2, variantId: 'SHD', conditionId: 'LC_LE' })
    stimulus.start({ ...audio, barrierId: 'attempt-b:start' })
    stimulus.frame(now, context(), space)
    expect([sphere, left, right].map((mesh) => mesh.material.uniforms.animated.value)).toEqual([true, false, false])
    for (const mesh of [left, sphere, right]) Reflect.apply(mesh.onAfterRender, mesh, [])
    now = 300
    stimulus.frame(now, context([allSources[0]]), space)
    expect(stimulus.root.visible).toBe(false)
    expect(onFault).not.toHaveBeenCalled()
    now = 1_301
    stimulus.frame(now, context([allSources[0]]), space)
    expect(onFault).toHaveBeenCalledExactlyOnceWith('attempt-b', 'live_stimulus_tracking_lost')
  } finally {
    stimulus.dispose()
    clock.mockRestore()
    load.mockRestore()
  }
})
