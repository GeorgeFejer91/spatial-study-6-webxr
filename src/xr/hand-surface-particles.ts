import { Vector3, type Object3D, type SkinnedMesh } from 'three'
import { createParticleCloud } from './particle-cloud.ts'

export interface HandAnchorSet {
  meshSha256: string
  // Triangle index-buffer offset and the weights for its second and third vertices.
  anchors: number[][]
}

const COUNT = 1024
const DIAGNOSTIC_DISPLACEMENT_M = 0.0035

export function createHandSurfaceParticles(model: Object3D, skin: SkinnedMesh, anchorSet: HandAnchorSet) {
  if (anchorSet.anchors.length !== COUNT) throw new Error(`Expected ${COUNT} hand anchors.`)
  const index = skin.geometry.index
  const vertexCount = skin.geometry.getAttribute('position').count
  const offsets = index?.count ?? vertexCount
  const slots = new Map<number, number>()
  const usedVertices: number[] = []
  const corners = new Uint32Array(COUNT * 3)
  const weights = new Float32Array(COUNT * 3)
  anchorSet.anchors.forEach(([offset, u, v], i) => {
    if (!Number.isInteger(offset) || offset < 0 || offset % 3 !== 0 || offset + 2 >= offsets ||
      !Number.isFinite(u) || !Number.isFinite(v) || u < 0 || v < 0 || u + v > 1) {
      throw new Error(`Invalid triangle or weights for anchor ${i}.`)
    }
    weights.set([1 - u - v, u, v], i * 3)
    for (let j = 0; j < 3; j++) {
      const vertex = index?.getX(offset + j) ?? offset + j
      let slot = slots.get(vertex)
      if (slot === undefined) {
        slot = usedVertices.length
        slots.set(vertex, slot)
        usedVertices.push(vertex)
      }
      corners[i * 3 + j] = slot * 3
    }
  })

  const surface = new Float32Array(usedVertices.length * 3)
  const cloud = createParticleCloud(COUNT, 0.0015)
  const { centers, colors, object } = cloud
  const point = new Vector3()
  const tangent = new Vector3()
  const bitangent = new Vector3()
  const normal = new Vector3()

  return {
    object,
    dispose: cloud.dispose,
    update(visible: boolean, driver?: Float32Array, displacementMeters = DIAGNOSTIC_DISPLACEMENT_M) {
      object.visible = visible
      if (!visible) return
      if (driver && driver.length !== centers.length) throw new Error('Invalid hand particle driver dimensions.')

      // Refresh the bone transforms before reading the current frame's skin.
      // Keep centers in the same scene space as the joint marker geometry.
      model.updateMatrixWorld(true)
      for (let i = 0; i < usedVertices.length; i++) {
        skin.getVertexPosition(usedVertices[i], point).applyMatrix4(skin.matrixWorld)
        point.toArray(surface, i * 3)
      }
      for (let i = 0; i < centers.length; i += 3) {
        const a = corners[i], b = corners[i + 1], c = corners[i + 2]
        for (let axis = 0; axis < 3; axis++) {
          centers[i + axis] = surface[a + axis] * weights[i] +
            surface[b + axis] * weights[i + 1] + surface[c + axis] * weights[i + 2]
        }
        if (driver) {
          // Triangle axes are reconstructed from the current skinned positions.
          point.fromArray(surface, a)
          tangent.fromArray(surface, b).sub(point).normalize()
          bitangent.fromArray(surface, c).sub(point)
          normal.crossVectors(tangent, bitangent).normalize()
          bitangent.crossVectors(normal, tangent)
          point.fromArray(centers, i)
            .addScaledVector(tangent, driver[i] * displacementMeters)
            .addScaledVector(bitangent, driver[i + 1] * displacementMeters)
            .addScaledVector(normal, driver[i + 2] * displacementMeters).toArray(centers, i)
          for (let axis = 0; axis < 3; axis++) colors[i + axis] = 0.5 + 0.5 * driver[i + axis]
        }
      }
      cloud.upload(driver !== undefined)
    },
  }
}
