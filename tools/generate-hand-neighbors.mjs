import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { SkinnedMesh, Vector3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { getHandWristPlane } from './hand-wrist-plane.mjs'

const assets = new URL('../src/xr/hand-preview-assets/', import.meta.url)
const neighborCount = 6
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

function buildSurfaceNetwork(mesh, anchors) {
  const index = mesh.geometry.index
  if (!index || index.count % 3 !== 0) throw new Error('Expected indexed hand triangles.')
  const positions = mesh.geometry.getAttribute('position')
  const wrist = getHandWristPlane(mesh)
  const vertices = Array.from({ length: positions.count }, (_, i) => new Vector3().fromBufferAttribute(positions, i))
  const distances = vertices.map((vertex) => wrist.distanceToPoint(vertex))
  // UV and normal seams split some GLB vertices. Join only coincident positions.
  const keys = vertices.map((vertex) => vertex.toArray().map((m) => Math.round(m * 1e6)).join(','))
  const points = []
  const links = []
  const byTriangle = new Map()
  const triangle = (offset) => [index.getX(offset), index.getX(offset + 1), index.getX(offset + 2)]
  const position = ([a, b, c], u, v) => vertices[a].clone().multiplyScalar(1 - u - v)
    .addScaledVector(vertices[b], u).addScaledVector(vertices[c], v)
  for (const [offset, u, v] of anchors) {
    const point = position(triangle(offset), u, v)
    if (wrist.distanceToPoint(point) < -1e-8) throw new Error('Anchor on the excluded wrist.')
    const refs = byTriangle.get(offset) ?? []
    refs.push([points.length, u, v])
    byTriangle.set(offset, refs)
    points.push(point)
    links.push([])
  }

  const nodeIds = new Map()
  function surfaceNode(key, value) {
    if (!nodeIds.has(key)) {
      nodeIds.set(key, points.length)
      points.push(value)
      links.push([])
    }
    return nodeIds.get(key)
  }

  const corners = [[0, 0], [1, 0], [0, 1]]
  for (let offset = 0; offset < index.count; offset += 3) {
    const indices = triangle(offset)
    const face = [...(byTriangle.get(offset) ?? [])]
    for (let i = 0; i < 3; i++) {
      const next = (i + 1) % 3
      const a = indices[i], b = indices[next]
      const [u, v] = corners[i]
      const da = distances[a], db = distances[b]
      if (da >= 0) face.push([surfaceNode(keys[a], vertices[a]), u, v])
      if (da * db < 0) {
        const [nextU, nextV] = corners[next]
        const t = da / (da - db)
        const key = [keys[a], keys[b]].sort().join('|')
        face.push([surfaceNode(key, vertices[a].clone().lerp(vertices[b], t)),
          u + (nextU - u) * t, v + (nextV - v) * t])
      }
    }
    // Both endpoints are inside the same clipped triangle. The whole segment is on the eligible surface.
    for (let i = 0; i < face.length; i++) {
      const [a, u, v] = face[i]
      for (let j = i + 1; j < face.length; j++) {
        const [b, s, t] = face[j]
        if (a === b) continue
        const distance = points[a].distanceTo(points[b])
        links[a].push({ to: b, distance, segment: [offset, u, v, s, t] })
        links[b].push({ to: a, distance, segment: [offset, s, t, u, v] })
      }
    }
  }
  return { points, links, wrist }
}

function buildNeighborGraph(mesh, anchors) {
  const { points, links, wrist } = buildSurfaceNetwork(mesh, anchors)
  // Thumb, index and middle tips, followed by the hand side of the wrist line.
  const targets = ['thumb-tip', 'index-finger-tip', 'middle-finger-tip'].map((name) => {
    const bone = mesh.skeleton.getBoneByName(name)
    if (!bone) throw new Error(`Missing hand joint ${name}.`)
    return mesh.worldToLocal(bone.getWorldPosition(new Vector3()))
  })
  targets.push(wrist.coplanarPoint(new Vector3()).addScaledVector(wrist.normal, 0.006))
  const probeIds = targets.map((target) => {
    let best = 0
    for (let i = 1; i < anchors.length; i++) {
      if (points[i].distanceToSquared(target) < points[best].distanceToSquared(target)) best = i
    }
    return best
  })
  if (new Set(probeIds).size !== targets.length) throw new Error('Expected distinct diagnostic anchors.')
  const closePairs = new Map()
  const probeSegments = []
  const distances = new Float64Array(points.length)
  const previous = new Int32Array(points.length)
  const arrivedBy = new Array(points.length)

  for (let source = 0; source < anchors.length; source++) {
    distances.fill(Infinity)
    distances[source] = 0
    const frontier = [[source, 0]]
    let found = 0
    while (frontier.length && found < neighborCount) {
      // These short searches keep a small frontier and end at the sixth particle.
      let first = 0
      for (let i = 1; i < frontier.length; i++) {
        if (frontier[i][1] < frontier[first][1]) first = i
      }
      const [node, distance] = frontier[first]
      frontier[first] = frontier[frontier.length - 1]
      frontier.pop()
      if (distance !== distances[node]) continue
      if (node !== source && node < anchors.length) {
        found++
        const a = Math.min(source, node), b = Math.max(source, node)
        const key = a * anchors.length + b
        if (!closePairs.has(key)) {
          closePairs.set(key, [a, b, Number(distance.toFixed(8))])
          for (const endpoint of [a, b]) {
            const probe = probeIds.indexOf(endpoint)
            if (probe === -1) continue
            for (let step = node; step !== source; step = previous[step]) {
              const [offset, ...weights] = arrivedBy[step].segment
              probeSegments.push([probe, offset, ...weights.map((weight) => Number(weight.toFixed(10)))])
            }
          }
        }
      }
      for (const link of links[node]) {
        const cost = distance + link.distance
        if (cost >= distances[link.to]) continue
        distances[link.to] = cost
        previous[link.to] = node
        arrivedBy[link.to] = link
        frontier.push([link.to, cost])
      }
    }
    if (found !== neighborCount) throw new Error(`Anchor ${source} lacks surface neighbors.`)
  }

  const edges = [...closePairs].sort(([a], [b]) => a - b).map(([, edge]) => edge)
  return { edges, probePoints: probeIds.map((id) => anchors[id]), probeSegments }
}

for (const side of ['left', 'right']) {
  const bytes = await readFile(new URL(`${side}.glb`, assets))
  const anchorText = (await readFile(new URL(`${side}-anchors.json`, assets), 'utf8')).replaceAll('\r\n', '\n')
  const { meshSha256, anchors } = JSON.parse(anchorText)
  if (meshSha256 !== sha256(bytes)) throw new Error(`${side} anchors use a different mesh.`)
  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, '')
  const meshes = []
  scene.traverse((object) => { if (object instanceof SkinnedMesh) meshes.push(object) })
  if (meshes.length !== 1) throw new Error(`Expected one ${side} skin.`)
  const graph = buildNeighborGraph(meshes[0], anchors)
  const rows = Object.entries(graph).map(([field, entries]) => `  "${field}": [\n` +
    entries.map((entry) => `    ${JSON.stringify(entry)}`).join(',\n') + '\n  ]')
  const output = `{\n  "anchorSha256": "${sha256(anchorText)}",\n${rows.join(',\n')}\n}\n`
  const path = new URL(`${side}-neighbors.json`, assets)
  if (process.argv[2] === '--check') {
    if ((await readFile(path, 'utf8')).replaceAll('\r\n', '\n') !== output) {
      throw new Error(`${side} neighbors differ from the deterministic generator.`)
    }
  } else {
    await writeFile(path, output)
  }
  console.log(`${side}: ${graph.edges.length} unique links across ${anchors.length} anchors`)
}
