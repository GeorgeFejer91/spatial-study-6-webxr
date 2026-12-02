import type { ConditionId, VariantId } from '../study/types.ts'
import type { StimulusStartReceipt } from './stimulus-provider.ts'

export const LIVE_DIAGNOSTIC_PROVIDER_ID = 'live-particles-diagnostic.v1' as const

export interface LiveStimulusAttempt {
  attemptId: string
  blockOrder: number
  variantId: VariantId
  conditionId: ConditionId
}

export interface LiveStimulusRoles {
  hands: 'dynamic' | 'static'
  icosphere: 'dynamic' | 'static'
}

export interface LiveStimulusFrameReceipt extends LiveStimulusAttempt {
  providerId: typeof LIVE_DIAGNOSTIC_PROVIDER_ID
  effect: 'live_first_frame'
  barrierId: string
  profileId: string
  roles: LiveStimulusRoles
  scheduledAudioStartAtPerformanceMs: number
  xrFrameTimeMs: number
  observedAtPerformanceMs: number
  evidenceScope: 'webxr-renderer-draw-callback'
}

export interface StudyLiveStimulus {
  prepare(attempt: LiveStimulusAttempt): Promise<void>
  start(audio: StimulusStartReceipt): void
  pause(): void
  dispose(): void
}
