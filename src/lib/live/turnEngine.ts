import * as C from "@/lib/config/constants";
import { forceCloseBeforeCapMs } from "@/lib/config/sessionConfig";
import type {
  AnswerStatus,
  Baseline,
  Directive,
  EndReason,
  IntegrityTelemetry,
  MetricState,
  SessionEvent,
  SessionMedia,
  SessionPublic,
  StrategistInput,
  VisionDeduction,
} from "@/types/interview";
import type { LiveStage } from "@/stores/liveStore";
import { createLiveStore } from "@/stores/liveStore";
import { send } from "@/lib/utils/client";
import { AudioEngine } from "@/lib/audio/engine";
import { PlaybackBus } from "@/lib/audio/playback";
import { mixedRecordingStream } from "@/lib/audio/mixer";
import { writePitchTrack } from "@/lib/audio/pitch";
import {
  VisionAggregator,
  computeBaseline,
  summarizeVision,
} from "@/lib/vision/aggregator";
import { EventDetector, makeEvent, perTurnEvents } from "@/lib/vision/events";
import {
  captureCompressedFreezeFrame,
  VisionDeductionTracker,
} from "@/lib/vision/deductions";
import { preloadVision, VisionEngine } from "@/lib/vision/engine";
import { writeLandmarkLog } from "@/lib/vision/landmarkLog";
import { FacePresence, integrityOnly } from "@/lib/vision/integrity";
import { MicRecorder } from "@/lib/recording/micRecorder";
import {
  ChunkedAudioRecorder,
  DEFAULT_AUDIO_CHUNK_MS,
} from "@/lib/recording/chunkedAudio";
import { SegmentRecorder } from "@/lib/recording/segmentRecorder";
import { SEGMENTS_PER_CAPTURE } from "@/lib/recording/captures";
import { SnapshotRing } from "@/lib/recording/snapshotRing";
import { gzip, patchMedia, uploader } from "@/lib/recording/uploader";
import { captureConstraints, mediaSession } from "./mediaSession";
import {
  REPEAT_QUESTION,
  type InterviewerClient,
  type LiveEvent,
} from "./directives";

type ActiveTurn = {
  directive: Directive;
  askStartMs: number | null;
  askEndMs: number | null;
  answerStartMs: number | null;
  speechMsAccum: number;
  lastSpeechEndMs: number | null;
  transcript: string;
  aiText: string;
  submitted: boolean;
  toolId: string | null;
  start: number;
  speechAt: number | null;
  lastOutputAt: number;
  complete: boolean;
  relayed: boolean;
  retry: number;
};
type TranscriptItem = {
  speaker: "ai" | "candidate";
  text: string;
  startMs: number;
  endMs: number;
  turnIdx: number;
};
type PendingEnd = {
  endReason: EndReason;
  durationMs: number;
  baseline: Baseline | null;
  media: SessionMedia;
  visionDeductions?: VisionDeduction[];
  integrityTelemetry?: IntegrityTelemetry;
};
export const pendingEndKey = (id: string) => "skill-mirror:end:" + id;
const stageCode: Partial<Record<LiveStage, MetricState>> = {
  AI_SPEAKING: "A",
  LISTENING: "L",
  EVALUATING: "E",
  PRESENTING: "P",
  PREP: "R",
};
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const observationSeverity: Record<string, number> = {
  second_person: 0.9,
  phone_use: 0.8,
  reading_notes: 0.8,
  left_frame: 0.6,
  confident_gesture: 0.5,
  looking_off_screen: 0.4,
  nervous_gesture: 0.4,
  other: 0.4,
};

export class TurnEngine {
  readonly store = createLiveStore();
  private turn: ActiveTurn | null = null;
  private client: InterviewerClient | null = null;
  private audio: AudioEngine | null = null;
  private playback: PlaybackBus | null = null;
  private vision: VisionEngine | null = null;
  private videoRecorder: SegmentRecorder | null = null;
  private micRecorder: MicRecorder | null = null;
  private chunkedAudio: ChunkedAudioRecorder | null = null;
  private mix: Awaited<ReturnType<typeof mixedRecordingStream>> | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private perfZero: number | null = null;
  private epochZero = 0;
  private captureIndex = 0;
  private readonly captureId = crypto.randomUUID();
  private startAbort?: AbortController;
  private readonly aggregate = new VisionAggregator();
  private readonly presence = new FacePresence();
  private readonly detector = new EventDetector((event) =>
    this.addEvent(event),
  );
  private readonly deductions = new VisionDeductionTracker({
    callbacks: {
      onThresholdReached: ({ id }) => {
        if (this.integrityOnlyMode) return;
        const video = mediaSession.video;
        if (!video) return;
        void (async () => {
          const jpeg = await captureCompressedFreezeFrame(
            video,
            C.DEDUCTION_JPEG_QUALITY,
          );
          if (!jpeg) return;
          const path = `${this.data.session.id}/snapshots/${id}.jpg`;
          this.deductions.attachSnapshot(id, path);
          try {
            uploader.push({
              sessionId: this.sid,
              kind: "snapshot",
              eventId: id,
              blob: jpeg,
              commit: (uploadedPath) => {
                this.deductions.attachSnapshot(id, uploadedPath);
              },
            });
          } catch {
            /* Snapshot upload is best-effort */
          }
        })();
      },
    },
  });
  private readonly snapshots = new SnapshotRing();
  private readonly pending = new Map<string, SessionEvent>();
  private transcripts: TranscriptItem[] = [];
  private readonly events = new Map<string, SessionEvent>();
  private readonly snapped = new Set<string>();
  private telemetry: Promise<unknown> | null = null;
  private media: SessionMedia = {};
  private calibrationWindow: { start: number | null; end: number } | null =
    null;
  private lastJPEG = 0;
  private lastUpload = 0;
  private lastTelemetry = 0;
  private lastTracking = 0;
  private lastFaceSeen = 0;
  private readonly audioRing: Int16Array[] = [];
  private resumeHandle?: string;
  private reconnecting = false;
  private reconnectStage: LiveStage | null = null;
  private queuedDirective?: Directive;
  private closing = false;
  private hardClose = false;
  private presentation: {
    start: number | null;
    interruptStart: number | null;
    pausedMs: number;
    sent: boolean;
  } = { start: null, interruptStart: null, pausedMs: 0, sent: false };
  private hidden: number | null = null;
  private blur: number | null = null;
  private hiddenSpan: { start: number; end: number } | null = null;
  private readonly integrityTelemetry: IntegrityTelemetry = {
    tabSwitchTimestamps: [],
    focusLossCount: 0,
    totalHiddenMs: 0,
    pasteCount: 0,
    events: [],
    turnLatencies: [],
  };
  private lastIntegrityTs = 0;
  private monotonicIntegrityTime() {
    const t = Math.max(0, this.clock());
    this.lastIntegrityTs = Math.max(this.lastIntegrityTs, t);
    return this.lastIntegrityTs;
  }
  private deviceAt: number | null = null;
  private disconnectedTrack: MediaStreamTrack | null = null;

  constructor(
    private readonly data: SessionPublic,
    private readonly onFinish: (end: PendingEnd) => void,
    private readonly onError: (error: unknown) => void,
  ) {}
  get stage() {
    return this.store.getState().stage;
  }
  private get sid() {
    return this.data.session.id;
  }
  private get integrityOnlyMode() {
    return !this.data.config.collectDelivery;
  }
  private get base() {
    return "/api/sessions/" + this.sid;
  }
  private setStage(stage: LiveStage) {
    this.store.setState({ stage });
  }
  readonly clock = () =>
    this.perfZero === null
      ? -1
      : Math.max(0, Math.round(performance.now() - this.perfZero));
  private async createClient() {
    const mode = this.data.session.aiMode;
    let client: InterviewerClient;
    const listener = (event: LiveEvent) => {
      if (client === this.client) this.handle(event);
    };
    if (mode === "mock") {
      const { MockInterviewerClient } = await import("./mockClient");
      client = new MockInterviewerClient(listener);
    } else if (mode === "pipeline") {
      const { PipelineInterviewerClient } = await import("./pipelineClient");
      client = new PipelineInterviewerClient(
        listener,
        this.data.config.voiceName,
        this.playback!,
        () => this.audio?.vad.speaking ?? false,
      );
    } else {
      const { LiveInterviewerClient } = await import("./liveClient");
      client = new LiveInterviewerClient(listener);
    }
    return client;
  }
  async start() {
    if (this.startAbort && !this.startAbort.signal.aborted) return;
    this.closing = false;
    const signal = (this.startAbort = new AbortController()).signal;
    try {
      this.setStage("CONNECTING");
      const playback = (this.playback = new PlaybackBus());
      await playback.context.resume();
      signal.throwIfAborted();
      const { stream, video } = await mediaSession.open();
      signal.throwIfAborted();
      mediaSession.calibration =
        this.data.session.calibration ?? mediaSession.calibration;
      this.mix = await mixedRecordingStream(stream, playback);
      signal.throwIfAborted();
      const calibration = mediaSession.calibration;
      this.audio = new AudioEngine({
        now: this.clock,
        noiseFloor: calibration.audio.noiseFloorDb,
        measureDelivery: !this.integrityOnlyMode,
        echo: () =>
          calibration.echoSafe &&
          (this.playback?.playing || this.stage === "AI_SPEAKING"),
        onFrame: (frame) => {
          if (this.closing) return;
          if (this.reconnecting && this.stage === "RECONNECTING") {
            this.audioRing.push(frame);
            while (this.audioRing.length > 3000 / C.LIVE_AUDIO_CHUNK_MS)
              this.audioRing.shift();
          } else this.client?.sendAudio(frame);
        },
        onMetric: (item) => this.aggregate.addAudio(item),
        onSpeech: (speech) => {
          if (
            !this.turn ||
            (this.stage !== "LISTENING" && this.stage !== "PRESENTING")
          )
            return;
          if ("endMs" in speech) {
            this.turn.speechMsAccum += speech.endMs - speech.startMs;
            this.turn.lastSpeechEndMs = speech.endMs;
          } else {
            this.turn.answerStartMs ??= speech.startMs;
            if (this.stage === "PRESENTING")
              this.presentation.start = Math.min(
                this.presentation.start ?? Infinity,
                speech.startMs,
              );
          }
        },
      });
      await this.audio.start(stream);
      signal.throwIfAborted();
      if (!mediaSession.mockCalibration) {
        try {
          const { models, tier } = await preloadVision();
          signal.throwIfAborted();
          this.vision = new VisionEngine(video, models, tier, {
            onFaceCount: this.integrityOnlyMode
              ? (count, time) => {
                  if (time < 0) return;
                  this.presence.add(time, count);
                  const turn = this.turn?.directive.turnIdx ?? null;
                  this.detector.observe(
                    "face_missing",
                    count === 0,
                    time,
                    turn,
                  );
                  this.detector.observe(
                    "multiple_faces",
                    count > 1,
                    time,
                    turn,
                  );
                }
              : undefined,
            calibration: () => mediaSession.calibration,
            clock: this.clock,
            targetFps: C.LIVE_VISION_FPS_TARGET,
            context: () => ({
              state: stageCode[this.stage] ?? "X",
              turnIdx: this.turn?.directive.turnIdx ?? null,
            }),
            onFrame: (frame) => {
              if (frame.tMs >= 0) {
                this.aggregate.addFrame(frame);
                this.detector.update(frame);
                if (!this.integrityOnlyMode) {
                  this.deductions.update(frame);
                }
              }
            },
            onTier: (tier) => {
              if (this.clock() >= 0)
                this.addEvent(
                  makeEvent(
                    "nonverbal",
                    "vision_tier_change",
                    this.clock(),
                    this.clock(),
                    0,
                    this.turn?.directive.turnIdx ?? null,
                    { tier },
                  ),
                );
            },
          });
          this.vision.start();
        } catch {
          if (this.data.session.aiMode !== "mock")
            throw new Error(
              "Vision models could not start. Return to setup and try again.",
            );
        }
      }
      const client = (this.client = await this.createClient());
      signal.throwIfAborted();
      await client.connect(this.sid);
      signal.throwIfAborted();
      const t0EpochMs = Date.now();
      const result = await send<{
        directive: Directive;
        t0EpochMs?: number;
        captureIndex?: number;
      }>(
        this.base + "/start",
        "POST",
        { t0EpochMs, captureId: this.captureId },
        signal,
      );
      signal.throwIfAborted();
      this.captureIndex = result.captureIndex ?? 0;
      this.epochZero = result.t0EpochMs ?? t0EpochMs;
      this.perfZero =
        performance.now() - Math.max(0, Date.now() - this.epochZero);
      this.videoRecorder = new SegmentRecorder(
        this.mix.stream,
        this.clock,
        ({ index, startMs, endMs, blob }) => {
          if (!blob.size) return;
          uploader.push({
            sessionId: this.sid,
            kind: "video_segment",
            captureIndex: this.captureIndex,
            index,
            blob,
            commit: async (path, bytes) => {
              const segment = {
                index,
                path,
                startMs,
                endMs,
                bytes,
                uploaded: true,
              };
              await patchMedia(
                this.sid,
                { videoSegments: [segment] },
                this.captureIndex,
              );
            },
          });
        },
        this.captureIndex * SEGMENTS_PER_CAPTURE,
      );
      this.micRecorder = new MicRecorder(this.mix.microphone, this.clock);
      this.chunkedAudio = new ChunkedAudioRecorder(
        this.mix.microphone,
        this.clock,
        (chunk) => {
          uploader.push({
            sessionId: this.sid,
            kind: "audio_chunk",
            captureIndex: this.captureIndex,
            index: chunk.chunkIndex,
            blob: chunk.blob,
            commit: async (path, bytes) => {
              await send(this.base + "/audio-chunks", "POST", {
                chunkIndex: chunk.chunkIndex,
                storagePath: path,
                startMs: chunk.startMs,
                endMs: chunk.endMs,
                durationMs: chunk.durationMs,
                bytes,
                turnIdx: chunk.turnIdx,
                status: "uploaded",
                captureIndex: this.captureIndex,
              });
            },
          });
        },
        DEFAULT_AUDIO_CHUNK_MS,
      );
      this.videoRecorder.start();
      this.micRecorder.start();
      this.chunkedAudio.start();
      playback.onEmpty = () => this.speechComplete();
      this.installListeners();
      for (const track of stream.getTracks()) this.watchTrack(track);
      this.timer = setInterval(this.tick, 80);
      this.deliver(result.directive);
    } catch (error) {
      const cancelled = signal.aborted;
      this.dispose(!cancelled);
      if (!cancelled) this.onError(error);
    }
  }
  private deliver(
    directive: Directive,
    toolId: string | null = null,
    retry = 0,
  ) {
    const previous = this.turn;
    const interrupt = directive.mode === "presentation_interrupt";
    const start = this.clock();
    this.chunkedAudio?.setTurnIdx(directive.turnIdx);
    this.turn = {
      directive,
      askStartMs: interrupt ? (previous?.askStartMs ?? null) : null,
      askEndMs: interrupt ? (previous?.askEndMs ?? null) : null,
      answerStartMs: interrupt ? (previous?.answerStartMs ?? null) : null,
      transcript: interrupt ? (previous?.transcript ?? "") : "",
      speechMsAccum: interrupt ? (previous?.speechMsAccum ?? 0) : 0,
      lastSpeechEndMs: interrupt ? (previous?.lastSpeechEndMs ?? null) : null,
      aiText: "",
      submitted: false,
      toolId: null,
      start,
      speechAt: null,
      lastOutputAt: start,
      complete: false,
      relayed: false,
      retry,
    };
    if (directive.mode === "presentation_prompt")
      this.presentation = {
        start: null,
        interruptStart: null,
        pausedMs: 0,
        sent: false,
      };
    this.store.setState({
      directive,
      scenario: directive.presentation ?? this.store.getState().scenario,
      caption: "",
      speechUnavailable: false,
      transcript: this.turn.transcript,
      phaseElapsed: 0,
    });
    if (this.playback) this.playback.gate = true;
    this.setStage("AI_SPEAKING");
    this.client?.deliverDirective(directive, toolId);
  }
  private handle(event: LiveEvent) {
    const turn = this.turn;
    if (this.closing) return;
    if (event.type === "resumptionHandle") {
      this.resumeHandle = event.handle;
      return;
    }
    if (event.type === "goAway") {
      void this.reconnect(true);
      return;
    }
    if (
      ((event.type === "closed" && !event.intentional) ||
        event.type === "error") &&
      this.data.session.aiMode === "live" &&
      this.perfZero !== null
    ) {
      void this.reconnect(false);
      return;
    }
    if (!turn) return;
    if (event.type === "speechUnavailable") {
      this.store.setState({ speechUnavailable: true });
      return;
    }
    if (event.type === "speechStarted" || event.type === "audioChunk") {
      if (this.playback?.gate === false) return;
      if (this.stage === "LISTENING") turn.complete = false;
      this.store.setState({ speechUnavailable: false });
      turn.speechAt ??= this.clock();
      if (this.stage === "AI_SPEAKING") {
        turn.lastOutputAt = this.clock();
        turn.speechAt ??= turn.lastOutputAt;
        if (turn.directive.mode !== "presentation_interrupt")
          turn.askStartMs ??= turn.speechAt;
      }
      turn.relayed = true;
      if (event.type === "audioChunk") this.playback?.play(event.audio);
    } else if (event.type === "modelTurnComplete") {
      if (this.stage === "LISTENING") {
        this.saveInterviewerSpeech(turn);
        return;
      }
      if (this.stage === "AI_SPEAKING" && !turn.relayed) return;
      turn.complete = true;
      this.speechComplete();
    } else if (event.type === "toolCallCancelled") {
      if (turn.toolId && event.ids.includes(turn.toolId)) turn.toolId = null;
    } else if (event.type === "interrupted" && this.stage === "LISTENING") {
      this.saveInterviewerSpeech(turn);
      this.playback?.clear();
    } else if (event.type === "interrupted" && this.stage === "AI_SPEAKING") {
      this.playback?.clear();
      turn.relayed = true;
      turn.complete = true;
      this.speechComplete();
      if (this.store.getState().stage === "LISTENING")
        turn.answerStartMs ??= this.clock();
    } else if (
      event.type === "outputTranscript" &&
      this.playback?.gate !== false
    ) {
      if (this.stage === "AI_SPEAKING") turn.lastOutputAt = this.clock();
      turn.speechAt ??= this.clock();
      turn.aiText = event.replace ? event.text : turn.aiText + event.text;
      this.store.setState({ caption: turn.aiText.slice(-140) });
    } else if (
      event.type === "inputTranscript" &&
      (this.stage === "LISTENING" || this.stage === "PRESENTING")
    ) {
      turn.transcript = (
        event.replace ? event.text : turn.transcript + event.text
      ).slice(0, 12000);
      this.store.setState({ transcript: turn.transcript });
    } else if (event.type === "toolCall") {
      if (event.name === "flag_observation") {
        this.client?.respond?.(event.id, event.name, { ok: true });
        const kind = String(event.args.type ?? "other");
        if (!Object.hasOwn(observationSeverity, kind)) return;
        this.addEvent(
          makeEvent(
            kind === "confident_gesture" ? "positive" : "live_vision",
            kind,
            this.clock() - 1500,
            this.clock(),
            observationSeverity[kind],
            turn.directive.turnIdx,
            { description: String(event.args.description ?? "").slice(0, 120) },
          ),
        );
      } else if (event.name === "next_step") {
        const reason = event.args.reason;
        if (
          turn.submitted ||
          this.stage !== "LISTENING" ||
          (turn.directive.mode === "candidate_questions" &&
            reason !== "no_more_questions")
        ) {
          this.client?.respond?.(event.id, event.name, { ignored: true });
        } else {
          turn.toolId = event.id;
          void this.submit(
            "answer_end",
            reason === "skip_requested" ? "skipped" : "complete",
            undefined,
            true,
          );
        }
      }
    }
  }
  private saveInterviewerSpeech(turn: ActiveTurn) {
    if (turn.aiText.trim())
      this.transcripts.push({
        speaker: "ai",
        text: turn.aiText.slice(0, 12000),
        startMs: turn.speechAt ?? turn.start,
        endMs: this.clock(),
        turnIdx: turn.directive.turnIdx,
      });
    turn.aiText = "";
    turn.speechAt = null;
  }
  private speechComplete() {
    const turn = this.turn;
    if (
      turn &&
      this.stage === "LISTENING" &&
      turn.complete &&
      !this.playback?.playing
    ) {
      this.saveInterviewerSpeech(turn);
      return;
    }
    if (
      this.stage !== "AI_SPEAKING" ||
      !turn ||
      !turn.complete ||
      this.playback?.playing
    )
      return;
    const time = this.clock(),
      mode = turn.directive.mode;
    this.saveInterviewerSpeech(turn);
    if (mode !== "presentation_interrupt") {
      turn.askStartMs ??= time;
      turn.askEndMs = time;
    }
    if (mode === "close") {
      this.setStage("CLOSING");
      void sleep(800).then(() => this.finish("completed"));
    } else if (mode === "presentation_prompt") {
      this.setStage("PREP");
      if (this.playback) this.playback.gate = false;
    } else if (
      mode === "presentation_begin" ||
      mode === "presentation_interrupt"
    ) {
      if (
        mode === "presentation_interrupt" &&
        this.presentation.interruptStart !== null
      ) {
        this.presentation.pausedMs += time - this.presentation.interruptStart;
        this.presentation.interruptStart = null;
      } else this.presentation.start = time + 3000;
      this.setStage("PRESENTING");
      if (this.playback) this.playback.gate = false;
    } else this.setStage("LISTENING");
    if (this.hardClose && mode !== "close")
      void this.submit("force_close", "time_cap");
  }
  done(simulated?: string) {
    if (this.stage === "LISTENING")
      void this.submit("answer_end", "complete", simulated);
    if (this.stage === "PRESENTING")
      void this.submit("presentation_end", "complete", simulated);
  }
  repeat() {
    if (this.stage === "LISTENING") this.client?.sendText(REPEAT_QUESTION);
  }
  retrySpeech() {
    if (!this.turn || !this.store.getState().speechUnavailable) return;
    if (this.stage === "AI_SPEAKING") this.deliver(this.turn.directive);
    else this.repeat();
  }

  private async submit(
    event: StrategistInput["event"],
    status: AnswerStatus,
    simulated?: string,
    preferSpeechEnd = false,
  ) {
    const turn = this.turn;
    if (!turn || turn.submitted || this.closing) return;
    turn.submitted = true;
    this.saveInterviewerSpeech(turn);
    const at = this.clock();
    this.setStage("EVALUATING");
    if (event === "presentation_interrupt")
      this.presentation.interruptStart = at;
    const finishAnswer =
      event !== "presentation_prep_done" && event !== "presentation_interrupt";
    let transcript = (simulated?.trim() || turn.transcript).slice(0, 12000);
    if (finishAnswer && this.client?.transcribe) {
      try {
        transcript = (await this.client.transcribe()).slice(0, 12000);
      } catch {
        /* Use available transcript. */
      }
    }
    if (simulated?.trim()) turn.answerStartMs ??= turn.askEndMs ?? at;
    const askEndMs = turn.askEndMs ?? at;
    const answerEndMs = preferSpeechEnd
      ? Math.max(askEndMs, turn.lastSpeechEndMs ?? at)
      : at;
    const start = turn.answerStartMs ?? askEndMs;
    const vision = this.integrityOnlyMode
      ? null
      : summarizeVision(
          this.aggregate.seconds(start, answerEndMs),
          [...this.events.values()],
          start,
          answerEndMs,
        );
    const voice = this.integrityOnlyMode
      ? null
      : (this.audio?.summary(
          turn.answerStartMs,
          answerEndMs,
          askEndMs,
          transcript,
        ) ?? null);
    if (finishAnswer && turn.directive.turnIdx === 0)
      this.calibrationWindow = { start: turn.answerStartMs, end: answerEndMs };
    if (finishAnswer && vision) {
      const baseline = computeBaseline(
        this.aggregate.seconds(),
        [...this.events.values()],
        mediaSession.calibration,
        this.calibrationWindow?.start ?? null,
        this.calibrationWindow?.end ?? null,
      );
      for (const item of perTurnEvents(
        vision,
        baseline.fields,
        start,
        answerEndMs,
        turn.directive.turnIdx,
      ))
        this.addEvent(item);
    }
    const payload: StrategistInput = {
      event,
      answerStatus: status,
      directiveSeq: turn.directive.seq,
      turnIdx: turn.directive.turnIdx,
      transcript,
      elapsedMs: at,
      timings: {
        askStartMs: turn.askStartMs ?? askEndMs,
        askEndMs,
        answerStartMs: turn.answerStartMs,
        answerEndMs,
      },
      metrics: {
        vision: this.integrityOnlyMode
          ? this.presence.between(start, answerEndMs)
          : vision,
        voice,
      },
    };
    if (finishAnswer && transcript.trim())
      this.transcripts.push({
        speaker: "candidate",
        text: transcript,
        startMs: start,
        endMs: answerEndMs,
        turnIdx: turn.directive.turnIdx,
      });
    for (let attempt = 0; attempt < 5 && !this.closing; attempt++) {
      try {
        const { directive } = await send<{ directive: Directive }>(
          this.base + "/strategist",
          "POST",
          payload,
          AbortSignal.timeout(8000),
        );
        if (this.closing) return;
        if (this.stage === "RECONNECTING") this.queuedDirective = directive;
        else this.deliver(directive, turn.toolId);
        return;
      } catch {
        if (attempt === 1)
          this.client?.deliverDirective(
            { ...turn.directive, sayText: "Sorry, give me just a moment." },
            null,
          );
        if (attempt >= 1) await sleep(3000);
      }
    }
    if (!this.closing) await this.finish("connection_lost");
  }
  private tick = () => {
    const time = this.clock(),
      stage = this.stage,
      turn = this.turn;
    if (time < 0 || this.closing) return;
    this.store.setState({ elapsed: time, orb: this.playback?.rms ?? 0 });
    const cap = this.data.config.hardCapMs;
    if (time >= cap) {
      void this.finish("hard_cap");
      return;
    }
    if (this.deviceAt !== null) {
      if (time - this.deviceAt >= 60000) void this.finish("connection_lost");
      return;
    }
    if (!this.hardClose && time >= cap - forceCloseBeforeCapMs(cap)) {
      this.hardClose = true;
      if (["LISTENING", "PREP", "PRESENTING"].includes(stage))
        void this.submit("force_close", "time_cap");
    }
    if (
      turn &&
      stage === "AI_SPEAKING" &&
      this.data.session.aiMode !== "pipeline" &&
      !turn.complete &&
      !this.playback?.playing &&
      time - turn.lastOutputAt >= 6000
    ) {
      if (!turn.retry) {
        this.deliver(turn.directive, null, 1);
      } else {
        turn.askStartMs ??= time;
        turn.relayed = true;
        turn.complete = true;
        this.speechComplete();
      }
    }
    if (
      turn?.askEndMs != null &&
      time - turn.askEndMs > 3000 &&
      !this.playback?.playing &&
      stage !== "AI_SPEAKING" &&
      this.store.getState().caption
    )
      this.store.setState({ caption: "" });
    if (
      turn &&
      stage === "LISTENING" &&
      !this.store.getState().speechUnavailable
    ) {
      const { askEndMs, answerStartMs, lastSpeechEndMs } = turn;
      const candidateQuestions = turn.directive.mode === "candidate_questions";
      const deadlineStart = candidateQuestions ? askEndMs : answerStartMs;
      const silence =
        this.data.session.aiMode === "pipeline"
          ? C.PIPELINE_END_SILENCE_MS
          : C.GUARD_SILENCE_MS;
      if (
        deadlineStart !== null &&
        time - deadlineStart >= turn.directive.maxAnswerMs
      )
        void this.submit("answer_end", "time_cap");
      else if (
        !candidateQuestions &&
        !this.audio?.vad.speaking &&
        !this.playback?.playing &&
        turn.speechMsAccum >= 2000 &&
        lastSpeechEndMs !== null &&
        time - lastSpeechEndMs >= silence
      )
        void this.submit("answer_end", "complete", undefined, true);
      else if (
        !candidateQuestions &&
        answerStartMs === null &&
        askEndMs !== null &&
        time - askEndMs >= C.NO_RESPONSE_MS
      )
        void this.submit("answer_end", "no_response");
    }
    if (turn && (stage === "PREP" || stage === "PRESENTING")) {
      const presentation = this.data.config.presentation;
      const phaseElapsed =
        stage === "PREP"
          ? time - (turn.askEndMs ?? time)
          : Math.max(
              0,
              time -
                (this.presentation.start ?? time) -
                this.presentation.pausedMs,
            );
      this.store.setState({ phaseElapsed });
      if (stage === "PREP" && phaseElapsed >= presentation.prepMs)
        void this.submit("presentation_prep_done", "complete");
      if (stage === "PRESENTING" && phaseElapsed >= presentation.talkMs)
        void this.submit("presentation_end", "time_cap");
      else if (
        stage === "PRESENTING" &&
        presentation.interruptAtMs !== null &&
        phaseElapsed >= presentation.interruptAtMs &&
        !this.presentation.sent
      ) {
        this.presentation.sent = true;
        this.addEvent(
          makeEvent(
            "positive",
            "presentation_interrupt",
            time,
            time,
            0,
            turn.directive.turnIdx,
          ),
        );
        void this.submit("presentation_interrupt", "interrupted_presentation");
      }
    }
    if (
      time - this.lastJPEG >= 1000 / C.LIVE_VIDEO_FPS &&
      stage !== "RECONNECTING"
    ) {
      this.lastJPEG = time;
      this.jpeg(time);
    }
    if (time - this.lastTelemetry >= 10000) {
      this.lastTelemetry = time;
      void this.flushTelemetry();
    }
    if (time - this.lastUpload >= C.PERIODIC_UPLOAD_MS) {
      this.lastUpload = time;
      void this.archive(false);
    }
    if (time - this.lastTracking >= 500) {
      this.lastTracking = time;
      this.track(time);
    }
  };

  private track(time: number) {
    if (mediaSession.mockCalibration) {
      this.store.setState({ tracking: "green" });
      return;
    }
    if (this.integrityOnlyMode) {
      const { faceVisiblePct, multiFacePct } = this.presence.between(
        time - 2000,
        time,
      );
      this.store.setState({
        tracking: !faceVisiblePct || multiFacePct ? "red" : "green",
      });
      return;
    }
    const face = this.vision?.face?.value;
    if (face?.count === 1) this.lastFaceSeen = time;
    const metrics = summarizeVision(
      this.aggregate.seconds(Math.max(0, time - 2000), time),
      [],
      Math.max(0, time - 2000),
      time,
    );
    const red = (face?.count ?? 0) >= 2 || time - this.lastFaceSeen >= 2000;
    const green =
      face?.count === 1 &&
      (metrics.faceVisiblePct ?? 0) >= 0.8 &&
      this.vision?.pose?.value.valid &&
      !(this.vision.luma !== null && this.vision.luma < 70);
    this.store.setState({ tracking: red ? "red" : green ? "green" : "amber" });
  }
  private canvas: HTMLCanvasElement | null = null;
  private jpeg(time: number) {
    const video = mediaSession.video;
    if (!video?.videoWidth) return;
    const { width, height, quality } = C.LIVE_VIDEO_SIZE;
    const canvas = (this.canvas ??= Object.assign(
      document.createElement("canvas"),
      { width, height },
    ));
    canvas.getContext("2d")?.drawImage(video, 0, 0, width, height);
    const data = canvas.toDataURL("image/jpeg", quality);
    this.client?.sendFrame(data.slice(data.indexOf(",") + 1));
    if (this.integrityOnlyMode) return;
    canvas.toBlob(
      (blob) => {
        if (blob) this.snapshots.push(time, blob);
      },
      "image/jpeg",
      quality,
    );
  }
  private addEvent(event: SessionEvent) {
    if (this.integrityOnlyMode) {
      if (!integrityOnly(event)) return;
      event.data = {};
    }
    this.events.set(event.id, event);
    this.pending.set(event.id, { ...event });
    this.store.setState({ count: this.events.size });
    if (this.integrityOnlyMode) return;
    if (
      this.data.config.kind !== "practice" &&
      event.type === "presentation_interrupt"
    )
      return;
    if (
      this.snapped.size >= C.MAX_SNAPSHOTS ||
      this.snapped.has(event.id) ||
      (event.severity < 0.4 &&
        event.category !== "positive" &&
        event.category !== "live_vision")
    )
      return;
    const blob = this.snapshots.nearest((event.startMs + event.endMs) / 2);
    if (!blob) return;
    this.snapped.add(event.id);
    uploader.push({
      sessionId: this.sid,
      kind: "snapshot",
      eventId: event.id,
      blob,
      commit: async (path) => {
        event.snapshotPath = path;
        this.pending.set(event.id, { ...event });
        await this.flushTelemetry();
      },
    });
  }
  private async flushTelemetry(): Promise<void> {
    if (this.telemetry) {
      await this.telemetry;
      if (this.pending.size || this.transcripts.length)
        return this.flushTelemetry();
      return;
    }
    const batch = [...this.pending.values()].slice(0, 500);
    for (const item of batch) this.pending.delete(item.id);
    const transcripts = this.transcripts.splice(0, 200);
    this.telemetry = send(this.base + "/telemetry", "POST", {
      events: batch,
      transcripts,
    })
      .catch(() => {
        for (const item of batch)
          if (!this.pending.has(item.id)) this.pending.set(item.id, item);
        this.transcripts.unshift(...transcripts);
      })
      .finally(() => {
        this.telemetry = null;
      });
    await this.telemetry;
  }
  private async archive(final: boolean, mic?: Blob) {
    const now = this.clock();
    const put = (
      kind: "mic_audio" | "timeline" | "landmarks" | "pitch",
      blob: Blob,
    ) => {
      uploader.push({
        sessionId: this.sid,
        kind,
        captureIndex: this.captureIndex,
        blob,
        commit: async (path, bytes) => {
          const key = kind === "mic_audio" ? "micAudio" : kind;
          const file =
            kind === "mic_audio"
              ? {
                  path,
                  bytes,
                  durationMs: now,
                  startOffsetMs: this.micRecorder?.startOffsetMs ?? 0,
                }
              : { path, bytes };
          await patchMedia(this.sid, { [key]: file }, this.captureIndex);
        },
      });
    };
    const raw = mic ?? this.micRecorder?.blob();
    if (raw?.size) put("mic_audio", raw);
    if (this.integrityOnlyMode) return;
    const timeline = {
      version: 1,
      t0EpochMs: this.epochZero,
      visionTier:
        this.vision?.tier ?? mediaSession.calibration.device.visionTier,
      calibration: mediaSession.calibration,
      seconds: this.aggregate.seconds(),
    };
    put("timeline", await gzip(new Blob([JSON.stringify(timeline)])));
    if (
      final ||
      this.vision?.landmarks.length ||
      this.audio?.pitch.frames.length
    ) {
      put(
        "landmarks",
        await gzip(new Blob([writeLandmarkLog(this.vision?.landmarks ?? [])])),
      );
      put(
        "pitch",
        await gzip(new Blob([writePitchTrack(this.audio?.pitch.frames ?? [])])),
      );
    }
  }
  private handleHidden = () => {
    const time = this.monotonicIntegrityTime();
    if (document.hidden) {
      this.hidden = time;
      this.blur = null;
      this.integrityTelemetry.tabSwitchTimestamps.push(time);
      this.integrityTelemetry.events.push({
        type: "visibility_hidden",
        tMs: time,
      });
    } else if (this.hidden !== null) {
      const durationMs = Math.max(0, time - this.hidden);
      this.hiddenSpan = { start: this.hidden, end: time };
      this.integrityTelemetry.totalHiddenMs += durationMs;
      this.integrityTelemetry.events.push({
        type: "visibility_visible",
        tMs: time,
        durationMs,
      });
      this.addEvent(
        makeEvent(
          "integrity",
          "tab_hidden",
          this.hidden,
          time,
          Math.min(1, durationMs / 30000),
          this.turn?.directive.turnIdx ?? null,
        ),
      );
      this.hidden = null;
    }
  };
  private handleBlur = () => {
    if (!document.hidden) {
      const time = this.monotonicIntegrityTime();
      this.blur = time;
      this.integrityTelemetry.focusLossCount++;
      this.integrityTelemetry.events.push({
        type: "window_blur",
        tMs: time,
      });
    }
  };
  private handleFocus = () => {
    if (this.blur === null) return;
    const start = this.blur,
      end = this.monotonicIntegrityTime();
    this.blur = null;
    this.integrityTelemetry.events.push({
      type: "window_focus",
      tMs: end,
      durationMs: Math.max(0, end - start),
    });
    if (
      this.hidden !== null ||
      (this.hiddenSpan &&
        start < this.hiddenSpan.end &&
        end > this.hiddenSpan.start)
    )
      return;
    this.addEvent(
      makeEvent(
        "integrity",
        "window_blur",
        start,
        end,
        Math.min(1, (end - start) / 30000),
        this.turn?.directive.turnIdx ?? null,
      ),
    );
  };
  private handlePaste = () => {
    const time = this.monotonicIntegrityTime();
    this.integrityTelemetry.pasteCount++;
    this.integrityTelemetry.events.push({
      type: "paste",
      tMs: time,
    });
  };
  private preventLeave = (event: BeforeUnloadEvent) => {
    if (!this.closing && this.perfZero !== null) {
      event.preventDefault();
      event.returnValue = "";
    }
  };
  private installListeners() {
    document.addEventListener("visibilitychange", this.handleHidden);
    window.addEventListener("blur", this.handleBlur);
    window.addEventListener("focus", this.handleFocus);
    window.addEventListener("paste", this.handlePaste);
    window.addEventListener("beforeunload", this.preventLeave);
  }
  private pauseForReconnect() {
    if (this.reconnectStage !== null) return;
    this.reconnectStage = this.stage;
    this.setStage("RECONNECTING");
  }
  private async reconnect(background: boolean) {
    if (this.closing) return;
    if (!background) this.pauseForReconnect();
    if (this.reconnecting) return;
    this.reconnecting = true;
    const old = this.client;
    for (const backoff of C.LIVE_RECONNECT_BACKOFF_MS) {
      if (this.reconnectStage !== null) await sleep(backoff);
      if (this.closing) return;
      try {
        const next = await this.createClient();
        await next.connect(this.sid, this.resumeHandle);
        if (this.closing) {
          next.close();
          return;
        }
        const pausedStage = this.reconnectStage;
        const stageAtSwitch = pausedStage ?? this.stage;
        const queued = this.queuedDirective;
        this.queuedDirective = undefined;
        this.reconnectStage = null;
        if (this.turn) this.turn.toolId = null;
        this.client = next;
        old?.close();
        this.reconnecting = false;
        if (queued) this.deliver(queued);
        else if (
          stageAtSwitch === "AI_SPEAKING" &&
          this.turn &&
          !this.turn.complete
        ) {
          this.playback?.clear();
          const { directive, speechAt } = this.turn;
          this.deliver(
            speechAt === null
              ? directive
              : {
                  ...directive,
                  sayText:
                    "Sorry, we had a brief connection issue. " +
                    directive.sayText,
                },
          );
        } else if (pausedStage !== null) {
          this.setStage(pausedStage);
          this.speechComplete();
        }
        if (pausedStage !== null) {
          for (const frame of this.audioRing.splice(0)) next.sendAudio(frame);
        }
        return;
      } catch {
        this.pauseForReconnect();
      }
    }
    this.reconnecting = false;
    await this.finish("connection_lost");
  }
  private watchTrack(track: MediaStreamTrack) {
    track.onended = () => {
      if (this.closing) return;
      if (track.kind === "audio") this.client?.sendAudioStreamEnd?.();
      this.deviceAt ??= this.clock();
      this.disconnectedTrack = track;
      this.store.setState({ deviceLost: true });
    };
  }
  async reconnectDevice() {
    const lost = this.disconnectedTrack;
    if (!lost) return;
    const current = mediaSession.stream;
    if (!current || !this.mix)
      throw new Error("The original media stream is unavailable.");
    const missing = current
      .getTracks()
      .filter((track) => track.readyState === "ended");
    const stream = await navigator.mediaDevices.getUserMedia({
      audio:
        missing.some((track) => track.kind === "audio") &&
        captureConstraints.audio,
      video:
        missing.some((track) => track.kind === "video") &&
        captureConstraints.video,
    });
    if (this.closing) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    for (const old of missing) {
      const track = stream.getTracks().find((track) => track.kind === old.kind);
      if (!track) throw new Error("No replacement device was found.");
      if (track.kind === "audio") {
        this.audio?.replaceMicrophone(track);
        this.mix.replaceMicrophone(track);
      } else {
        await this.videoRecorder?.stop();
        await this.mix.replaceCamera(track);
        this.videoRecorder?.start();
      }
      current.removeTrack(old);
      current.addTrack(track);
      this.watchTrack(track);
    }
    if (mediaSession.video) {
      mediaSession.video.srcObject = current;
      await mediaSession.video.play();
    }
    this.disconnectedTrack = null;
    this.deviceAt = null;
    this.store.setState({ deviceLost: false });
  }
  async finish(reason: EndReason) {
    if (this.closing) return;
    this.closing = true;
    this.setStage("CLOSING");
    const now = Math.max(0, this.clock());
    if (this.timer) clearInterval(this.timer);
    this.client?.close();
    this.vision?.stop();
    this.audio?.vad.finish();
    this.detector.finish(now);
    if (this.hidden !== null)
      this.addEvent(
        makeEvent(
          "integrity",
          "tab_hidden",
          this.hidden,
          now,
          Math.min(1, (now - this.hidden) / 30000),
          this.turn?.directive.turnIdx ?? null,
        ),
      );
    if (this.blur !== null) this.handleFocus();
    const baseline = this.integrityOnlyMode
      ? null
      : computeBaseline(
          this.aggregate.seconds(),
          [...this.events.values()],
          mediaSession.calibration,
          this.calibrationWindow?.start ?? null,
          this.calibrationWindow?.end ?? null,
        );
    try {
      const [, mic] = await Promise.all([
        this.videoRecorder?.stop(),
        this.micRecorder?.stop(),
        this.chunkedAudio?.stop(),
      ]);
      await this.archive(true, mic);
      await this.flushTelemetry();
    } catch (error) {
      this.onError(error);
    }
    this.media.snapshotsCount = this.snapped.size;
    const visionDeductions = this.integrityOnlyMode
      ? []
      : this.deductions.finish(now);
    this.setStage("ENDED");
    this.dispose(true);
    this.onFinish({
      endReason: reason,
      durationMs: now,
      baseline,
      media: this.media,
      visionDeductions,
      integrityTelemetry: this.integrityTelemetry,
    });
  }
  dispose(stopMedia = true) {
    this.closing = true;
    this.startAbort?.abort();
    void this.videoRecorder?.stop();
    void this.micRecorder?.stop();
    void this.chunkedAudio?.stop();
    if (this.timer) clearInterval(this.timer);
    this.client?.close();
    this.audio?.stop();
    this.vision?.stop();
    this.playback?.stop();
    this.mix?.close();
    document.removeEventListener("visibilitychange", this.handleHidden);
    window.removeEventListener("blur", this.handleBlur);
    window.removeEventListener("focus", this.handleFocus);
    window.removeEventListener("paste", this.handlePaste);
    window.removeEventListener("beforeunload", this.preventLeave);
    if (stopMedia) mediaSession.close();
  }
}
