import type { CommandDecision } from '../companion/host.ts'
import type {
  CompanionStatus,
  RemoteMutationCommandRequest,
} from '../companion/protocol.ts'
import {
  disconnectedPolarStatus,
  polarProjectionIsReady,
  type BridgeExperimentMarker,
  type BridgeNoArgumentSensorAction,
  type BridgeRecordingJobPlan,
  type BridgeReceiptStage,
  type ExperimentMarkerEventType,
  type PolarStatusProjection,
  type StudyBridgeClient,
  type StudyBridgeProjection,
} from '../bridge/index.ts'
import { StudyMediaPlayer, type StudyMediaSnapshot } from '../media/player.ts'
import type { LiveStimulusFrameReceipt, StudyLiveStimulus } from '../media/live-stimulus-contract.ts'
import type { StimulusEffectReceipt } from '../media/stimulus-provider.ts'
import {
  downloadBlob,
  exportJsonBlob,
  exportResponsesCsv,
  StudyDatabase,
  STUDY_DATABASE_NAME,
  type ExportRevision,
  type ParticipantProgress,
} from '../persistence/database.ts'
import {
  canAdvanceAssessment,
  canGoBackAssessment,
  createInitialExperimentState,
  guardRemoteCommand,
  normalizeParticipantId,
  permutationNumber,
  reduceStudy,
  remoteStatus,
  validateExperimentState,
  variantSpec,
  REMOTE_COMMAND_PROTOCOL,
  TIMING_DURATION_MS,
  type Demographics,
  type ExperimentState,
  type LanguageCode,
  type RemoteCommand,
  type StudyAction,
  type StudyConfiguration,
} from '../study/index.ts'
import type { BrowserStudyShell } from '../ui/browser-shell.ts'
import type { StudyXRRuntime } from '../xr/study-xr-runtime.ts'
import { CompanionControls } from './companion-controls.ts'
import { StudyPanelRenderer } from './panel-renderer.ts'

export interface StudyControllerOptions {
  shell: BrowserStudyShell
  runtime: StudyXRRuntime
  media: StudyMediaPlayer
  panelRenderer: StudyPanelRenderer
  bridge?: StudyBridgeClient
  liveStimulus?: StudyLiveStimulus
}

function safeFilenameToken(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 64)
}

interface ConditionRecordingPlan extends BridgeRecordingJobPlan {
  durationMs: number
}

function conditionRecordingPlan(state: ExperimentState): ConditionRecordingPlan | null {
  const block = state.blocks[state.currentBlockIndex]
  if (!state.sessionId || !state.configuration || !block || !state.participantId) return null
  const participant = safeFilenameToken(state.participantId).slice(0, 24)
  const attempt = safeFilenameToken(block.attemptId).slice(-40)
  return {
    sessionId: state.sessionId,
    webxrRevision: state.revision,
    jobId: `ecg-${block.attemptId}`,
    artifactStem: `ecg_${participant}_${block.conditionId}_b${block.blockOrder}_${attempt}`.slice(
      0,
      96,
    ),
    durationMs: TIMING_DURATION_MS[state.configuration.timingMode],
  }
}

type SensorMarkerMetadataSnapshot = Pick<
  BridgeExperimentMarker,
  'sessionId' | 'blockOrder' | 'conditionId' | 'mediaId'
>

const SENSOR_OBSERVATION_MARKERS = new Set<ExperimentMarkerEventType>([
  'block_start_intent',
  'media_started',
  'media_paused',
  'media_resumed',
  'media_ended',
  'technical_hold',
])

function snapshotSensorMarkerMetadata(state: ExperimentState): SensorMarkerMetadataSnapshot {
  const block = state.blocks[state.currentBlockIndex]
  return {
    ...(state.sessionId ? { sessionId: state.sessionId } : {}),
    ...(block
      ? {
          blockOrder: block.blockOrder,
          conditionId: block.conditionId,
          mediaId: block.mediaId,
        }
      : {}),
  }
}

export class StudyController {
  private readonly shell: BrowserStudyShell
  private readonly runtime: StudyXRRuntime
  private readonly media: StudyMediaPlayer
  private readonly panelRenderer: StudyPanelRenderer
  private readonly bridge: StudyBridgeClient | null
  private readonly liveStimulus?: StudyLiveStimulus
  private liveBarrierId: string | null = null
  private liveFrameReceipt: Promise<boolean> | null = null
  private liveFailureAttemptId: string | null = null
  private database: StudyDatabase | null = null
  private state: ExperimentState
  private durableRevision = -1
  private participantProgress: ParticipantProgress[] = []
  private storageHealthy = true
  private recoveryBlocked = false
  private sessionFinalized = false
  private localMessage = ''
  private sensorMessage = ''
  private operation: Promise<unknown> = Promise.resolve()
  private remoteOperation: Promise<unknown> = Promise.resolve()
  private lastMediaRevisionPosition = 0
  private controlEnabled = false
  private companionControls: CompanionControls | null = null
  private xrPresenting = false
  private xrTransitionError = ''
  private blockStartInFlight = false
  private polar: PolarStatusProjection = disconnectedPolarStatus()
  private bridgeProjection: StudyBridgeProjection | null = null
  private unsubscribeBridge: (() => void) | null = null
  private recordingBeginSessionId: string | null = null
  private recordingBeginOperation: Promise<boolean> | null = null
  private recordingRequestSessionId: string | null = null
  private recordingRequestWebXrRevision: number | null = null

  constructor(options: StudyControllerOptions) {
    this.shell = options.shell
    this.runtime = options.runtime
    this.media = options.media
    this.panelRenderer = options.panelRenderer
    this.bridge = options.bridge ?? null
    this.liveStimulus = options.liveStimulus
    this.state = createInitialExperimentState(this.liveStimulus ? 'live-diagnostic' : 'placeholder-video')
  }

  async initialize(): Promise<void> {
    this.panelRenderer.resetTransientState()
    if (this.bridge) {
      this.unsubscribeBridge = this.bridge.subscribe((projection) => {
        this.applyBridgeProjection(projection)
      })
      try {
        await this.bridge.connect()
      } catch (error) {
        this.sensorMessage = error instanceof Error ? error.message : String(error)
      }
    }
    try {
      this.database = await StudyDatabase.open(this.liveStimulus ? `${STUDY_DATABASE_NAME}-live-diagnostic` : undefined)
      this.participantProgress = await this.database.listParticipantProgress()
      const recovered = await this.database.recoverActiveSession()
      if (recovered) {
        const candidate = recovered.revision.state as unknown as ExperimentState
        let errors: string[]
        try {
          errors = validateExperimentState(candidate)
          if (candidate.sessionId !== recovered.header.sessionId) {
            errors.push('recovery_session_owner_mismatch')
          }
          if (candidate.participantId !== recovered.header.participantId) {
            errors.push('recovery_participant_owner_mismatch')
          }
        } catch {
          errors = ['state_shape_invalid']
        }
        if (errors.length > 0) {
          this.storageHealthy = false
          this.recoveryBlocked = true
          this.localMessage = `Recovery stopped: ${errors.join(', ')}.`
        } else {
          this.state = candidate
          this.durableRevision = recovered.header.latestRevision
          this.recoveryBlocked = false
          this.sessionFinalized = false
          this.localMessage = 'Recovered the unfinished local session.'
          if (this.state.page === 'complete' || this.state.page === 'aborted') {
            await this.database.finalizeSession(
              this.state.sessionId!,
              this.state.page === 'complete' ? 'complete' : 'abandoned',
            )
            this.sessionFinalized = true
          } else if (this.incompleteBlockMustRepeat(this.state)) {
            const blockOrder = this.state.blocks[this.state.currentBlockIndex]?.blockOrder
            const restarted = await this.restartRecoveredBlock('process_restart')
            if (restarted) {
              this.localMessage = `Recovered the unfinished data set. The whole block ${blockOrder} will repeat from its beginning because its questionnaire was incomplete.`
            } else {
              this.recoveryBlocked = true
              this.localMessage = `Recovery could not restart the incomplete block: ${this.localMessage}`
            }
          }
        }
      }
    } catch (error) {
      this.storageHealthy = false
      this.recoveryBlocked = true
      this.localMessage = error instanceof Error ? error.message : String(error)
    }

    if (this.sessionRequiresRecording(this.state)) {
      await this.ensureSessionRecording(this.state.sessionId!)
    }

    this.initializeCompanionControls()
    this.render()
  }

  private incompleteBlockMustRepeat(state: ExperimentState): boolean {
    const block = state.blocks[state.currentBlockIndex]
    if (!block || block.questionnaire !== null) return false
    return [
      'stimulus',
      'self_assessment_manikin',
      'affect_vas',
      'emotion_representation_vas',
      'hand_embodiment',
      'technical_hold',
    ].includes(state.page)
  }

  private async restartRecoveredBlock(reason: string): Promise<boolean> {
    const block = this.state.blocks[this.state.currentBlockIndex]
    const sessionId = this.state.sessionId
    if (!block || !sessionId) return false
    const archivedAttemptId = block.attemptId
    const accepted = await this.applyAction({
      type: 'restart_incomplete_block',
      attemptId: `restart-${block.blockOrder}-${crypto.randomUUID()}`,
      restartedAtUtc: new Date().toISOString(),
      reason,
    })
    if (!accepted || !this.database) return accepted
    await this.database
      .appendEvent(sessionId, 'block_attempt_archived_for_repeat', {
        blockOrder: block.blockOrder,
        archivedAttemptId,
        reason,
      })
      .catch(() => undefined)
    return true
  }

  private initializeCompanionControls(): void {
    this.companionControls = new CompanionControls({
      slot: this.shell.companionSlot,
      canvas: this.shell.canvas,
      getStatus: () => this.companionStatus(),
      handleCommand: (request, expectedRevision) =>
        this.handleRemoteCommand(request, expectedRevision),
      onControlEnabledChange: (enabled) => {
        this.controlEnabled = enabled
      },
    })
  }

  createPanelActions() {
    return {
      configure: (configuration: StudyConfiguration) => void this.enqueue({ type: 'configure', configuration }),
      setDemographicsLanguage: (languageCode: LanguageCode) =>
        void this.enqueue({ type: 'set_demographics_language', languageCode }),
      startParticipant: (participantId: string) => void this.startParticipant(participantId),
      submitDemographics: (demographics: Demographics) =>
        void this.submitDemographics(demographics),
      startBlock: () => void this.startBlock(),
      setSam: (dimension: 'valence' | 'arousal' | 'dominance', value: number) =>
        void this.enqueue({ type: 'set_sam', dimension, value }),
      setAffect: (dimension: 'valence' | 'arousal', value: number) =>
        void this.enqueue({ type: 'set_affect', dimension, value }),
      setEmotion: (
        emotion: 'anger' | 'disgust' | 'fear' | 'happiness' | 'sadness' | 'surprise',
        value: number,
      ) => void this.enqueue({ type: 'set_emotion', emotion, value }),
      setHand: (dimension: 'ownership' | 'agency', value: number) =>
        void this.enqueue({ type: 'set_hand', dimension, value }),
      advanceAssessment: () => void this.advanceAssessment(),
      backAssessment: () => void this.enqueue({ type: 'back_assessment' }),
      exportJson: () => void this.export('json'),
      exportCsv: () => void this.export('csv'),
      startNewSession: () => this.startNewSession(),
    }
  }

  onFrame(time: number): void {
    const snapshot = this.media.update(time)
    if (
      this.state.page === 'stimulus' &&
      snapshot.phase === 'playing' &&
      snapshot.positionMs - this.lastMediaRevisionPosition >= 5_000
    ) {
      this.lastMediaRevisionPosition = snapshot.positionMs
      void this.enqueue({ type: 'observe_media_position', positionMs: snapshot.positionMs })
    }
  }

  onMediaEnded(snapshot: StudyMediaSnapshot): void {
    if (this.state.page !== 'stimulus') return
    this.liveStimulus?.pause()
    void this.completeMedia(snapshot)
  }

  onMediaError(snapshot: StudyMediaSnapshot): void {
    if (this.state.page !== 'stimulus') return
    void this.enterTechnicalHold(snapshot.error?.slice(0, 96) || 'media_error')
  }

  onMediaToggleRequest(snapshot: StudyMediaSnapshot): void {
    if (snapshot.phase === 'playing') this.pauseMedia()
    else if (snapshot.phase === 'paused' || snapshot.phase === 'ready') this.resumeMedia()
    else if (snapshot.phase === 'ended') this.onMediaEnded(snapshot)
    else if (snapshot.phase === 'error') this.onMediaError(snapshot)
  }

  onXRStateChange(presenting: boolean): void {
    this.xrPresenting = presenting
    this.xrTransitionError = ''
    this.shell.setXRPresenting(presenting)
    if (!presenting) this.onLiveXRInterrupted('live_stimulus_xr_ended')
    this.render()
  }

  onLiveXRInterrupted(reason: string): void {
    const block = this.state.blocks[this.state.currentBlockIndex]
    if (block) this.onLiveStimulusFault(block.attemptId, reason)
  }

  async toggleXR(): Promise<void> {
    const wasPresenting = this.xrPresenting
    try {
      if (wasPresenting) await this.runtime.exitXR()
      else await this.runtime.enterXR()
    } catch (error) {
      if (this.xrPresenting !== wasPresenting) return
      this.xrTransitionError = error instanceof Error ? error.message : String(error)
      this.render()
    }
  }

  async checkXRAvailability(): Promise<void> {
    this.shell.setXRAvailability(await this.runtime.isImmersiveSupported())
  }

  shutdown(): void {
    this.liveStimulus?.dispose()
    this.companionControls?.destroy()
    this.companionControls = null
    this.database?.close()
    this.database = null
    this.unsubscribeBridge?.()
    this.unsubscribeBridge = null
    this.bridge?.close()
  }

  pauseMedia(): void {
    void this.pauseMediaAndRecording()
  }

  resumeMedia(): void {
    void this.resumeMediaAndRecording()
  }

  private async pauseMediaAndRecording(): Promise<boolean> {
    if (!(await this.enqueue({ type: 'pause_media' }))) return false
    this.liveStimulus?.pause()
    this.liveBarrierId = null
    this.media.pause()
    const plan = conditionRecordingPlan(this.state)
    if (!plan || !(await this.applyRecordingJobControl('pause', plan))) {
      await this.enterTechnicalHold('condition_recording_pause_failed')
      this.localMessage =
        'Media is paused and the block is in technical hold because the ECG recording job did not pause durably.'
      this.render()
      return false
    }
    return this.recordSensorMarker(
      'media_paused',
      this.state,
      this.media.snapshot().positionMs,
    )
  }

  private async resumeMediaAndRecording(): Promise<boolean> {
    const block = this.state.blocks[this.state.currentBlockIndex]
    if (this.liveStimulus && (this.state.page !== 'stimulus' || this.state.media.status !== 'paused' || !block)) return false
    let audioStart
    try {
      if (this.liveStimulus && block) {
        audioStart = await this.media.scheduleStart({ barrierId: `${block.attemptId}:resume:${this.state.revision}` })
      } else {
        await this.media.play()
      }
    } catch (error) {
      this.localMessage = error instanceof Error ? error.message : String(error)
      this.render()
      return false
    }
    if (!(await this.enqueue({ type: 'resume_media' }))) {
      this.media.pause()
      return false
    }
    const plan = conditionRecordingPlan(this.state)
    if (!plan || !(await this.applyRecordingJobControl('resume', plan))) {
      this.media.pause()
      await this.enterTechnicalHold('condition_recording_resume_failed')
      this.localMessage =
        'Media stopped and the block entered technical hold because the ECG recording job did not resume.'
      this.render()
      return false
    }
    const marked = await this.recordSensorMarker(
      'media_resumed',
      this.state,
      this.media.snapshot().positionMs,
    )
    if (this.liveStimulus && block && audioStart) {
      if (!marked || this.liveFailureAttemptId === block.attemptId || this.state.page !== 'stimulus') {
        this.onLiveStimulusFault(block.attemptId, 'live_stimulus_resume_failed')
        return false
      }
      this.liveBarrierId = audioStart.barrierId
      this.liveFrameReceipt = null
      this.liveStimulus.start(audioStart)
    }
    return marked
  }

  private enqueue(action: StudyAction): Promise<boolean> {
    const next = this.operation.then(() => this.applyAction(action))
    this.operation = next.catch(() => undefined)
    return next
  }

  private async applyAction(action: StudyAction): Promise<boolean> {
    if (this.recoveryBlocked) {
      this.storageHealthy = false
      this.localMessage = 'Local recovery is blocked; no study transition was applied.'
      this.render()
      return false
    }
    const previous = this.state
    const result = reduceStudy(previous, action)
    if (!result.accepted) {
      this.localMessage = result.detail
      this.render()
      return false
    }
    const next = result.state
    try {
      if (action.type === 'start_participant') {
        if (this.recoveryBlocked) {
          throw new Error('A damaged or unavailable active session must be resolved before allocation.')
        }
        if (!this.database || !next.configuration || !next.sessionId) {
          throw new Error('Durable storage is unavailable; no participant ID was reserved.')
        }
        const spec = variantSpec(next.configuration.variantId)
        await this.database.beginSession(
          {
            participantId: next.participantId,
            pool: spec.participantPrefix,
            permutation: permutationNumber(next.participantId),
            sessionId: next.sessionId,
          },
          next,
        )
        this.durableRevision = 0
      } else if (next.sessionId) {
        if (!this.database) {
          throw new Error('Durable storage is unavailable; the study action was not applied.')
        }
        const completedQuestionnaire =
          previous.page === 'hand_embodiment' &&
          action.type === 'advance_assessment' &&
          previous.blocks[previous.currentBlockIndex]?.questionnaire === null
            ? next.blocks[previous.currentBlockIndex]?.questionnaire
            : null
        const revision = completedQuestionnaire
          ? await this.database.appendRevisionWithResponse(
              next.sessionId,
              this.durableRevision,
              next,
              {
                sessionId: next.sessionId,
                responseId: `${previous.blocks[previous.currentBlockIndex].attemptId}:questionnaire`,
                attemptOrdinal: 1,
                page: 'hand_embodiment',
                answer: completedQuestionnaire,
              },
            )
          : await this.database.appendRevision(next.sessionId, this.durableRevision, next)
        this.durableRevision = revision.revision
      }
    } catch (error) {
      this.storageHealthy = false
      this.localMessage = error instanceof Error ? error.message : String(error)
      this.render()
      return false
    }

    // Only expose the next in-memory state after its owning revision is durable.
    this.state = next
    this.storageHealthy = true
    this.localMessage = ''
    if (action.type === 'start_participant') this.sessionFinalized = false
    if (action.type === 'configure') await this.refreshParticipantProgress()

    let auditWarning = ''
    if (next.sessionId && this.database) {
      try {
        await this.database.appendEvent(next.sessionId, 'study_action', { type: action.type })
      } catch (error) {
        auditWarning = `State saved, but its audit event was not appended: ${
          error instanceof Error ? error.message : String(error)
        }`
      }

      if (
        (next.page === 'complete' || next.page === 'aborted') &&
        previous.page !== next.page
      ) {
        this.sessionFinalized = false
        try {
          await this.database.finalizeSession(
            next.sessionId,
            next.page === 'complete' ? 'complete' : 'abandoned',
          )
          this.sessionFinalized = true
        } catch (error) {
          this.storageHealthy = false
          this.localMessage = `Responses were saved, but the terminal receipt failed: ${
            error instanceof Error ? error.message : String(error)
          }`
          this.syncMediaVisibility()
          this.render()
          return false
        }
      }
    }

    if (auditWarning) {
      this.storageHealthy = false
      this.localMessage = auditWarning
    }
    this.syncMediaVisibility()
    this.render()
    return true
  }

  private async submitDemographics(demographics: Demographics): Promise<void> {
    const sessionId = this.state.sessionId
    if (!sessionId || !(await this.ensureSessionRecording(sessionId))) {
      this.localMessage =
        'Demographics cannot be submitted until the APK confirms this session-owned recording.'
      this.render()
      return
    }
    if (!(await this.enqueue({ type: 'submit_demographics', demographics }))) return
    await this.recordSensorMarker('experiment_ready', this.state)
  }

  private async advanceAssessment(): Promise<boolean> {
    const previousPage = this.state.page
    const completedBlockMetadata = snapshotSensorMarkerMetadata(this.state)
    if (
      !(await this.enqueue({
        type: 'advance_assessment',
        recordedAtUtc: new Date().toISOString(),
      }))
    ) {
      return false
    }
    if (previousPage !== 'hand_embodiment') return true

    await this.recordSensorMarker(
      'block_completed',
      this.state,
      undefined,
      completedBlockMetadata,
    )
    if (this.state.page !== 'complete') return true

    const markerSaved = await this.recordSensorMarker('session_finalized', this.state)
    if (!this.bridge) return true
    if (!markerSaved) return false
    return this.applySensorOperation('finalize_recording', 'persisted')
  }

  private async completeMedia(snapshot: StudyMediaSnapshot): Promise<void> {
    const currentBlock = this.state.blocks[this.state.currentBlockIndex]
    if (this.liveStimulus && currentBlock) {
      if (this.liveFailureAttemptId === currentBlock.attemptId) return
      const verified = await this.liveFrameReceipt
      if (this.state.page !== 'stimulus' || this.liveFailureAttemptId === currentBlock.attemptId ||
        this.state.blocks[this.state.currentBlockIndex]?.attemptId !== currentBlock.attemptId) return
      if (!verified) {
        await this.enterTechnicalHold('live_stimulus_first_frame_unverified')
        this.localMessage = 'Questionnaires remain locked because the live stimulus draw was not verified.'
        this.render()
        return
      }
    }
    const recordingPlan = conditionRecordingPlan(this.state)
    if (!recordingPlan || !(await this.stopAndVerifyRecordingJob(recordingPlan))) {
      this.media.pause()
      await this.enterTechnicalHold('condition_recording_verification_failed')
      this.localMessage =
        'Questionnaires remain locked because the APK did not verify the completed condition ECG CSV.'
      this.render()
      return
    }
    const endedRecorded = await this.recordSensorMarker(
      'media_ended',
      this.state,
      snapshot.positionMs,
    )
    if (!endedRecorded) {
      this.media.pause()
      await this.enterTechnicalHold('media_ended_marker_failed')
      this.localMessage =
        'Questionnaires remain locked because the APK did not durably close the condition ECG window.'
      this.render()
      return
    }
    const accepted = await this.enqueue({
      type: 'complete_stimulus',
      observedDurationMs: snapshot.durationMs,
      endedAtUtc: new Date().toISOString(),
    })
    if (!accepted) {
      this.media.pause()
      await this.enterTechnicalHold('stimulus_completion_persistence_failed')
      this.localMessage = `${this.localMessage} The ECG window is closed, but the browser could not save stimulus completion.`.trim()
      this.render()
      return
    }
  }

  onMediaEffect(receipt: StimulusEffectReceipt): void {
    const sessionId = this.state.sessionId
    const database = this.database
    if (!sessionId || !database) return
    const metadata = snapshotSensorMarkerMetadata(this.state)
    void database
      .appendEvent(sessionId, 'stimulus_effect_observed', {
        webxrRevision: this.state.revision,
        ...metadata,
        receipt,
      })
      .catch((error) => {
        this.storageHealthy = false
        this.localMessage = `A browser media-effect observation could not be saved: ${
          error instanceof Error ? error.message : String(error)
        }`
        this.render()
      })
  }

  onLiveStimulusFrame(receipt: LiveStimulusFrameReceipt): void {
    const { sessionId, configuration } = this.state
    const block = this.state.blocks[this.state.currentBlockIndex]
    if (!this.liveStimulus || this.state.page !== 'stimulus' || this.state.media.status !== 'playing' ||
      !sessionId || !block || receipt.barrierId !== this.liveBarrierId ||
      receipt.attemptId !== block.attemptId || receipt.variantId !== configuration?.variantId ||
      receipt.conditionId !== block.conditionId || receipt.blockOrder !== block.blockOrder) return
    this.liveBarrierId = null
    const database = this.database
    const write = database?.appendEvent(sessionId, 'stimulus_effect_observed', {
      webxrRevision: this.state.revision,
      ...snapshotSensorMarkerMetadata(this.state),
      receipt,
    }).then(() => true, () => false) ?? Promise.resolve(false)
    this.liveFrameReceipt = write
    void write.then((saved) => {
      if (!saved) this.onLiveStimulusFault(block.attemptId, 'live_stimulus_receipt_persistence_failed')
    })
  }

  onLiveStimulusFault(attemptId: string, reason: string): void {
    const block = this.state.blocks[this.state.currentBlockIndex]
    if (!this.liveStimulus || this.state.page !== 'stimulus' ||
      block?.attemptId !== attemptId || this.liveFailureAttemptId === attemptId) return
    this.liveFailureAttemptId = attemptId
    void this.enterTechnicalHold(reason).catch(() => {
      this.localMessage = `Live stimulus stopped. Technical hold could not be saved (${reason}).`
      this.render()
    })
  }

  private async enterTechnicalHold(reason: string): Promise<boolean> {
    if (this.liveStimulus) {
      this.liveStimulus.pause()
      this.liveBarrierId = null
      this.media.pause()
    }
    const recordingPlan = conditionRecordingPlan(this.state)
    if (recordingPlan) await this.stopRecordingJob(recordingPlan)
    const markerSaved = await this.recordSensorMarker('technical_hold', this.state)
    const accepted = await this.enqueue({ type: 'enter_technical_hold', reason })
    return accepted && markerSaved
  }

  private async recordSensorMarker(
    eventType: ExperimentMarkerEventType,
    state: ExperimentState,
    mediaPositionMs?: number,
    metadata: SensorMarkerMetadataSnapshot = snapshotSensorMarkerMetadata(state),
  ): Promise<boolean> {
    if (!this.bridge) return true
    if (!this.bridgeProjection?.sensorConnected) {
      this.sensorMessage = `ECG marker ${eventType} was skipped because the Sensor Bridge is disconnected.`
      if (state.sessionId && this.database) {
        await this.database
          .appendEvent(state.sessionId, 'sensor_marker_skipped', { eventType })
          .catch(() => undefined)
      }
      this.render()
      return false
    }
    if (state.sessionId && !this.sessionRecordingReady(state.sessionId)) {
      this.sensorMessage = `ECG marker ${eventType} was skipped because the APK has not observed the recording owner for this WebXR session.`
      if (this.database) {
        await this.database
          .appendEvent(state.sessionId, 'sensor_marker_skipped', {
            eventType,
            reason: 'recording_session_not_observed',
          })
          .catch(() => undefined)
      }
      this.render()
      return false
    }
    const marker: BridgeExperimentMarker = {
      markerId: `marker-${crypto.randomUUID()}`,
      eventType,
      webxrRevision: state.revision,
      ...metadata,
      ...(mediaPositionMs === undefined
        ? {}
        : { mediaPositionMs: Math.max(0, Math.round(mediaPositionMs)) }),
      browserMonotonicMs: Math.max(0, Math.round(performance.now())),
      browserUtc: new Date().toISOString(),
    }
    try {
      const receipt = await this.bridge.recordExperimentMarker(marker, 'persisted')
      this.sensorMessage = receipt.accepted
        ? ''
        : receipt.detail || `The APK rejected ${eventType}.`
      if (
        receipt.accepted &&
        state.sessionId &&
        this.database &&
        SENSOR_OBSERVATION_MARKERS.has(eventType)
      ) {
        try {
          const recording = this.bridgeProjection?.snapshot?.recording
          await this.database.appendEvent(state.sessionId, 'sensor_marker_observed', {
            markerId: marker.markerId,
            eventType: marker.eventType,
            webxrRevision: marker.webxrRevision,
            blockOrder: marker.blockOrder ?? null,
            conditionId: marker.conditionId ?? null,
            mediaId: marker.mediaId ?? null,
            mediaPositionMs: marker.mediaPositionMs ?? null,
            browserMonotonicMs: marker.browserMonotonicMs,
            browserUtc: marker.browserUtc,
            polar: {
              heartRateBpm: this.polar.heartRateBpm,
              rrIntervalMs: this.polar.rrIntervalMs,
              rrIntervalCount: this.polar.rrIntervalCount,
              ecgSampleRateHz: this.polar.ecgSampleRateHz,
              ecgSampleCount: this.polar.ecgSampleCount,
              lastSampleAgeMs: this.polar.lastSampleAgeMs,
              reconnectCount: this.polar.reconnectCount,
              gapCount: this.polar.gapCount,
              writerHealthy: this.polar.writer.healthy,
              writerQueueDepth: this.polar.writer.queueDepth,
            },
            recorder: recording
              ? {
                  recordingEpoch: recording.recordingEpoch,
                  revision: recording.revision,
                  samplesWritten: recording.samplesWritten,
                  droppedBatches: recording.droppedBatches,
                  durable: recording.durable,
                }
              : null,
          })
        } catch (error) {
          this.sensorMessage = `The APK persisted ${eventType}, but its matching browser sensor observation could not be saved: ${
            error instanceof Error ? error.message : String(error)
          }`
          this.render()
          return false
        }
      }
      this.render()
      return receipt.accepted
    } catch (error) {
      this.sensorMessage = `ECG marker ${eventType} failed: ${
        error instanceof Error ? error.message : String(error)
      }`
      if (state.sessionId && this.database) {
        await this.database
          .appendEvent(state.sessionId, 'sensor_marker_failed', { eventType })
          .catch(() => undefined)
      }
      this.render()
      return false
    }
  }

  private async applySensorOperation(
    action: BridgeNoArgumentSensorAction,
    targetStage: BridgeReceiptStage,
  ): Promise<boolean> {
    if (!this.bridge) {
      this.sensorMessage = `${action} requires the APK sensor recorder.`
      this.render()
      return false
    }
    try {
      const receipt = await this.bridge.applySensorAction(action, targetStage)
      this.sensorMessage = receipt.accepted ? '' : receipt.detail || receipt.code
      this.render()
      return receipt.accepted
    } catch (error) {
      this.sensorMessage = error instanceof Error ? error.message : String(error)
      this.render()
      return false
    }
  }

  private async startConditionRecording(plan: ConditionRecordingPlan): Promise<boolean> {
    if (!this.bridge) return false
    try {
      const receipt = await this.bridge.recordFor(plan, plan.durationMs, 'observed')
      const job = this.bridgeProjection?.snapshot?.recording.job
      const observed =
        receipt.accepted &&
        job?.state === 'recording' &&
        job.jobId === plan.jobId &&
        job.artifactStem === plan.artifactStem &&
        job.requestedDurationMs === plan.durationMs &&
        job.durable &&
        !job.artifactComplete
      this.sensorMessage = observed
        ? ''
        : receipt.detail || 'The APK did not observe the requested timed ECG recording job.'
      this.render()
      return observed
    } catch (error) {
      this.sensorMessage = `record_for failed: ${
        error instanceof Error ? error.message : String(error)
      }`
      this.render()
      return false
    }
  }

  private async applyRecordingJobControl(
    operation: 'pause' | 'resume',
    plan: ConditionRecordingPlan,
  ): Promise<boolean> {
    if (!this.bridge) return false
    try {
      const receipt =
        operation === 'pause'
          ? await this.bridge.pauseRecordingJob(
              plan.sessionId,
              plan.webxrRevision,
              plan.jobId,
              'observed',
            )
          : await this.bridge.resumeRecordingJob(
              plan.sessionId,
              plan.webxrRevision,
              plan.jobId,
              'observed',
            )
      const job = this.bridgeProjection?.snapshot?.recording.job
      const observed =
        receipt.accepted &&
        job?.jobId === plan.jobId &&
        job.artifactStem === plan.artifactStem &&
        job.state === (operation === 'pause' ? 'paused' : 'recording') &&
        job.durable
      this.sensorMessage = observed
        ? ''
        : receipt.detail || `The APK did not observe the ECG recording job ${operation}.`
      this.render()
      return observed
    } catch (error) {
      this.sensorMessage = `recording job ${operation} failed: ${
        error instanceof Error ? error.message : String(error)
      }`
      this.render()
      return false
    }
  }

  private async stopRecordingJob(plan: ConditionRecordingPlan): Promise<boolean> {
    if (!this.bridge) return false
    try {
      const receipt = await this.bridge.stopRecordingJob(
        plan.sessionId,
        plan.webxrRevision,
        plan.jobId,
        'observed',
      )
      const job = this.bridgeProjection?.snapshot?.recording.job
      const observed =
        receipt.accepted &&
        job?.state === 'completed' &&
        job.jobId === plan.jobId &&
        job.artifactStem === plan.artifactStem &&
        job.artifactComplete &&
        job.durable
      this.sensorMessage = observed
        ? ''
        : receipt.detail || 'The APK did not durably complete the condition recording job.'
      this.render()
      return observed
    } catch (error) {
      this.sensorMessage = `stop_recording_job failed: ${
        error instanceof Error ? error.message : String(error)
      }`
      this.render()
      return false
    }
  }

  private async stopAndVerifyRecordingJob(plan: ConditionRecordingPlan): Promise<boolean> {
    if (!(await this.stopRecordingJob(plan)) || !this.bridge) return false
    try {
      const receipt = await this.bridge.verifyRecordingArtifact(plan, 'observed')
      const job = this.bridgeProjection?.snapshot?.recording.job
      const observed =
        receipt.accepted &&
        receipt.code === 'recording_artifact_verified' &&
        job?.state === 'completed' &&
        job.jobId === plan.jobId &&
        job.artifactStem === plan.artifactStem &&
        job.requestedDurationMs === plan.durationMs &&
        job.samplesWritten > 0 &&
        job.droppedBatches === 0 &&
        job.artifactComplete &&
        job.durable
      this.sensorMessage = observed
        ? ''
        : receipt.detail || 'The completed condition ECG artifact did not pass verification.'
      this.render()
      return observed
    } catch (error) {
      this.sensorMessage = `verify_recording_artifact failed: ${
        error instanceof Error ? error.message : String(error)
      }`
      this.render()
      return false
    }
  }

  private async refreshParticipantProgress(): Promise<void> {
    if (!this.database || !this.state.configuration) return
    const prefix = variantSpec(this.state.configuration.variantId).participantPrefix
    this.participantProgress = await this.database.listParticipantProgress(prefix)
  }

  private async startParticipant(participantId: string): Promise<boolean> {
    if (!this.database || this.recoveryBlocked) {
      this.storageHealthy = false
      this.localMessage = this.recoveryBlocked
        ? 'Participant allocation is blocked until the local recovery problem is resolved.'
        : 'Participant allocation requires durable local storage.'
      this.render()
      return false
    }
    const idAccepted = await this.enqueue({ type: 'set_participant_id', participantId })
    if (!idAccepted) return false
    const configuration = this.state.configuration
    if (!configuration) return false
    const normalized = normalizeParticipantId(participantId)
    const prefix = variantSpec(configuration.variantId).participantPrefix
    try {
      const recovered = await this.database.recoverParticipantSession(normalized, prefix)
      if (recovered) {
        const candidate = recovered.revision.state as unknown as ExperimentState
        const errors = validateExperimentState(candidate)
        if (candidate.sessionId !== recovered.header.sessionId) {
          errors.push('recovery_session_owner_mismatch')
        }
        if (candidate.participantId !== normalized) {
          errors.push('recovery_participant_owner_mismatch')
        }
        if (candidate.configuration?.variantId !== configuration.variantId) {
          errors.push('recovery_variant_mismatch')
        }
        if (errors.length > 0) {
          throw new Error(`Selected data set failed recovery: ${errors.join(', ')}.`)
        }
        this.state = candidate
        this.durableRevision = recovered.header.latestRevision
        this.sessionFinalized = false
        this.panelRenderer.resetTransientState()
        const blockOrder = candidate.blocks[candidate.currentBlockIndex]?.blockOrder ?? 1
        if (this.incompleteBlockMustRepeat(candidate)) {
          if (!(await this.restartRecoveredBlock('participant_resume'))) {
            throw new Error('The questionnaire-incomplete block could not be restarted.')
          }
          this.localMessage = `Resumed the newest incomplete data set at block ${blockOrder}; the whole block will repeat.`
        } else {
          this.localMessage = `Resumed the newest incomplete data set at block ${blockOrder}.`
        }
        await this.refreshParticipantProgress()
        await this.ensureSessionRecording(candidate.sessionId!)
        this.syncMediaVisibility()
        this.render()
        return true
      }
    } catch (error) {
      this.storageHealthy = false
      this.localMessage = error instanceof Error ? error.message : String(error)
      this.render()
      return false
    }
    const allocated = await this.enqueue({
      type: 'start_participant',
      sessionId: `s6-${crypto.randomUUID()}`,
      allocatedAtUtc: new Date().toISOString(),
      usedParticipantIds: [],
    })
    if (allocated && this.state.sessionId) {
      await this.ensureSessionRecording(this.state.sessionId)
    }
    return allocated
  }

  private async startBlock(): Promise<boolean> {
    if (this.blockStartInFlight) {
      this.localMessage = 'Block start is already in progress.'
      this.render()
      return false
    }
    const block = this.state.blocks[this.state.currentBlockIndex]
    if (!block || !this.state.configuration) {
      this.localMessage = 'The current block has no complete media assignment.'
      this.render()
      return false
    }
    if (!this.bridgeStartPreflightReady()) {
      const reason = !this.bridgeProjection?.sensorConnected
        ? 'the APK sensor recorder is disconnected'
        : !this.sessionRecordingReady()
          ? 'the APK has not observed a recording owned by this WebXR session'
          : this.polar.readinessReason || 'live 130 Hz ECG or its durable writer is not ready'
      this.sensorMessage = `Block start is locked until the Polar H10 preflight is ready: ${reason}.`
      this.localMessage = 'No media or study transition was started.'
      this.render()
      return false
    }
    this.blockStartInFlight = true
    try {
      if (this.liveStimulus) {
        this.liveFrameReceipt = null
        this.liveFailureAttemptId = null
        this.liveBarrierId = null
        try {
          await this.liveStimulus.prepare({
            attemptId: block.attemptId, blockOrder: block.blockOrder,
            variantId: this.state.configuration.variantId, conditionId: block.conditionId,
          })
        } catch (error) {
          this.localMessage = error instanceof Error ? error.message : String(error)
          this.render()
          return false
        }
        const latest = this.state
        if (latest.page !== 'block_ready' || latest.blocks[latest.currentBlockIndex]?.attemptId !== block.attemptId) return false
      }
      this.media.load(
        {
          videoFile: this.liveStimulus ? null : block.videoFile,
          audioFile: block.audioFile,
          durationMs: this.state.configuration.timingMode === 'full' ? 300_000 : 10_000,
        },
        0,
      )
      const recordingPlan = conditionRecordingPlan(this.state)
      if (!recordingPlan || !(await this.startConditionRecording(recordingPlan))) {
        this.localMessage =
          'Block start was stopped because the APK did not observe the timed, condition-named ECG recording job.'
        this.render()
        return false
      }
      const intentRecorded = await this.recordSensorMarker('block_start_intent', this.state, 0)
      if (!intentRecorded) {
        await this.stopRecordingJob(recordingPlan)
        await this.enterTechnicalHold('block_start_intent_failed')
        this.localMessage =
          'Block start was stopped and moved to technical hold because the durable ECG start-intent marker or its browser observation was not confirmed.'
        this.render()
        return false
      }
      const audioStart = this.liveStimulus
        ? await this.media.scheduleStart({ barrierId: `${block.attemptId}:start` })
        : (await this.media.play(), null)
      const accepted = await this.enqueue({
        type: 'start_block',
        startedAtUtc: new Date().toISOString(),
      })
      if (!accepted) {
        this.media.pause()
        await this.enterTechnicalHold('block_start_persistence_failed')
        return false
      }
      const startedRecorded = await this.recordSensorMarker('media_started', this.state, 0)
      if (!startedRecorded) {
        this.media.pause()
        const held = await this.enterTechnicalHold('media_started_marker_failed')
        this.localMessage = held
          ? 'Media stopped and the block entered technical hold because its durable ECG start marker was not confirmed.'
          : 'Media stopped after its durable ECG start marker failed, but technical hold could not be saved.'
        this.render()
        return false
      }
      if (this.liveStimulus && audioStart) {
        if (this.liveFailureAttemptId === block.attemptId || this.state.page !== 'stimulus') return false
        this.liveBarrierId = audioStart.barrierId
        this.liveStimulus.start(audioStart)
      }
      return true
    } catch (error) {
      this.localMessage = error instanceof Error ? error.message : String(error)
      this.media.pause()
      await this.enterTechnicalHold('media_start_failed')
      this.render()
      return false
    } finally {
      this.blockStartInFlight = false
    }
  }

  private syncMediaVisibility(): void {
    if (this.state.page === 'stimulus') {
      this.media.show()
    } else {
      this.media.hide()
    }
  }

  private async export(format: 'json' | 'csv'): Promise<void> {
    if (!this.database || !this.state.sessionId) return
    try {
      const revision: ExportRevision = await this.database.createExportRevision(this.state.sessionId)
      const stem = `spatial-study-6-${safeFilenameToken(this.state.participantId)}-export-${revision.revision}`
      if (format === 'json') downloadBlob(exportJsonBlob(revision), `${stem}.json`)
      else downloadBlob(exportResponsesCsv(revision.payload), `${stem}.csv`)
      this.localMessage = `Created immutable export revision ${revision.revision}.`
      this.render()
    } catch (error) {
      this.storageHealthy = false
      this.localMessage = error instanceof Error ? error.message : String(error)
      this.render()
    }
  }

  private startNewSession(): void {
    if (this.state.page !== 'complete' && this.state.page !== 'aborted') return
    if (!this.sessionFinalized) {
      this.storageHealthy = false
      this.localMessage = 'A terminal receipt must be saved before another session can start.'
      this.render()
      return
    }
    if (this.bridge && !this.sessionRecordingFinalized(this.state.sessionId)) {
      this.localMessage =
        'The APK sensor recording must reach a finalized snapshot before another session can start. Retry finalize_recording first.'
      this.render()
      return
    }
    this.state = createInitialExperimentState(this.liveStimulus ? 'live-diagnostic' : 'placeholder-video')
    this.durableRevision = -1
    this.lastMediaRevisionPosition = 0
    this.sessionFinalized = false
    this.recordingBeginSessionId = null
    this.recordingBeginOperation = null
    this.recordingRequestSessionId = null
    this.recordingRequestWebXrRevision = null
    this.recoveryBlocked = false
    this.localMessage = ''
    this.panelRenderer.resetTransientState()
    this.media.hide()
    this.render()
  }

  private companionStatus(): CompanionStatus {
    const domain = remoteStatus(this.state)
    const media = this.media.snapshot()
    const bridgeConnected = this.bridgeProjection?.sensorConnected ?? false
    const recording = this.bridgeProjection?.snapshot?.recording ?? null
    const recordingJob = recording?.job ?? null
    const polarReady = polarProjectionIsReady(this.polar)
    const startPreflightReady = this.bridgeStartPreflightReady() && this.state.page === 'block_ready'
    return {
      revision: domain.revision,
      phase: domain.page,
      route: this.xrPresenting ? 'immersive-vr' : 'browser',
      language: this.state.configuration?.languageCode ?? 'en',
      variant: this.state.configuration?.variantId ?? null,
      timingMode: this.state.configuration?.timingMode ?? null,
      participantPrefix: this.state.configuration
        ? variantSpec(this.state.configuration.variantId).participantPrefix
        : null,
      xrPresenting: this.xrPresenting,
      participantActive: domain.participant_active,
      completedBlockCount: domain.complete_block_count,
      blockOrdinal: domain.block_order,
      condition: domain.condition_id,
      mediaElapsedSeconds: this.state.page === 'stimulus' ? media.positionMs / 1_000 : null,
      mediaDurationSeconds: this.state.page === 'stimulus' ? media.durationMs / 1_000 : null,
      mediaPaused: media.phase === 'paused',
      storageHealthy: this.storageHealthy,
      authority: 'webxr_experiment_owner',
      bridgeConnected,
      recordingState: recording?.state ?? 'unavailable',
      recordingRevision: Math.min(recording?.revision ?? 0, Number.MAX_SAFE_INTEGER),
      recordingMarkerCount: Math.min(recording?.markerCount ?? 0, Number.MAX_SAFE_INTEGER),
      recordingSamplesWritten: Math.min(
        recording?.samplesWritten ?? 0,
        Number.MAX_SAFE_INTEGER,
      ),
      recordingDroppedBatches: Math.min(
        recording?.droppedBatches ?? 0,
        Number.MAX_SAFE_INTEGER,
      ),
      recordingArtifactOpen: recording?.artifactOpen ?? false,
      recordingDurable: recording?.durable ?? false,
      recordingJobState: recordingJob?.state ?? 'idle',
      recordingJobRequestedDurationMs: recordingJob?.requestedDurationMs ?? null,
      recordingJobActiveDurationMs: Math.min(
        recordingJob?.activeDurationMs ?? 0,
        86_400_000,
      ),
      recordingJobSamplesWritten: Math.min(
        recordingJob?.samplesWritten ?? 0,
        Number.MAX_SAFE_INTEGER,
      ),
      recordingJobDroppedBatches: Math.min(
        recordingJob?.droppedBatches ?? 0,
        Number.MAX_SAFE_INTEGER,
      ),
      recordingJobArtifactComplete: recordingJob?.artifactComplete ?? false,
      recordingJobDurable: recordingJob?.durable ?? false,
      polarPhase: this.polar.phase,
      polarReady,
      polarReadinessReason: this.polar.readinessReason.slice(0, 240),
      heartRateBpm: this.polar.heartRateBpm,
      ecgSampleRateHz: this.polar.ecgSampleRateHz,
      ecgSampleCount: Math.min(this.polar.ecgSampleCount, Number.MAX_SAFE_INTEGER),
      lastEcgSampleAgeMs:
        this.polar.lastSampleAgeMs === null
          ? null
          : Math.min(this.polar.lastSampleAgeMs, 86_400_000),
      polarWriterHealthy: this.polar.writer.healthy,
      polarReconnectCount: Math.min(this.polar.reconnectCount, Number.MAX_SAFE_INTEGER),
      polarGapCount: Math.min(this.polar.gapCount, Number.MAX_SAFE_INTEGER),
      startPreflightReady,
      lastReceiptStage: this.bridgeProjection?.lastReceipt?.stage ?? null,
      remoteControlEnabled: this.controlEnabled,
      remoteConfigureAllowed:
        this.state.page === 'operator_setup' && !this.recoveryBlocked,
      remoteParticipantStartAllowed:
        this.state.page === 'participant_id' &&
        this.state.configuration !== null &&
        this.state.sessionId === null &&
        this.storageHealthy &&
        !this.recoveryBlocked,
      remoteAdvanceAllowed: canAdvanceAssessment(this.state),
      remoteBackAllowed: canGoBackAssessment(this.state),
      remoteStartAllowed:
        this.state.page === 'block_ready' && this.bridgeStartPreflightReady(),
      remoteAbortAllowed:
        this.state.sessionId !== null &&
        this.state.page !== 'complete' &&
        this.state.page !== 'aborted',
      remoteFinalizeAllowed: this.state.sessionId !== null && this.state.page === 'complete',
      remoteExportAllowed: this.state.sessionId !== null,
    }
  }

  private async handleRemoteCommand(
    request: RemoteMutationCommandRequest,
    expectedRevision: number,
  ): Promise<CommandDecision> {
    const next = this.remoteOperation.then(() =>
      this.applyRemoteCommand(request, expectedRevision),
    )
    this.remoteOperation = next.catch(() => undefined)
    return next
  }

  private async applyRemoteCommand(
    request: RemoteMutationCommandRequest,
    expectedRevision: number,
  ): Promise<CommandDecision> {
    const command: RemoteCommand = {
      protocol: REMOTE_COMMAND_PROTOCOL,
      kind: 'command',
      command_id: crypto.randomUUID(),
      issued_at_unix_ms: Date.now(),
      expected_revision: expectedRevision,
      command: request.name,
      args: request.args,
    }
    const decision = guardRemoteCommand(this.state, command, this.controlEnabled)
    if (!decision.accepted) {
      return { accepted: false, code: decision.code, message: decision.detail }
    }
    switch (decision.intent.type) {
      case 'report_status':
        return { accepted: true, code: 'status_sent', message: 'Fresh status sent.' }
      case 'configure_study':
        return (await this.enqueue({
          type: 'configure',
          configuration: decision.intent.configuration,
        }))
          ? {
              accepted: true,
              code: 'study_configured',
              message: 'Study configuration applied by WebXR.',
              stage: 'applied',
            }
          : { accepted: false, code: 'configuration_failed', message: this.localMessage }
      case 'start_participant':
        return (await this.startParticipant(decision.intent.participantId))
          ? this.withPersistedWebXrEffect({
              accepted: true,
              code: 'participant_started',
              message: 'Participant data set selected and started by WebXR.',
            })
          : { accepted: false, code: 'participant_start_failed', message: this.localMessage }
      case 'recenter_panel':
        this.runtime.recenterPanel()
        return {
          accepted: true,
          code: 'recentered',
          message: 'Panel recentered.',
        }
      case 'start_block':
        return (await this.startBlock())
          ? this.withPersistedWebXrEffect({
              accepted: true,
              code: 'started',
              message: 'Block started and saved with live ECG preflight ready.',
            })
          : { accepted: false, code: 'start_failed', message: this.localMessage }
      case 'pause_media':
        if (await this.pauseMediaAndRecording()) {
          return this.withPersistedWebXrEffect({
            accepted: true,
            code: 'paused',
            message: 'Media and the ECG recording job paused.',
          })
        }
        return { accepted: false, code: 'pause_failed', message: this.localMessage }
      case 'resume_media':
        if (await this.resumeMediaAndRecording()) {
          return this.withPersistedWebXrEffect({
            accepted: true,
            code: 'resumed',
            message: 'Media and the ECG recording job resumed.',
          })
        }
        return { accepted: false, code: 'resume_failed', message: this.localMessage }
      case 'advance_assessment':
        return (await this.advanceAssessment())
          ? this.withPersistedWebXrEffect({
              accepted: true,
              code: 'advanced',
              message: 'Questionnaire advanced.',
            })
          : { accepted: false, code: 'advance_failed', message: this.localMessage }
      case 'back_assessment':
        return (await this.enqueue({ type: 'back_assessment' }))
          ? this.withPersistedWebXrEffect({
              accepted: true,
              code: 'went_back',
              message: 'Questionnaire moved back.',
            })
          : { accepted: false, code: 'back_failed', message: this.localMessage }
      case 'abort_session':
        return this.abortSession()
      case 'finalize_session':
        return this.forwardSensorAction('finalize_recording', 'persisted')
      case 'reconnect_sensor':
        return this.forwardSensorAction('reconnect_sensor', 'applied')
      case 'return_to_experiment':
        return this.forwardSensorAction('return_to_experiment', 'applied')
      case 'request_export':
        return this.forwardSensorAction('request_sensor_export', 'observed')
    }
  }

  private async abortSession(): Promise<CommandDecision> {
    const accepted = await this.enqueue({
      type: 'abort_session',
      reason: 'remote_operator_abort',
      abortedAtUtc: new Date().toISOString(),
    })
    if (!accepted) {
      return { accepted: false, code: 'abort_failed', message: this.localMessage }
    }
    this.liveStimulus?.pause()
    this.liveBarrierId = null
    this.media.pause()
    const recordingPlan = conditionRecordingPlan(this.state)
    const jobStopped = !recordingPlan || (await this.stopRecordingJob(recordingPlan))
    const marked = await this.recordSensorMarker('session_aborted', this.state)
    const finalized =
      !this.bridge ||
      (jobStopped && marked && (await this.applySensorOperation('finalize_recording', 'persisted')))
    return this.withPersistedWebXrEffect({
      accepted: true,
      code: finalized ? 'aborted' : 'aborted_sensor_attention',
      message: finalized
        ? 'WebXR session aborted and sensor recording finalized.'
        : 'WebXR session aborted; the APK recording still needs attention.',
    })
  }

  private async forwardSensorAction(
    action: BridgeNoArgumentSensorAction,
    targetStage: BridgeReceiptStage,
  ): Promise<CommandDecision> {
    if (!this.bridge) {
      return {
        accepted: false,
        code: 'sensor_recorder_required',
        message: `${action} requires the native sensor recorder.`,
      }
    }
    try {
      const receipt = await this.bridge.applySensorAction(action, targetStage)
      return {
        accepted: receipt.accepted,
        code: receipt.code,
        message: receipt.detail || `${action} reached ${receipt.stage}.`,
        stage: receipt.stage,
        sensorRevision: receipt.resultingRevision,
      }
    } catch (error) {
      return {
        accepted: false,
        code: 'bridge_command_failed',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private withPersistedWebXrEffect(decision: CommandDecision): CommandDecision {
    // WebXR owns and durably stores experiment revisions. Sensor receipts are a
    // separate effect stream and must never replace this reducer receipt.
    return decision.accepted
      ? { ...decision, stage: 'persisted' }
      : decision
  }

  private render(): void {
    this.syncMediaVisibility()
    const mediaSnapshot = this.media.snapshot()
    const language = this.state.configuration?.languageCode ?? 'en'
    this.shell.setMediaControl({
      visible: this.state.page === 'stimulus',
      paused: mediaSnapshot.phase !== 'playing',
      pauseLabel: language === 'de' ? 'Medium pausieren' : 'Pause media',
      resumeLabel: language === 'de' ? 'Medium fortsetzen' : 'Resume media',
    })
    const displayMessage = [this.localMessage, this.sensorMessage, this.xrTransitionError].filter(Boolean).join(' | ')
    this.panelRenderer.render(this.state, {
      participantProgress: this.participantProgress,
      localMessage: displayMessage,
      storageHealthy: this.storageHealthy,
      polar: this.polar,
      recordingSessionReady: this.sessionRecordingReady(),
      startPreflightReady: this.bridgeStartPreflightReady(),
      liveDiagnosticStimulus: Boolean(this.liveStimulus),
    })
    this.shell.setStatus(
      displayMessage ||
        `${this.state.page.replaceAll('_', ' ')} | WebXR authority | ${this.bridge ? 'APK sensor recorder' : 'sensor-disabled rehearsal'}`,
    )
  }

  private applyBridgeProjection(projection: StudyBridgeProjection): void {
    this.bridgeProjection = projection
    this.polar = projection.polar
    if (!projection.sensorConnected) {
      this.sensorMessage = projection.connectionDetail
    } else if (projection.lastError) {
      this.sensorMessage = `${projection.lastError.code}: ${projection.lastError.detail}`
    } else {
      this.sensorMessage = ''
    }
    this.render()
    if (this.sessionRequiresRecording(this.state) && !this.sessionRecordingReady()) {
      void this.ensureSessionRecording(this.state.sessionId!)
    }
  }

  private bridgeStartPreflightReady(): boolean {
    if (!this.bridge) return false
    return (
      (this.bridgeProjection?.sensorConnected ?? false) &&
      this.sessionRecordingReady() &&
      polarProjectionIsReady(this.polar) &&
      this.polar.writer.phase === 'recording' &&
      this.polar.writer.healthy
    )
  }

  private sessionRequiresRecording(state: ExperimentState): boolean {
    return (
      state.sessionId !== null && state.page !== 'complete' && state.page !== 'aborted'
    )
  }

  private sessionRecordingReady(sessionId = this.state.sessionId): boolean {
    if (!sessionId) return false
    const projection = this.bridgeProjection
    const recording = projection?.snapshot?.recording
    return (
      projection?.sensorConnected === true &&
      projection.sessionId === sessionId &&
      recording?.ownerSessionId === sessionId &&
      recording.state === 'recording' &&
      recording.artifactOpen &&
      recording.durable
    )
  }

  private sessionRecordingFinalized(sessionId: string | null): boolean {
    if (!sessionId) return false
    const projection = this.bridgeProjection
    const recording = projection?.snapshot?.recording
    return (
      projection?.sessionId === sessionId &&
      recording?.ownerSessionId === sessionId &&
      recording.state === 'finalized' &&
      !recording.artifactOpen &&
      recording.durable
    )
  }

  private recordingRequestId(sessionId: string): string {
    return `begin-${sessionId}`
  }

  private ensureSessionRecording(sessionId: string): Promise<boolean> {
    if (this.sessionRecordingReady(sessionId)) return Promise.resolve(true)
    if (!this.bridge || !this.bridgeProjection?.sensorConnected) {
      this.sensorMessage = 'Waiting for the APK sensor recorder before opening this session.'
      this.render()
      return Promise.resolve(false)
    }
    if (
      this.recordingBeginSessionId === sessionId &&
      this.recordingBeginOperation !== null
    ) {
      return this.recordingBeginOperation
    }

    const requestId = this.recordingRequestId(sessionId)
    if (
      this.recordingRequestSessionId !== sessionId ||
      this.recordingRequestWebXrRevision === null
    ) {
      this.recordingRequestSessionId = sessionId
      this.recordingRequestWebXrRevision = this.state.revision
    }
    const webxrRevision = this.recordingRequestWebXrRevision
    const operation = Promise.resolve()
      .then(() =>
        this.bridge!.beginRecording(
          sessionId,
          webxrRevision,
          requestId,
          'observed',
        ),
      )
      .then((receipt) => {
        if (!receipt.accepted) {
          this.sensorMessage = receipt.detail || 'The APK rejected begin_recording.'
          return false
        }
        if (!this.sessionRecordingReady(sessionId)) {
          this.sensorMessage =
            'begin_recording completed without an observed session-owned recording snapshot.'
          return false
        }
        this.sensorMessage = ''
        return true
      })
      .catch((error) => {
        this.sensorMessage = `begin_recording failed: ${
          error instanceof Error ? error.message : String(error)
        }`
        return false
      })
      .finally(() => {
        if (this.recordingBeginOperation === operation) {
          this.recordingBeginOperation = null
          this.recordingBeginSessionId = null
        }
        this.render()
      })
    this.recordingBeginSessionId = sessionId
    this.recordingBeginOperation = operation
    return operation
  }
}
