import {
  BufferGeometry, Color, DynamicDrawUsage, Float32BufferAttribute, LineBasicMaterial,
  LineSegments, Points, PointsMaterial, Vector3, type Object3D, type SkinnedMesh,
} from 'three'

export interface HandNeighborGraph {
  anchorSha256: string
  // Undirected anchor pairs and their bind-pose surface path lengths in metres.
  edges: number[][]
  probePoints: number[][]
  // Probe index, triangle index-buffer offset, and barycentric u,v at each end.
  probeSegments: number[][]
}

const probeColors = ['#ffc66d', '#79dedc', '#f093d1', '#a8dd8b'].map((value) => new Color(value))

export function createHandNeighborOverlay(
  model: Object3D, skin: SkinnedMesh, graph: Pick<HandNeighborGraph, 'probePoints' | 'probeSegments'>,
) {
  const index = skin.geometry.index
  if (!index || graph.probePoints.length !== probeColors.length) throw new Error('Invalid hand neighbor probes.')
  const usedVertices: number[] = []
  const slots = new Map<number, number>()
  const bindGeometry = (samples: number[][]) => {
    const weights = new Float32Array(samples.length * 3)
    const corners = new Uint32Array(weights.length)
    const colors = new Float32Array(weights.length)
    samples.forEach(([probe, offset, u, v], i) => {
      if (!probeColors[probe] || !Number.isInteger(offset) || offset < 0 || offset % 3 !== 0 ||
        offset + 2 >= index.count || !Number.isFinite(u) || !Number.isFinite(v) ||
        u < 0 || v < 0 || u + v > 1.000000001) throw new Error('Invalid neighbor segment binding.')
      const start = i * 3
      weights.set([1 - u - v, u, v], start)
      probeColors[probe].toArray(colors, start)
      for (let j = 0; j < 3; j++) {
        const vertex = index.getX(offset + j)
        let slot = slots.get(vertex)
        if (slot === undefined) {
          slot = usedVertices.length * 3
          slots.set(vertex, slot)
          usedVertices.push(vertex)
        }
        corners[start + j] = slot
      }
    })
    const positions = new Float32BufferAttribute(new Float32Array(weights.length), 3).setUsage(DynamicDrawUsage)
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', positions)
    geometry.setAttribute('color', new Float32BufferAttribute(colors, 3))
    return { geometry, positions, weights, corners }
  }

  const lineBindings = bindGeometry(graph.probeSegments.flatMap(([probe, offset, u, v, s, t]) => [
    [probe, offset, u, v], [probe, offset, s, t],
  ]))
  const markerBindings = bindGeometry(graph.probePoints.map((point, probe) => [probe, ...point]))
  const bindings = [lineBindings, markerBindings]
  const lines = new LineSegments(lineBindings.geometry, new LineBasicMaterial({
    vertexColors: true, depthWrite: false, toneMapped: false,
  }))
  const markers = new Points(markerBindings.geometry, new PointsMaterial({
    vertexColors: true, depthWrite: false, size: 0.006, toneMapped: false,
  }))
  lines.visible = markers.visible = false
  lines.frustumCulled = markers.frustumCulled = false
  lines.renderOrder = 1
  markers.renderOrder = 1
  const surface = new Float32Array(usedVertices.length * 3)
  const point = new Vector3()

  return {
    lines,
    markers,
    update(visible: boolean) {
      lines.visible = markers.visible = visible
      if (!visible) return
      model.updateMatrixWorld(true)
      for (let i = 0; i < usedVertices.length; i++) {
        skin.getVertexPosition(usedVertices[i], point).applyMatrix4(skin.matrixWorld).toArray(surface, i * 3)
      }
      for (const { positions, weights, corners } of bindings) {
        for (let i = 0; i < weights.length; i += 3) {
          const a = corners[i], b = corners[i + 1], c = corners[i + 2]
          for (let axis = 0; axis < 3; axis++) {
            positions.array[i + axis] = surface[a + axis] * weights[i] +
              surface[b + axis] * weights[i + 1] + surface[c + axis] * weights[i + 2]
          }
        }
        positions.needsUpdate = true
      }
    },
  }
}
