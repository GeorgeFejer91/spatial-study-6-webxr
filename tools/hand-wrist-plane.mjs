import { Plane, Vector3 } from 'three'

export function getHandWristPlane(mesh) {
  const wrist = mesh.skeleton.getBoneByName('wrist')
  const knuckle = mesh.skeleton.getBoneByName('middle-finger-phalanx-proximal')
  if (!wrist || !knuckle) throw new Error('Missing wrist or middle-finger joint.')
  const origin = mesh.worldToLocal(wrist.getWorldPosition(new Vector3()))
  const towardFingers = mesh.worldToLocal(knuckle.getWorldPosition(new Vector3())).sub(origin).normalize()
  return new Plane().setFromNormalAndCoplanarPoint(towardFingers, origin)
}
