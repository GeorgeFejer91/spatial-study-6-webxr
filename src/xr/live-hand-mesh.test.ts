// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { expect, test } from 'vitest'
import { Matrix4, Vector3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { bindLiveHandMesh } from './live-hand-mesh.ts'

async function loadHand(side: 'left' | 'right') {
  const file = await readFile(new URL(`./hand-preview-assets/${side}.glb`, import.meta.url))
  const data = Uint8Array.from(file).buffer
  const { scene } = await new GLTFLoader().parseAsync(data, '')
  return scene
}

const referenceSpace = {} as XRReferenceSpace
const trackedFrame = {
  getJointPose: undefined,
  fillPoses(spaces: XRJointSpace[], baseSpace: XRSpace, matrices: Float32Array) {
    if (baseSpace !== referenceSpace) throw new Error('Wrong tracking space')
    spaces.forEach(({ jointName }, i) => {
      const x = jointName === 'wrist' ? 0.125 : jointName === 'index-finger-tip' ? 0.25 : 0
      new Matrix4().makeTranslation(x, 1, -0.5).toArray(matrices, i * 16)
    })
    return true
  },
}

test.each(['left', 'right'] as const)('drives the %s GLB by joint name', async (side) => {
  const scene = await loadHand(side)
  const preview = bindLiveHandMesh(scene)
  const hand = new Map<string, XRJointSpace>()
  scene.traverse((node) => {
    if (node.type === 'Bone') hand.set(node.name, { jointName: node.name } as XRJointSpace)
  })

  expect(preview.update(trackedFrame, hand as unknown as XRHand, referenceSpace)).toBe('tracked')
  expect(preview.mesh.visible).toBe(true)
  expect(scene.getObjectByName('wrist')?.getWorldPosition(new Vector3()).toArray()).toEqual([0.125, 1, -0.5])
  expect(scene.getObjectByName('index-finger-tip')?.getWorldPosition(new Vector3()).toArray()).toEqual([0.25, 1, -0.5])
})

test('hides an invalid frame and shows the mesh again only on recovery', async () => {
  const scene = await loadHand('right')
  const preview = bindLiveHandMesh(scene)
  const hand = new Map<string, XRJointSpace>()
  scene.traverse((node) => {
    if (node.type === 'Bone') hand.set(node.name, { jointName: node.name } as XRJointSpace)
  })
  const source = hand as unknown as XRHand
  const invalidFrame = {
    getJointPose: undefined,
    fillPoses: (_spaces: XRJointSpace[], _base: XRSpace, matrices: Float32Array) => {
      matrices.fill(NaN)
      return true
    },
  }

  expect(preview.update(null, undefined, null)).toBe('waiting')
  expect(preview.mesh.visible).toBe(false)
  expect(preview.update(trackedFrame, source, referenceSpace)).toBe('tracked')
  expect(preview.update(invalidFrame, source, referenceSpace)).toBe('lost')
  expect(preview.mesh.visible).toBe(false)
  expect(preview.update(trackedFrame, source, referenceSpace)).toBe('tracked')
  expect(preview.mesh.visible).toBe(true)
  expect(preview.update(trackedFrame, undefined, referenceSpace)).toBe('lost')
  expect(preview.mesh.visible).toBe(false)
  preview.reset()
  expect(preview.update(null, undefined, null)).toBe('waiting')
})
