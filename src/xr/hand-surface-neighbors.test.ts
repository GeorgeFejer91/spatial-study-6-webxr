// @vitest-environment node
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Vector3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { expect, test } from 'vitest'
import { bindLiveHandMesh } from './live-hand-mesh.ts'
import { createHandNeighborOverlay, type HandNeighborGraph } from './hand-surface-neighbors.ts'

test.each(['left', 'right'])('keeps %s hand neighbors on the approved surface during skin motion', async (side) => {
  const asset = (extension: string) => new URL(`./hand-preview-assets/${side}${extension}`, import.meta.url)
  const [meshBytes, anchorBytes, graphBytes] = await Promise.all([
    readFile(asset('.glb')), readFile(asset('-anchors.json')), readFile(asset('-neighbors.json')),
  ])
  const graph: HandNeighborGraph = JSON.parse(graphBytes.toString('utf8'))
  const { anchors } = JSON.parse(anchorBytes.toString('utf8'))
  expect(graph.anchorSha256).toBe(createHash('sha256').update(anchorBytes.toString('utf8').replaceAll('\r\n', '\n')).digest('hex'))

  const neighbors = Array.from({ length: anchors.length }, () => new Set<number>())
  for (const [a, b, distance] of graph.edges) {
    expect(a).toBeGreaterThanOrEqual(0)
    expect(b).toBeLessThan(anchors.length)
    expect(a).toBeLessThan(b)
    expect(distance).toBeGreaterThan(0)
    expect(distance).toBeLessThan(0.03)
    expect(neighbors[a].has(b)).toBe(false)
    neighbors[a].add(b)
    neighbors[b].add(a)
  }
  expect(neighbors.every((row) => row.size >= 6)).toBe(true)
  const reached = new Set([0])
  for (const id of reached) neighbors[id].forEach((neighbor) => reached.add(neighbor))
  expect(reached.size).toBe(1024)
  const [thumbProbe, indexProbe] = graph.probePoints.map((point) => anchors.findIndex((anchor: number[]) =>
    point.every((value, i) => value === anchor[i]),
  ))
  expect(thumbProbe).toBeGreaterThanOrEqual(0)
  expect(indexProbe).toBeGreaterThanOrEqual(0)
  expect(neighbors[thumbProbe].has(indexProbe)).toBe(false)

  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(meshBytes).buffer, '')
  const { mesh } = bindLiveHandMesh(scene)
  const overlay = createHandNeighborOverlay(scene, mesh, graph)
  overlay.update(true)
  const positions = overlay.lines.geometry.getAttribute('position')
  expect(positions.count).toBeGreaterThan(0)
  const wrist = mesh.skeleton.getBoneByName('wrist')!.getWorldPosition(new Vector3())
  const axis = mesh.skeleton.getBoneByName('middle-finger-phalanx-proximal')!
    .getWorldPosition(new Vector3()).sub(wrist).normalize()
  const before = Array.from({ length: positions.count }, (_, i) => new Vector3().fromBufferAttribute(positions, i))
  expect(before.every((point) => point.clone().sub(wrist).dot(axis) >= -0.000002)).toBe(true)

  // Move the entire skin without changing the bind-pose graph or its segment count.
  const shift = new Vector3(0.125, -0.25, 0.5)
  mesh.skeleton.bones.forEach((bone) => bone.position.add(shift))
  overlay.update(true)
  const point = new Vector3()
  expect(before.every((previous, i) => point.fromBufferAttribute(positions, i).sub(shift).distanceTo(previous) < 0.00001)).toBe(true)
  overlay.update(false)
  expect(overlay.lines.visible).toBe(false)
  expect(overlay.markers.visible).toBe(false)
})
