import {
  DynamicDrawUsage, Float32BufferAttribute, InstancedBufferAttribute, InstancedBufferGeometry,
  Mesh, ShaderMaterial,
} from 'three'

export function createParticleCloud(count: number, halfSizeMeters: number) {
  const centers = new Float32Array(count * 3)
  const colors = new Float32Array(centers.length)
  const centerAttribute = new InstancedBufferAttribute(centers, 3).setUsage(DynamicDrawUsage)
  const colorAttribute = new InstancedBufferAttribute(colors, 3).setUsage(DynamicDrawUsage)
  const geometry = new InstancedBufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3))
  geometry.setIndex([0, 1, 2, 0, 2, 3])
  geometry.setAttribute('center', centerAttribute)
  geometry.setAttribute('particleColor', colorAttribute)
  geometry.instanceCount = count
  const material = new ShaderMaterial({
    depthTest: true,
    depthWrite: true,
    uniforms: { animated: { value: false }, halfSizeMeters: { value: halfSizeMeters } },
    vertexShader: `
      attribute vec3 center;
      attribute vec3 particleColor;
      uniform bool animated;
      uniform float halfSizeMeters;
      varying vec2 corner;
      varying vec3 tint;
      void main() {
        corner = position.xy;
        tint = animated ? particleColor : vec3(1.0);
        vec4 eye = modelViewMatrix * vec4(center, 1.0);
        eye.xy += position.xy * halfSizeMeters;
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
  return {
    centers, colors, object,
    upload(animated: boolean) {
      material.uniforms.animated.value = animated
      centerAttribute.needsUpdate = true
      if (animated) colorAttribute.needsUpdate = true
    },
    dispose() {
      object.removeFromParent()
      geometry.dispose()
      material.dispose()
    },
  }
}
