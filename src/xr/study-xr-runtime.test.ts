import { MultiPointer, XROrigin } from '@iwsdk/xr-input'
import { BoxGeometry, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene, type WebXRManager } from 'three'
import { describe, expect, it, vi } from 'vitest'

import { createStudyXRSessionInit, updateStudyXRInput } from './study-xr-runtime.ts'

describe('Study XR session capabilities', () => {
  it('lets a 100 ms WebXR press activate a button through the installed XR pointer', () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect() {}, beginPath() {}, arc() {}, fill() {}, stroke() {},
    } as unknown as CanvasRenderingContext2D)
    const scene = new Scene()
    const origin = new XROrigin()
    const target = new Mesh(new BoxGeometry(0.5, 0.5, 0.05), new MeshBasicMaterial())
    const activate = vi.fn()
    target.addEventListener('click', activate)
    target.position.z = -1
    scene.add(origin, target)
    scene.updateMatrixWorld(true)
    const pointer = new MultiPointer('right', scene, new PerspectiveCamera(), origin)
    pointer.toggleSubPointer('touch', false)
    try {
      let buttonEdges = {}
      const input = { update: (_xr: WebXRManager, delta: number, time: number) =>
        pointer.update(true, delta, time, buttonEdges) }
      const xr = {} as WebXRManager
      updateStudyXRInput(input, xr, 0, 1000)
      buttonEdges = { selectStart: true }
      updateStudyXRInput(input, xr, 16, 1016)
      buttonEdges = { selectEnd: true }
      updateStudyXRInput(input, xr, 16, 1116)
      expect(activate).toHaveBeenCalledOnce()
    } finally {
      pointer.dispose()
      target.geometry.dispose()
      target.material.dispose()
      canvas.mockRestore()
    }
  })

  it('keeps hand tracking enabled for production sessions by default', () => {
    expect(createStudyXRSessionInit()).toEqual({
      requiredFeatures: ['local-floor'],
      optionalFeatures: ['hand-tracking', 'bounded-floor'],
    })
  })

  it('allows the no-data questionnaire preview to omit hand tracking', () => {
    expect(createStudyXRSessionInit(false)).toEqual({
      requiredFeatures: ['local-floor'],
      optionalFeatures: ['bounded-floor'],
    })
  })
})
