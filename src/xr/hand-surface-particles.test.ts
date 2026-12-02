// @vitest-environment node
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test } from 'vitest'
import { Vector3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { bindLiveHandMesh } from './live-hand-mesh.ts'
import { createHandSurfaceParticles, type HandAnchorSet } from './hand-surface-particles.ts'

test.each(['left', 'right'] as const)('places 1,024 anchors on the %s skin and follows a joint move', async (side) => {
  const assetUrl = new URL(`./hand-preview-assets/${side}.glb`, import.meta.url)
  const bytes = await readFile(assetUrl)
  const anchors: HandAnchorSet = JSON.parse(await readFile(
    new URL(`./hand-preview-assets/${side}-anchors.json`, import.meta.url), 'utf8',
  ))
  expect(anchors.meshSha256).toBe(createHash('sha256').update(bytes).digest('hex'))
  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, '')
  const { mesh } = bindLiveHandMesh(scene)
  const particles = createHandSurfaceParticles(scene, mesh, anchors)
  expect(particles.object.geometry.instanceCount).toBe(1024)
  expect(particles.object.visible).toBe(false)
  const centers = particles.object.geometry.getAttribute('center')
  const findAnchor = (i: number) => new Vector3().fromBufferAttribute(centers, i)

  particles.update(true)
  expect(particles.object.visible).toBe(true)
  const before = findAnchor(0)
  expect(before.toArray().every(Number.isFinite)).toBe(true)

  const wrist = mesh.skeleton.getBoneByName('wrist')!.getWorldPosition(new Vector3())
  const middleKnuckle = mesh.skeleton.getBoneByName('middle-finger-phalanx-proximal')!
    .getWorldPosition(new Vector3())
  const towardFingers = middleKnuckle.sub(wrist).normalize()
  const anchorsOnWristSide = Array.from({ length: centers.count }, (_, i) => findAnchor(i))
    .filter((point) => point.sub(wrist).dot(towardFingers) < -0.000001)
  expect(anchorsOnWristSide).toHaveLength(0)

  const moved = new Vector3(0.125, -0.25, 0.5)
  mesh.skeleton.bones.forEach((bone) => bone.position.add(moved))
  particles.update(true)
  expect(findAnchor(0).distanceTo(before.clone().add(moved))).toBeLessThan(0.00001)

  const [offset, u, v] = anchors.anchors[0]
  const [a, b, c] = [0, 1, 2].map((i) => mesh.getVertexPosition(
    mesh.geometry.index?.getX(offset + i) ?? offset + i, new Vector3(),
  ).applyMatrix4(mesh.matrixWorld))
  const expected = a.multiplyScalar(1 - u - v).addScaledVector(b, u).addScaledVector(c, v)
  expect(findAnchor(0).distanceTo(expected)).toBeLessThan(0.00001)

  const driver = new Float32Array(1024 * 3)
  driver[0] = 1
  const tangent = b.clone().sub(mesh.getVertexPosition(
    mesh.geometry.index?.getX(offset) ?? offset, new Vector3(),
  ).applyMatrix4(mesh.matrixWorld)).normalize()
  particles.update(true, driver)
  const displacement = findAnchor(0).sub(expected)
  expect(displacement.length()).toBeCloseTo(0.0035, 6)
  expect(displacement.clone().normalize().dot(tangent)).toBeCloseTo(1, 6)
  expect(particles.object.geometry.getAttribute('particleColor').getX(0)).toBe(1)
  particles.update(true)
  expect(findAnchor(0).distanceTo(expected)).toBeLessThan(0.00001)

  particles.update(false)
  expect(particles.object.visible).toBe(false)
})
