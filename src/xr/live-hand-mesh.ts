import {
  Bone, BufferAttribute, BufferGeometry, LineBasicMaterial, LineSegments, Matrix4, SkinnedMesh,
  type Object3D,
} from 'three'

const JOINT_NAMES: readonly XRHandJoint[] = [
  'wrist',
  'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip',
  'index-finger-metacarpal', 'index-finger-phalanx-proximal', 'index-finger-phalanx-intermediate', 'index-finger-phalanx-distal', 'index-finger-tip',
  'middle-finger-metacarpal', 'middle-finger-phalanx-proximal', 'middle-finger-phalanx-intermediate', 'middle-finger-phalanx-distal', 'middle-finger-tip',
  'ring-finger-metacarpal', 'ring-finger-phalanx-proximal', 'ring-finger-phalanx-intermediate', 'ring-finger-phalanx-distal', 'ring-finger-tip',
  'pinky-finger-metacarpal', 'pinky-finger-phalanx-proximal', 'pinky-finger-phalanx-intermediate', 'pinky-finger-phalanx-distal', 'pinky-finger-tip',
]

export type LiveHandState = 'waiting' | 'tracked' | 'lost'

type HandPoseFrame = Pick<XRFrame, 'getJointPose'> & {
  fillPoses?(spaces: XRJointSpace[], baseSpace: XRSpace, matrices: Float32Array): boolean
}

export function bindLiveHandMesh(model: Object3D) {
  const meshes: SkinnedMesh[] = []
  model.traverse((object) => {
    if (object instanceof SkinnedMesh) meshes.push(object)
  })
  if (meshes.length !== 1) throw new Error('Expected one skinned mesh in the hand asset.')

  const mesh = meshes[0]
  const byName = new Map(mesh.skeleton.bones.map((bone) => [bone.name, bone]))
  const bones = JOINT_NAMES.map((name) => {
    const bone = byName.get(name)
    if (!(bone instanceof Bone)) throw new Error(`The hand asset is missing joint ${name}.`)
    return bone
  })
  const armature = bones[0].parent
  if (!armature || mesh.skeleton.bones.length !== JOINT_NAMES.length || bones.some((bone) => bone.parent !== armature)) {
    throw new Error('Expected the generic hand asset’s flat 25-joint skin.')
  }
  const boneParent = armature
  mesh.frustumCulled = false
  mesh.visible = false

  const matrices = new Float32Array(JOINT_NAMES.length * 16)
  const pose = new Matrix4()
  const sceneToArmature = new Matrix4()
  const axisVertices = new Float32Array(JOINT_NAMES.length * 18)
  const axisColors = new Float32Array(axisVertices.length)
  for (let i = 0; i < JOINT_NAMES.length; i++) {
    axisColors.set([
      1, 0.18, 0.15, 1, 0.18, 0.15,
      0.25, 1, 0.32, 0.25, 1, 0.32,
      0.33, 0.58, 1, 0.33, 0.58, 1,
    ], i * 18)
  }
  const geometry = new BufferGeometry()
  const positions = new BufferAttribute(axisVertices, 3)
  geometry.setAttribute('position', positions)
  geometry.setAttribute('color', new BufferAttribute(axisColors, 3))
  const markers = new LineSegments(geometry, new LineBasicMaterial({
    vertexColors: true, depthTest: false, depthWrite: false, toneMapped: false,
  }))
  markers.visible = false
  markers.frustumCulled = false
  markers.renderOrder = 1

  let observed = false
  let source: XRHand | undefined
  let spaces: XRJointSpace[] = []

  function update(frame: HandPoseFrame | null, hand: XRHand | undefined, referenceSpace: XRReferenceSpace | null): LiveHandState {
    if (source !== hand) {
      source = hand
      spaces = JOINT_NAMES.flatMap((name) => {
        const space = hand?.get(name)
        return space ? [space] : []
      })
    }

    let valid = Boolean(frame && referenceSpace && spaces.length === bones.length)
    if (valid && frame && referenceSpace) {
      if (typeof frame.fillPoses === 'function') {
        valid = frame.fillPoses(spaces, referenceSpace, matrices)
      } else {
        for (const [i, space] of spaces.entries()) {
          const jointPose = frame.getJointPose?.(space, referenceSpace)
          if (!jointPose) {
            valid = false
            break
          }
          matrices.set(jointPose.transform.matrix, i * 16)
        }
      }
    }
    if (!valid || !matrices.every(Number.isFinite)) {
      mesh.visible = false
      markers.visible = false
      return observed ? 'lost' : 'waiting'
    }

    // Both the markers and incoming poses use the scene's floor space.
    // Bones use the GLB armature space, even when the asset has a root transform.
    boneParent.updateWorldMatrix(true, false)
    sceneToArmature.copy(boneParent.matrixWorld).invert()
    for (let i = 0; i < bones.length; i++) {
      const bone = bones[i]
      const offset = i * 16
      pose.fromArray(matrices, offset).premultiply(sceneToArmature)
      pose.decompose(bone.position, bone.quaternion, bone.scale)
      const x = matrices[offset + 12], y = matrices[offset + 13], z = matrices[offset + 14]
      for (let axis = 0; axis < 3; axis++) {
        const column = offset + axis * 4
        const vertex = i * 18 + axis * 6
        axisVertices[vertex] = x
        axisVertices[vertex + 1] = y
        axisVertices[vertex + 2] = z
        axisVertices[vertex + 3] = x + 0.014 * matrices[column]
        axisVertices[vertex + 4] = y + 0.014 * matrices[column + 1]
        axisVertices[vertex + 5] = z + 0.014 * matrices[column + 2]
      }
    }
    positions.needsUpdate = true
    observed = true
    mesh.visible = true
    markers.visible = true
    return 'tracked'
  }

  return {
    mesh,
    markers,
    update,
    reset() {
      observed = false
      source = undefined
      spaces = []
      mesh.visible = false
      markers.visible = false
    },
  }
}
