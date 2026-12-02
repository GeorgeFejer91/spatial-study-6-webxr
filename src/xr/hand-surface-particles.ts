import {
  DynamicDrawUsage, Float32BufferAttribute, InstancedBufferAttribute, InstancedBufferGeometry,
  Mesh, ShaderMaterial, Vector3, type Object3D, type SkinnedMesh,
} from 'three'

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
  const centers = new Float32Array(COUNT * 3)
  const centerAttribute = new InstancedBufferAttribute(centers, 3).setUsage(DynamicDrawUsage)
  const colors = new Float32Array(centers.length)
  const colorAttribute = new InstancedBufferAttribute(colors, 3).setUsage(DynamicDrawUsage)
  const geometry = new InstancedBufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3))
  geometry.setIndex([0, 1, 2, 0, 2, 3])
  geometry.setAttribute('center', centerAttribute)
  geometry.setAttribute('particleColor', colorAttribute)
  geometry.instanceCount = COUNT
  const material = new ShaderMaterial({
    depthTest: true,
    depthWrite: true,
    uniforms: { animated: { value: false } },
    vertexShader: `
      attribute vec3 center;
      attribute vec3 particleColor;
      uniform bool animated;
      varying vec2 corner;
      varying vec3 tint;
      void main() {
        corner = position.xy;
        tint = animated ? particleColor : vec3(1.0);
        vec4 eye = modelViewMatrix * vec4(center, 1.0);
        eye.xy += position.xy * 0.0015;
        gl_Position = projectionMatrix * eye;
      }
    `,
    fragmentShader: `
      varying vec2 corner;
      varying vec3 tint;
      void main() {
        if (dot(corner, corner) > 1.0) discard;
        gl_FragColor = vec4(tint, 1.0);
      }
    `,
  })
  const object = new Mesh(geometry, material)
  object.visible = false
  object.frustumCulled = false
  const point = new Vector3()
  const tangent = new Vector3()
  const bitangent = new Vector3()
  const normal = new Vector3()

  return {
    object,
    update(visible: boolean, driver?: Float32Array) {
      object.visible = visible
      if (!visible) return
      if (driver && driver.length !== centers.length) throw new Error('Invalid hand particle driver dimensions.')
      material.uniforms.animated.value = driver !== undefined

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
            .addScaledVector(tangent, driver[i] * DIAGNOSTIC_DISPLACEMENT_M)
            .addScaledVector(bitangent, driver[i + 1] * DIAGNOSTIC_DISPLACEMENT_M)
            .addScaledVector(normal, driver[i + 2] * DIAGNOSTIC_DISPLACEMENT_M).toArray(centers, i)
          for (let axis = 0; axis < 3; axis++) colors[i + axis] = 0.5 + 0.5 * driver[i + axis]
        }
      }
      centerAttribute.needsUpdate = true
      if (driver) colorAttribute.needsUpdate = true
    },
  }
}
