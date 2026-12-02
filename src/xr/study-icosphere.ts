import { IcosahedronGeometry, Vector3 } from 'three'
import { createParticleCloud } from './particle-cloud.ts'

export function createStudyIcosphere() {
  // Four levels equal sixteen subdivisions per edge in Three's detail argument.
  const geometry = new IcosahedronGeometry(1, 15)
  const vertices = geometry.getAttribute('position')
  const points: Vector3[] = []
  const ids = new Map<string, number>()
  const byCorner = []
  for (let i = 0; i < vertices.count; i++) {
    const vertex = new Vector3().fromBufferAttribute(vertices, i)
    const key = vertex.toArray().map((component) => Math.round(component * 1e6)).join(',')
    if (!ids.has(key)) {
      ids.set(key, points.length)
      points.push(vertex.normalize())
    }
    byCorner.push(ids.get(key)!)
  }
  geometry.dispose()

  const edges = new Map<number, number[]>()
  for (let offset = 0; offset < byCorner.length; offset += 3) {
    for (let i = 0; i < 3; i++) {
      const a = byCorner[offset + i], b = byCorner[offset + (i + 1) % 3]
      const low = Math.min(a, b), high = Math.max(a, b)
      const key = low * points.length + high
      if (!edges.has(key)) edges.set(key, [low, high, points[low].distanceTo(points[high])])
    }
  }
  return { points, edges: [...edges.values()] }
}

export function createStudyIcosphereParticles() {
  const { points, edges } = createStudyIcosphere()
  const cloud = createParticleCloud(points.length, 0.0035)
  const yAxis = new Vector3(0, 1, 0)
  const xAxis = new Vector3(1, 0, 0)
  const tangent = points.map((point) => new Vector3()
    .crossVectors(Math.abs(point.y) < 0.95 ? yAxis : xAxis, point).normalize())
  const bitangent = points.map((normal, i) => new Vector3().crossVectors(normal, tangent[i]))
  const scratch = new Vector3()
  let wasAnimated = true
  return {
    object: cloud.object,
    count: points.length,
    edges,
    update(driver?: Float32Array, displacementMeters = 0) {
      if (!driver && !wasAnimated) return
      for (let i = 0; i < points.length; i++) {
        const offset = i * 3
        scratch.copy(points[i])
        if (driver) {
          scratch.addScaledVector(tangent[i], driver[offset] * displacementMeters)
            .addScaledVector(bitangent[i], driver[offset + 1] * displacementMeters)
            .addScaledVector(points[i], driver[offset + 2] * displacementMeters)
          for (let axis = 0; axis < 3; axis++) cloud.colors[offset + axis] = 0.5 + 0.5 * driver[offset + axis]
        }
        scratch.toArray(cloud.centers, offset)
      }
      cloud.upload(Boolean(driver))
      wasAnimated = Boolean(driver)
    },
    dispose: cloud.dispose,
  }
}
