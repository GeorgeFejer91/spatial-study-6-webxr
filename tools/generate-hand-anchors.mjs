import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { Plane, SkinnedMesh, Triangle, Vector3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

const particleCount = 1024
const candidateCount = 8192
const check = process.argv[2] === '--check'
const assetDirectory = new URL('../src/xr/hand-preview-assets/', import.meta.url)

function halton(index, base) {
  let value = 0
  for (let scale = 1 / base; index > 0; scale /= base) {
    value += (index % base) * scale
    index = Math.floor(index / base)
  }
  return value
}

function sampleSurface(geometry, wristPlane) {
  const positions = geometry.getAttribute('position')
  const index = geometry.index
  const vertexAt = (offset, out) => out.fromBufferAttribute(positions, index?.getX(offset) ?? offset)
  const faces = []
  const triangle = new Triangle()
  let totalArea = 0
  const count = index?.count ?? positions.count
  if (count % 3 !== 0) throw new Error('Expected complete triangles in the hand GLB.')
  for (let offset = 0; offset < count; offset += 3) {
    vertexAt(offset, triangle.a)
    vertexAt(offset + 1, triangle.b)
    vertexAt(offset + 2, triangle.c)
    const area = triangle.getArea()
    if (area > 0) {
      totalArea += area
      faces.push({ offset, throughArea: totalArea })
    }
  }
  if (!(totalArea > 0) || !Number.isFinite(totalArea)) throw new Error('Invalid hand surface area.')

  const position = new Vector3()
  const candidates = []
  for (let sample = 1; candidates.length < candidateCount && sample <= candidateCount * 4; sample++) {
    const area = halton(sample, 2) * totalArea
    let low = 0, high = faces.length - 1
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (faces[middle].throughArea < area) low = middle + 1
      else high = middle
    }
    const { offset } = faces[low]
    // The square root gives uniform area density within each triangle.
    const radius = Math.sqrt(halton(sample, 3))
    const fraction = halton(sample, 5)
    const u = Math.floor(radius * (1 - fraction) * 1e8) / 1e8
    const v = Math.floor(radius * fraction * 1e8) / 1e8
    vertexAt(offset, triangle.a)
    vertexAt(offset + 1, triangle.b)
    vertexAt(offset + 2, triangle.c)
    position.copy(triangle.a).multiplyScalar(1 - u - v)
      .addScaledVector(triangle.b, u).addScaledVector(triangle.c, v)
    // Test the sampled point so triangles crossing the plane retain their hand side.
    if (wristPlane.distanceToPoint(position) >= 0) {
      candidates.push({ center: position.clone(), row: [offset, u, v] })
    }
  }
  if (candidates.length !== candidateCount) throw new Error('Not enough surface candidates above the wrist.')

  // Select the farthest unused candidate from the current set on the bind
  // surface. This reduces clumps and deterministically preserves anchor order.
  const nearest = new Float64Array(candidateCount).fill(Infinity)
  let next = 0
  return Array.from({ length: particleCount }, () => {
    const selected = candidates[next]
    let farthestDistance = -1
    for (let i = 0; i < candidates.length; i++) {
      nearest[i] = Math.min(nearest[i], selected.center.distanceToSquared(candidates[i].center))
      if (nearest[i] > farthestDistance) {
        farthestDistance = nearest[i]
        next = i
      }
    }
    if (!(farthestDistance > 0)) throw new Error('Not enough distinct hand surface candidates.')
    return selected.row
  })
}

for (const side of ['left', 'right']) {
  const bytes = await readFile(new URL(`${side}.glb`, assetDirectory))
  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, '')
  const meshes = []
  scene.traverse((object) => { if (object instanceof SkinnedMesh) meshes.push(object) })
  if (meshes.length !== 1) throw new Error(`Expected one ${side} skin.`)
  const [mesh] = meshes
  const wrist = mesh.skeleton.getBoneByName('wrist')
  const middleKnuckle = mesh.skeleton.getBoneByName('middle-finger-phalanx-proximal')
  if (!wrist || !middleKnuckle) throw new Error(`Missing ${side} wrist or middle-finger joint.`)
  const wristPosition = mesh.worldToLocal(wrist.getWorldPosition(new Vector3()))
  const knucklePosition = mesh.worldToLocal(middleKnuckle.getWorldPosition(new Vector3()))
  const towardFingers = knucklePosition.sub(wristPosition).normalize()
  const wristPlane = new Plane().setFromNormalAndCoplanarPoint(towardFingers, wristPosition)
  const anchors = sampleSurface(mesh.geometry, wristPlane)
  const meshSha256 = createHash('sha256').update(bytes).digest('hex')
  const output = '{\n  "meshSha256": "' + meshSha256 + '",\n  "anchors": [\n' +
    anchors.map((row) => '    ' + JSON.stringify(row)).join(',\n') + '\n  ]\n}\n'
  const path = new URL(`${side}-anchors.json`, assetDirectory)
  if (check) {
    if ((await readFile(path, 'utf8')).replaceAll('\r\n', '\n') !== output) {
      throw new Error(`${side} anchors differ from the deterministic generator.`)
    }
  } else {
    await writeFile(path, output)
  }
  console.log(`${side}: ${anchors.length} anchors for ${meshSha256}`)
}
