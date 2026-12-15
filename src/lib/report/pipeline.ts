import { gunzipSync } from "node:zlib";
import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";
import {
  REPORT_LEASE_MS,
  RESCORE_TIMEOUT_MS,
  usesFastReasoning,
} from "@/lib/config/constants";
import { correctedCertificate } from "@/lib/cert/issue";
import type { Database } from "@/lib/db";
import {
  audioChunks,
  candidateCvs,
  certificates,
  competencyResults,
  events,
  interviewSessions,
  openings,
  profiles,
  reports,
  softSkillResults,
  transcriptSegments,
  turns,
  type SessionRow,
  type TurnRow,
} from "@/lib/db/schema";
import { authIdentity } from "@/lib/db/authSchema";
import { readObject, putObject, exists } from "@/lib/supabase/storage";
import { evaluateAnswer } from "@/lib/ai/evaluate";
import { attachment, geminiJSON, transcribeGemini } from "@/lib/ai/gemini";
import { whisper } from "@/lib/ai/groq";
import { cohortPercentileForSession } from "@/lib/hiring/cohort";
import { analyzeInterviewIntegrity } from "@/lib/integrity/engine";
import { sendReportReadyEmail } from "@/lib/notifications/email";
import { dispatchOpeningWebhooks } from "@/lib/webhooks/dispatch";
import { p7 } from "@/lib/ai/prompts/p7_tone";
import { p8 } from "@/lib/ai/prompts/p8_narrative";
import { narrativeSchema, toneSchema } from "@/lib/ai/schemas";
import { buildScores } from "@/lib/strategist/scoring";
import { basicItem } from "@/lib/strategist/state";
import { wordsIn, clamp } from "@/lib/utils/math";
import { computeBaseline } from "@/lib/vision/aggregator";
import { defaultCalibration } from "@/lib/vision/features";
import { faceVisibility } from "@/lib/vision/integrity";
import { captureFiles } from "@/lib/recording/captures";
import { makeEvent, perTurnEvents } from "@/lib/vision/events";
import { readPitchTrack } from "@/lib/audio/pitch";
import type { MetricSecond, StrategistInput } from "@/types/interview";
import type { MomentCandidate, ReportData, WordTrack } from "@/types/report";
import { alignWords, whisperTimestamps } from "./align";
import { voiceMetrics, vocalEvents } from "./voiceMetrics";
import { nonverbalTurn } from "./nonverbalTurn";
import { stressForTurn } from "./scoring";
import { buildReport } from "./buildReport";
import { fallbackMoment, fallbackNarrative } from "./fallbackTexts";
import { splitMicrophoneWebm } from "./webm";

export const PROCESSING_STEPS = [
  ["verify_media", 5],
  ["transcribe", 25],
  ["align", 35],
  ["rescore", 45],
  ["tone", 60],
  ["score", 70],
  ["narrate", 90],
  ["finalize", 100],
] as const;
// The process route has maxDuration = 300 s. A step is only started while this
// much time has passed, so the slowest step (narrate, 90 s) still ends inside
// the limit. Otherwise the run hands back to the browser, which resumes the
// remaining steps straight away instead of waiting out the 290 s lease.
export const PROCESSING_STEP_START_BUDGET_MS = 180_000;
const TONE_TIMEOUT_MS = 45_000;
const RESCORE_CHECKPOINT_PREFIX = "rescore:";
type ProcessingStep = (typeof PROCESSING_STEPS)[number][0];
const timed = (ms: number) =>
  String(Math.floor(ms / 60000)).padStart(2, "0") +
  ":" +
  ((ms % 60000) / 1000).toFixed(1).padStart(4, "0");
const fromTime = (text: string) => {
  const [minutes, seconds] = text.split(":").map(Number);
  return Math.round(minutes * 60000 + seconds * 1000);
};
function answerWindow(t: TurnRow) {
  const startMs = t.answerStartMs ?? t.askEndMs,
    endMs = t.answerEndMs;
  return startMs === null || endMs === null || endMs <= startMs
    ? null
    : {
        startMs,
        endMs,
        askStartMs: t.askStartMs ?? startMs,
        askEndMs: t.askEndMs ?? startMs,
      };
}

export async function processInterview(
  database: Database,
  original: SessionRow,
) {
  const started = Date.now();
  const id = original.id;
  const rw = eq(reports.sessionId, id),
    sw = eq(interviewSessions.id, id),
    tw = eq(turns.sessionId, id),
    ew = eq(events.sessionId, id);
  let heartbeat = new Date();
  const [claimed] = await database
    .update(reports)
    .set({ status: "running", updatedAt: heartbeat, error: null })
    .where(
      and(
        rw,
        ne(reports.status, "completed"),
        or(
          ne(reports.status, "running"),
          sql`${reports.updatedAt} <= now() - (${REPORT_LEASE_MS} * interval '1 millisecond')`,
        ),
      ),
    )
    .returning();
  if (!claimed) {
    const [current] = await database.select().from(reports).where(rw);
    return {
      status: current?.status ?? "running",
      progress: current?.progress ?? 0,
      step: current?.step ?? "verify_media",
      busy: current?.status !== "completed",
    };
  }
  await database
    .update(interviewSessions)
    .set({
      status: "processing",
      error: null,
      processingError: null,
      processingStartedAt: original.processingStartedAt ?? heartbeat,
    })
    .where(sw);
  let hiringSafeMode = false;
  if (original.openingId) {
    const [opening] = await database
      .select({ hiringSafeMode: openings.hiringSafeMode })
      .from(openings)
      .where(eq(openings.id, original.openingId));
    hiringSafeMode = Boolean(opening?.hiringSafeMode);
  }
  const checkpoint = claimed.stepsDone.find((step) =>
    step.startsWith(RESCORE_CHECKPOINT_PREFIX),
  );
  let rescoredThrough = checkpoint
    ? Number(checkpoint.slice(RESCORE_CHECKPOINT_PREFIX.length))
    : -1;
  if (!Number.isSafeInteger(rescoredThrough)) rescoredThrough = -1;
  const done = claimed.stepsDone.filter(
      (step) => !step.startsWith(RESCORE_CHECKPOINT_PREFIX),
    ),
    prefix = original.userId + "/" + id;
  const canStart = (estimateMs = 0) =>
    Date.now() - started + estimateMs <= PROCESSING_STEP_START_BUDGET_MS;
  const pause = async (step: ProcessingStep) => {
    const stepsDone =
      rescoredThrough >= 0 && !done.includes("rescore")
        ? [...done, RESCORE_CHECKPOINT_PREFIX + rescoredThrough]
        : done;
    const [released] = await database
      .update(reports)
      .set({ status: "queued", stepsDone, updatedAt: new Date() })
      .where(and(rw, eq(reports.updatedAt, heartbeat)))
      .returning({ progress: reports.progress });
    return {
      status: released ? "queued" : "running",
      progress: released?.progress ?? 0,
      step,
      busy: !released,
    };
  };
  const file = prefix + "/words.json";
  const loadTurnRows = () =>
    database.select().from(turns).where(tw).orderBy(asc(turns.idx));
  const loadEvents = () =>
    database.select().from(events).where(ew).orderBy(asc(events.startMs));
  const loadSession = async () =>
    (await database.select().from(interviewSessions).where(sw))[0];
  const off =
    original.config.evaluation.nonverbalPolicy === "off" || hiringSafeMode;
  const loadAudioChunkRows = () =>
    database
      .select()
      .from(audioChunks)
      .where(eq(audioChunks.sessionId, id))
      .orderBy(asc(audioChunks.chunkIndex));
  const captures = captureFiles(original.media);
  const microphones = captures.flatMap((part) =>
    part.micAudio ? [part.micAudio] : [],
  );
  const fileBytes = async (
    file: { path: string } | undefined,
    bucket: "artifacts" | "recordings" = "artifacts",
  ) => (file ? readObject(bucket, file.path).catch(() => null) : null);
  const rawTimeline = async (): Promise<MetricSecond[]> => {
    if (off) return [];
    const parts = await Promise.all(
      captures.map(async (part) => {
        try {
          const bytes = await fileBytes(part.timeline);
          return bytes
            ? ((JSON.parse(gunzipSync(bytes).toString())
                .seconds as MetricSecond[]) ?? [])
            : [];
        } catch {
          return [];
        }
      }),
    );
    return [
      ...new Map(parts.flat().map((second) => [second.t, second])).values(),
    ].sort((a, b) => a.t - b.t);
  };
  const loadPitch = async () => {
    if (off) return [];
    const parts = await Promise.all(
      captures.map(async (part) => {
        try {
          const bytes = await fileBytes(part.pitch);
          return bytes ? readPitchTrack(gunzipSync(bytes)) : [];
        } catch {
          return [];
        }
      }),
    );
    return parts.flat().sort((a, b) => a.tMs - b.tMs);
  };
  const loadTrack = async (): Promise<WordTrack | null> => {
    try {
      const bytes = await readObject("artifacts", file);
      return bytes ? JSON.parse(bytes.toString()) : null;
    } catch {
      return null;
    }
  };
  async function scoreData() {
    const [s, turnRows, eventRows, timeline, pitch, track, segments] =
      await Promise.all([
        loadSession(),
        loadTurnRows(),
        loadEvents(),
        rawTimeline(),
        loadPitch(),
        loadTrack(),
        database
          .select()
          .from(transcriptSegments)
          .where(eq(transcriptSegments.sessionId, id))
          .orderBy(asc(transcriptSegments.startMs)),
      ]);
    const zero = turnRows.find((t) => t.idx === 0);
    const baseline =
      s.baseline ??
      computeBaseline(
        timeline,
        eventRows,
        s.calibration ?? defaultCalibration,
        zero?.answerStartMs ?? null,
        zero?.answerEndMs ?? null,
      );
    const effectiveSession = hiringSafeMode
      ? {
          ...s,
          config: {
            ...s.config,
            evaluation: {
              ...s.config.evaluation,
              nonverbalPolicy: "off" as const,
            },
          },
        }
      : s;
    const built = buildReport(
      effectiveSession,
      turnRows,
      baseline,
      timeline,
      pitch,
      eventRows,
      track,
      segments,
      { hiringSafeMode },
    );
    if (hiringSafeMode) {
      built.report.hiringSafeMode = true;
    }
    if (s.visionDeductions?.length) {
      built.report.visionDeductions = s.visionDeductions;
    }
    const integritySummary = analyzeInterviewIntegrity({
      kind: s.kind,
      telemetry: s.integrityTelemetry,
      events: eventRows,
      turns: turnRows.map((t) => ({
        turnIdx: t.idx,
        itemKind: t.itemKind,
        askEndMs: t.askEndMs,
        answerStartMs: t.answerStartMs,
        answerEndMs: t.answerEndMs,
        transcript: t.answerTranscriptFinal ?? t.answerTranscriptLive ?? "",
        wpm: t.finalMetrics?.voice?.wpm ?? t.liveMetrics?.voice?.liveWpm ?? null,
        responseLatencyMs:
          t.finalMetrics?.voice?.responseLatencyMs ??
          t.liveMetrics?.voice?.responseLatencyMs ??
          null,
        longPauseCount:
          t.finalMetrics?.voice?.longPauses.count ??
          t.liveMetrics?.voice?.longPauseCount ??
          0,
      })),
    });
    built.report.integritySummary = integritySummary;
    return built;
  }
  const steps: Record<ProcessingStep, () => Promise<void | "pause">> = {
    verify_media: async () => {
      const check = (
        file: { path: string } | undefined,
        bucket: "artifacts" | "recordings",
      ) =>
        file
          ? exists(bucket, file.path).catch(() => false)
          : Promise.resolve(false);
      const uploadedChunks = await loadAudioChunkRows();
      const verifiedChunks = await Promise.all(
        uploadedChunks.map(async (chunk) => ({
          chunk,
          ok: await check({ path: chunk.storagePath }, "recordings"),
        })),
      );
      if (verifiedChunks.some((item) => item.ok)) {
        await database
          .update(audioChunks)
          .set({ status: "assembled" })
          .where(
            and(
              eq(audioChunks.sessionId, id),
              inArray(
                audioChunks.id,
                verifiedChunks
                  .filter((item) => item.ok)
                  .map((item) => item.chunk.id),
              ),
            ),
          );
      }
      const [hasMic, hasTimeline, hasPitch, hasLandmarks, ...segments] =
        await Promise.all([
          ...(["micAudio", "timeline", "pitch", "landmarks"] as const).map(
            async (key) =>
              (
                await Promise.all(
                  captures.map((part) =>
                    check(
                      part[key],
                      key === "micAudio" ? "recordings" : "artifacts",
                    ),
                  ),
                )
              ).some(Boolean),
          ),
          ...(original.media.videoSegments ?? []).map((segment) =>
            check(segment, "recordings"),
          ),
        ]);
      const hasAnyAudio = hasMic || verifiedChunks.some((item) => item.ok);
      if (
        !hasAnyAudio ||
        (!off && (!hasTimeline || !hasPitch || !hasLandmarks)) ||
        segments.some((ok) => !ok)
      ) {
        console.info("SkillMirror report has incomplete media", {
          hasMic: hasAnyAudio,
          audioChunks: verifiedChunks.filter((item) => item.ok).length,
          hasTimeline,
          hasPitch,
          hasLandmarks,
          segmentsOk: segments.every(Boolean),
        });
      }
    },
    transcribe: async () => {
      if (original.aiMode === "mock" || (await loadTrack())) return;
      const [timeline, cv, uploadedChunks] = await Promise.all([
        rawTimeline(),
        original.cvId
          ? database
              .select({ parsed: candidateCvs.parsed })
              .from(candidateCvs)
              .where(eq(candidateCvs.id, original.cvId))
          : [],
        loadAudioChunkRows(),
      ]);
      const chunks: ReturnType<typeof splitMicrophoneWebm> = [];
      if (uploadedChunks.length) {
        for (const row of uploadedChunks) {
          if (row.status === "failed") continue;
          const bytes = await fileBytes({ path: row.storagePath }, "recordings");
          if (!bytes) continue;
          try {
            for (const sub of splitMicrophoneWebm(bytes)) {
              chunks.push({
                ...sub,
                offsetMs: row.startMs + sub.offsetMs,
              });
            }
          } catch {
            chunks.push({ bytes, offsetMs: row.startMs });
          }
        }
      }
      if (!chunks.length) {
        for (const part of microphones) {
          const mic = await fileBytes(part, "recordings");
          if (!mic) continue;
          try {
            for (const chunk of splitMicrophoneWebm(mic))
              chunks.push({
                ...chunk,
                offsetMs: part.startOffsetMs + chunk.offsetMs,
              });
          } catch {
            /* Other captures can still be transcribed. */
          }
        }
      }
      if (!chunks.length) return;
      const hint = (
        "Umm, let me think like, hmm... Okay, here's what I'm, like, thinking. " +
        (cv[0]?.parsed?.skills ?? [])
          .slice(0, 8)
          .map((s) => s.name)
          .join(", ")
      ).slice(0, 220);
      let track: WordTrack | null = null;
      for (let i = 0; i < 2; i++) {
        try {
          const collected: WordTrack = { words: [], segments: [] };
          for (const chunk of chunks) {
            try {
              const response = (await whisper(
                chunk.bytes,
                "mic.webm",
                hint,
                true,
              )) as Awaited<ReturnType<typeof whisper>> & {
                words?: Parameters<typeof whisperTimestamps>[0];
                segments?: Parameters<typeof whisperTimestamps>[1];
              };
              const aligned = whisperTimestamps(
                response.words ?? [],
                response.segments ?? [],
                chunk.offsetMs,
                timeline,
              );
              collected.words.push(...aligned.words);
              collected.segments.push(...aligned.segments);
            } catch {
              const fallback = await transcribeGemini(
                chunk.bytes,
                "audio/webm",
                20_000,
              );
              const tokens = fallback.text.split(/\s+/).filter(Boolean);
              if (tokens.length) {
                const startMs = chunk.offsetMs;
                const stepMs = 350;
                for (let k = 0; k < tokens.length; k++) {
                  collected.words.push({
                    w: tokens[k],
                    s: startMs + k * stepMs,
                    e: startMs + (k + 1) * stepMs,
                  });
                }
                collected.segments.push({
                  text: fallback.text,
                  s: startMs,
                  e: startMs + tokens.length * stepMs,
                });
              }
            }
          }
          track = collected;
          break;
        } catch {
          /* The report can use the interview transcript if transcription fails. */
        }
      }
      if (track)
        await putObject(
          "artifacts",
          file,
          Buffer.from(JSON.stringify(track)),
          "application/json",
        );
    },
    align: async () => {
      const [track, items, pitch, timeline, prior] = await Promise.all([
        loadTrack(),
        loadTurnRows(),
        loadPitch(),
        rawTimeline(),
        loadEvents(),
      ]);
      const aligned = track ? alignWords(items, track) : null;
      const zero = items.find((turn) => turn.idx === 0);
      const baseline = computeBaseline(
        timeline,
        prior,
        original.calibration ?? defaultCalibration,
        zero?.answerStartMs ?? null,
        zero?.answerEndMs ?? null,
      );
      const metrics = items.map((turn) => {
        const text = aligned?.get(turn.idx),
          window = answerWindow(turn);
        const whisperText = text?.words
          .map((word) => word.w)
          .join(" ")
          .trim();
        const voice =
          text?.words.length && window && !off
            ? voiceMetrics(text.words, text.segments, pitch, {
                ...window,
                kind: turn.itemKind,
              })
            : null;
        return { turn, text, window, voice, whisperText };
      });
      const calibrationVoice = metrics.find(
        ({ turn }) => turn.idx === 0,
      )?.voice;
      if (calibrationVoice) {
        baseline.fields.wpm = calibrationVoice.wpm ?? baseline.fields.wpm;
        baseline.fields.fillerPerMin =
          calibrationVoice.fillerPerMin ?? baseline.fields.fillerPerMin;
        baseline.fields.hedgePerMin =
          calibrationVoice.hedgePerMin ?? baseline.fields.hedgePerMin;
      }
      await database.transaction(async (tx) => {
        await tx
          .update(interviewSessions)
          .set({ baseline: off ? null : baseline })
          .where(sw);
        await tx.delete(events).where(and(ew, eq(events.category, "vocal")));
        const candidateSegments = and(
          eq(transcriptSegments.sessionId, id),
          eq(transcriptSegments.speaker, "candidate"),
        );
        const replaced = metrics
          .filter(({ whisperText }) => whisperText)
          .map(({ turn }) => turn.idx);
        if (replaced.length) {
          await tx
            .delete(transcriptSegments)
            .where(
              and(
                candidateSegments,
                inArray(transcriptSegments.turnIdx, replaced),
              ),
            );
        }
        const preserved = new Set(
          aligned
            ? (
                await tx
                  .select({ turnIdx: transcriptSegments.turnIdx })
                  .from(transcriptSegments)
                  .where(candidateSegments)
              ).map(({ turnIdx }) => turnIdx)
            : [],
        );
        for (const entry of metrics) {
          const { turn, text, window, voice, whisperText } = entry;
          const transcript = whisperText || turn.answerTranscriptLive;
          await tx
            .update(turns)
            .set({
              answerTranscriptFinal: transcript,
              finalMetrics: { voice, vision: null },
            })
            .where(and(tw, eq(turns.idx, turn.idx)));
          if (
            aligned &&
            window &&
            transcript?.trim() &&
            (whisperText || !preserved.has(turn.idx))
          ) {
            const inside =
              whisperText && text?.segments.length
                ? text.segments
                : [{ text: transcript, s: window.startMs, e: window.endMs }];
            await tx.insert(transcriptSegments).values(
              inside.map<typeof transcriptSegments.$inferInsert>((part) => ({
                sessionId: id,
                speaker: "candidate" as const,
                source: whisperText
                  ? "whisper"
                  : original.aiMode === "pipeline"
                    ? "pipeline"
                    : "live",
                turnIdx: turn.idx,
                text: part.text,
                startMs: part.s,
                endMs: part.e,
              })),
            );
          }
          if (voice && window && text) {
            const derived = vocalEvents(
              text.words,
              pitch,
              voice,
              baseline.fields,
              { ...window, turnIdx: turn.idx, kind: turn.itemKind },
            );
            if (derived.length)
              await tx
                .insert(events)
                .values(derived.map((event) => ({ ...event, sessionId: id })));
          }
        }
      });
    },
    rescore: async () => {
      const state = original.strategistState;
      if (!state) return;
      const items = (await loadTurnRows()).filter(
        (t) =>
          t.idx > rescoredThrough &&
          t.scores &&
          (t.scores.scoringFailed ||
            (wordsIn(t.answerTranscriptFinal ?? "") > 0 &&
              wordsIn(t.answerTranscriptFinal ?? "") >=
                1.3 * wordsIn(t.answerTranscriptLive ?? ""))),
      );
      for (let offset = 0; offset < items.length; offset += 4) {
        // Allow the full provider timeout for each batch and resume after
        // the last attempted turn when the next batch cannot fit.
        if (!canStart(RESCORE_TIMEOUT_MS)) return "pause";
        const batch = items.slice(offset, offset + 4);
        await Promise.all(
          batch.map(async (turn) => {
            const item = {
              ...basicItem(turn.itemKind, turn.phase, turn.questionText),
              source: turn.questionSource,
              competencyKey: turn.competencyKey,
              level: turn.difficulty,
              isFollowUp: turn.isFollowUp,
              idealPoints: (turn.strategistOutput?.idealPoints ??
                []) as string[],
              redFlags: (turn.strategistOutput?.redFlags ?? []) as string[],
              lookFor: (turn.strategistOutput?.lookFor ?? []) as string[],
            };
            const timings = {
              askStartMs: turn.askStartMs ?? 0,
              askEndMs: turn.askEndMs ?? 0,
              answerStartMs: turn.answerStartMs,
              answerEndMs: turn.answerEndMs ?? 0,
            };
            const input: StrategistInput = {
              event: "answer_end",
              directiveSeq: 0,
              turnIdx: turn.idx,
              answerStatus: turn.answerStatus ?? "complete",
              transcript:
                turn.answerTranscriptFinal ?? turn.answerTranscriptLive ?? "",
              metrics: turn.liveMetrics,
              timings,
              elapsedMs: timings.answerEndMs,
            };
            const result = await evaluateAnswer(
              original,
              state,
              input,
              item,
              true,
            );
            if (!result) return;
            const scores = buildScores(
              turn.itemKind,
              result.output,
              result.source,
              original.config.ai.strictness,
              {
                mockTotal: result.mockTotal,
                interrupt: Boolean(state.presentation.interruptChallenge),
              },
            );
            await database
              .update(turns)
              .set({ scores, scoreTotal: scores.total })
              .where(and(tw, eq(turns.idx, turn.idx)));
          }),
        );
        rescoredThrough = batch[batch.length - 1].idx;
      }
    },
    tone: async () => {
      if (off || original.aiMode === "mock") return;
      const turnRows = await loadTurnRows();
      // Each capture part is analysed on its own, so the parts run together.
      await Promise.all(
        microphones.map(async (part) => {
          const mic = await fileBytes(part, "recordings");
          if (!mic) return;
          const offset = part.startOffsetMs;
          const windows = turnRows.flatMap((t) => {
            const w = answerWindow(t);
            return w &&
              w.startMs >= offset &&
              w.endMs <= part.durationMs &&
              w.endMs - w.startMs >= 5000
              ? [
                  {
                    turnIdx: t.idx,
                    kind: t.itemKind,
                    start: timed(Math.max(0, w.startMs - offset)),
                    end: timed(Math.max(0, w.endMs - offset)),
                    question: t.questionText,
                  },
                ]
              : [];
          });
          if (!windows.length) return;
          try {
            const { turns: results } = await geminiJSON(
              p7({ turnWindowsJson: JSON.stringify(windows) }),
              toneSchema,
              {
                inline: attachment("audio", "audio/webm", mic),
                timeout: TONE_TIMEOUT_MS,
              },
            );
            await database.transaction(async (tx) => {
              await tx.delete(events).where(
                and(
                  ew,
                  eq(events.type, "tone_moment"),
                  inArray(
                    events.turnIdx,
                    windows.map((w) => w.turnIdx),
                  ),
                ),
              );
              for (const tone of results) {
                const turn = turnRows.find((t) => t.idx === tone.turnIdx);
                const window = turn && answerWindow(turn);
                if (!window || !windows.some((w) => w.turnIdx === tone.turnIdx))
                  continue;
                await tx
                  .update(turns)
                  .set({ tone })
                  .where(and(tw, eq(turns.idx, tone.turnIdx)));
                const positive = [
                  "confident",
                  "composed",
                  "enthusiastic",
                ].includes(tone.label);
                for (const moment of tone.moments) {
                  const at = clamp(
                    fromTime(moment.at) + offset,
                    window.startMs,
                    window.endMs,
                  );
                  await tx.insert(events).values({
                    ...makeEvent(
                      positive ? "positive" : "vocal",
                      "tone_moment",
                      at,
                      at,
                      0.4,
                      tone.turnIdx,
                      { note: moment.note },
                    ),
                    sessionId: id,
                  });
                }
              }
            });
          } catch {
            /* Tone is optional when the provider cannot read the recording. */
          }
        }),
      );
    },
    score: async () => {
      const [s, turnRows, all, timeline] = await Promise.all([
        loadSession(),
        loadTurnRows(),
        loadEvents(),
        rawTimeline(),
      ]);
      if (!s.baseline && !off) throw new Error("Missing baseline");
      const b = (
        s.baseline ?? computeBaseline([], [], defaultCalibration, null, null)
      ).fields;
      const types = ["excessive_blinking", "flat_affect", "steady_eye_contact"];
      await database.transaction(async (tx) => {
        await tx.delete(events).where(and(ew, inArray(events.type, types)));
        for (const turn of turnRows) {
          const window = answerWindow(turn);
          if (!window) continue;
          const vision = off
            ? faceVisibility(turn.liveMetrics?.vision)
            : nonverbalTurn(
                timeline,
                all,
                {
                  ...window,
                  answerStartMs: window.startMs,
                  answerEndMs: window.endMs,
                },
                s.config.evaluation.nonverbalPolicy,
              );
          const metrics = {
            voice: off ? null : (turn.finalMetrics?.voice ?? null),
            vision,
          };
          const stress = off
            ? null
            : stressForTurn(
                metrics,
                b,
                turn.itemKind,
                window.endMs - window.startMs,
              );
          await tx
            .update(turns)
            .set({
              finalMetrics: {
                ...metrics,
                stress,
                composure:
                  stress === null ? null : Math.round(100 * (1 - stress)),
              },
            })
            .where(and(tw, eq(turns.idx, turn.idx)));
          if (!off) {
            const full = vision as import("@/types/interview").VisionSummary;
            const generated = perTurnEvents(
              full,
              b,
              window.startMs,
              window.endMs,
              turn.idx,
            );
            if (generated.length)
              await tx
                .insert(events)
                .values(
                  generated.map((event) => ({ ...event, sessionId: id })),
                );
          }
        }
      });
      const { report } = await scoreData();
      await database.transaction(async (tx) => {
        await tx.update(reports).set({ data: report }).where(rw);
        if (report.integritySummary) {
          await tx
            .update(interviewSessions)
            .set({ integrityFlags: report.integritySummary })
            .where(sw);
        }
      });
    },
    narrate: async () => {
      const [{ report, candidates }, turnRows] = await Promise.all([
        scoreData(),
        loadTurnRows(),
      ]);
      const fallback = fallbackNarrative(report, candidates, turnRows);
      let data = fallback;
      if (original.aiMode !== "mock") {
        try {
          const [candidate] =
            original.kind === "practice"
              ? []
              : await database
                  .select({ fullName: profiles.fullName })
                  .from(profiles)
                  .where(eq(profiles.id, original.userId));
          data = await narrative(
            original,
            candidate?.fullName.trim().split(/\s+/, 1)[0] || "the candidate",
            report,
            candidates,
            turnRows,
            fallback,
          );
        } catch {
          /* The report still contains computed scores and coaching templates. */
        }
      }
      await database.update(reports).set({ data }).where(rw);
    },
    finalize: async () => {},
  };
  try {
    for (const [key, progress] of PROCESSING_STEPS) {
      if (done.includes(key)) continue;
      if (!canStart()) return await pause(key);
      const [lease] = await database
        .update(reports)
        .set({ step: key })
        .where(and(rw, eq(reports.updatedAt, heartbeat)))
        .returning({ id: reports.sessionId });
      if (!lease) return { status: "running", progress, step: key, busy: true };
      if ((await steps[key]()) === "pause") return await pause(key);
      done.push(key);
      const next = new Date();
      if (key === "finalize") {
        let finalizedReport: ReportData | null = null;
        const cohortPercentile =
          original.kind === "company" && original.openingId
            ? await (async () => {
                const [saved] = await database
                  .select({ data: reports.data })
                  .from(reports)
                  .where(rw);
                if (!saved?.data) return null;
                return cohortPercentileForSession(
                  database,
                  original.openingId!,
                  id,
                  saved.data.headline.overallScore,
                );
              })()
            : null;
        await database.transaction(async (tx) => {
          const [saved] = await tx
            .select()
            .from(reports)
            .where(and(rw, eq(reports.updatedAt, heartbeat)))
            .for("update");
          if (!saved?.data) throw new Error("Missing report data");
          const data: ReportData = {
            ...saved.data,
            ...(cohortPercentile !== null ? { cohortPercentile } : {}),
          };
          finalizedReport = data;
          await tx
            .update(reports)
            .set({
              status: "completed",
              stepsDone: [...done],
              progress,
              step: key,
              data,
              updatedAt: next,
              completedAt: next,
              overallScore: data.headline.overallScore,
              cohortPercentile,
              verdict: data.headline.verdict ?? data.headline.recommendation,
            })
            .where(rw);
          if (original.kind === "practice") {
            await tx
              .delete(competencyResults)
              .where(eq(competencyResults.sessionId, id));
            await tx
              .delete(softSkillResults)
              .where(eq(softSkillResults.sessionId, id));
            const assessed = data.technical.competencies.filter(
              (c) => !c.notAssessed,
            );
            const [certificate] = await tx
              .select()
              .from(certificates)
              .where(
                and(
                  eq(certificates.sessionId, id),
                  eq(certificates.revoked, false),
                ),
              )
              .for("update");
            if (certificate) {
              const correction = await correctedCertificate(
                certificate,
                data,
                assessed,
              );
              if (correction)
                await tx
                  .update(certificates)
                  .set(correction)
                  .where(eq(certificates.slug, certificate.slug));
            }
            if (assessed.length)
              await tx.insert(competencyResults).values(
                assessed.map((c) => ({
                  sessionId: id,
                  userId: original.userId,
                  competencyKey: c.key,
                  subLabel: c.subLabel,
                  ceiling: c.ceiling,
                  bracketed: c.bracketed,
                  theta: c.theta,
                  score: c.score,
                })),
              );
            const measured = data.softSkills.dimensions.filter(
              (d) => d.score !== null && d.level !== null,
            );
            if (measured.length)
              await tx.insert(softSkillResults).values(
                measured.map((d) => ({
                  sessionId: id,
                  userId: original.userId,
                  dimension: d.key,
                  score: d.score!,
                  level: d.level!,
                })),
              );
          }
          await tx
            .update(interviewSessions)
            .set({
              status: "completed",
              error: null,
              processingError: null,
              completedAt: next,
            })
            .where(sw);
        });
        if (finalizedReport) {
          const completedReport = finalizedReport as ReportData;
          void (async () => {
            try {
              const [recipient] = await database
                .select({
                  email: authIdentity.email,
                  fullName: profiles.fullName,
                })
                .from(authIdentity)
                .leftJoin(profiles, eq(profiles.id, authIdentity.id))
                .where(eq(authIdentity.id, original.userId));
              if (recipient?.email) {
                await sendReportReadyEmail({
                  to: recipient.email,
                  recipientName: recipient.fullName ?? "",
                  sessionId: id,
                  roleTitle: original.roleTitle,
                  company: original.company,
                  overallScore: completedReport.headline.overallScore,
                  verdict:
                    completedReport.headline.verdict ??
                    completedReport.headline.recommendation,
                  isCompanyCandidate: original.kind === "company",
                  aiMode: original.aiMode,
                });
              }
            } catch {
              /* Notification failure must never block completed reports. */
            }
            try {
              await dispatchOpeningWebhooks(
                database,
                original,
                completedReport,
              );
            } catch {
              /* Webhook failure is logged in webhook_deliveries and never blocks reports. */
            }
          })();
        }
      } else
        await database
          .update(reports)
          .set({ stepsDone: [...done], progress, updatedAt: next })
          .where(and(rw, eq(reports.updatedAt, heartbeat)));
      heartbeat = next;
    }
    return {
      status: "completed",
      progress: 100,
      step: "finalize",
      busy: false,
    };
  } catch (error) {
    console.error("SkillMirror processing failed", {
      type: error instanceof Error ? error.name : "unknown",
    });
    const message =
      "We couldn't finish building your report. Please try again.";
    await database.transaction(async (tx) => {
      const [updated] = await tx
        .update(reports)
        .set({ status: "failed", error: message, updatedAt: new Date() })
        .where(and(rw, eq(reports.updatedAt, heartbeat)))
        .returning();
      if (updated)
        await tx
          .update(interviewSessions)
          .set({ status: "failed", error: message, processingError: message })
          .where(sw);
    });
    const [current] = await database.select().from(reports).where(rw);
    return {
      status: current?.status ?? "failed",
      progress: current?.progress ?? 0,
      step: current?.step ?? "verify_media",
      busy: false,
    };
  }
}

async function narrative(
  session: SessionRow,
  candidateFirstName: string,
  report: ReportData,
  candidates: MomentCandidate[],
  turnRows: TurnRow[],
  fallback: ReportData,
): Promise<ReportData> {
  const {
    headline,
    technical,
    softSkills,
    composure,
    stats,
    components,
    session: reportSession,
  } = report;
  const values = await geminiJSON(
    p8({
      company: session.company,
      seniority: session.seniority,
      roleTitle: session.roleTitle,
      practice: session.kind === "practice",
      companyBlock: session.kind !== "practice",
      candidateFirstName,
      computedResultsJson: JSON.stringify({
        headline,
        components,
        technical,
        softSkills,
        composure,
        stats,
        nonverbalPolicy: reportSession.nonverbalPolicy,
      }),
      aiInstructionsOrNone: session.config.ai.instructions || "None",
      turnsJson: JSON.stringify(
        report.turns.map((t) => ({
          ...t,
          transcript: t.transcript.slice(0, 1500),
        })),
      ),
      candidatesJson: JSON.stringify(candidates),
      keyMomentSelection:
        candidates.length < 5
          ? "Choose exactly " +
            candidates.length +
            " of the supplied candidate IDs."
          : "Choose 5–7 of the supplied candidate IDs.",
    }),
    narrativeSchema,
    {
      thinking: usesFastReasoning(session.config) ? "low" : "medium",
      timeout: 90000,
    },
  );
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const chosen = new Set<string>();
  const keyMoments = values.key_moments.flatMap((item) => {
    const candidate = byId.get(item.candidate_id);
    if (!candidate || chosen.has(candidate.id)) return [];
    chosen.add(candidate.id);
    return [
      {
        ...fallbackMoment(candidate),
        title: item.title,
        sentiment: item.sentiment,
        whatHappened: item.what_happened,
        whyItMatters: item.why_it_matters,
        howToFix: item.how_to_fix,
        betterAnswer:
          candidate.kind === "answer" ? item.better_answer || null : null,
      },
    ];
  });
  for (const moment of [...candidates].sort(
    (a, b) => b.severity - a.severity,
  )) {
    if (keyMoments.length >= 5) break;
    if (!chosen.has(moment.id)) keyMoments.push(fallbackMoment(moment));
  }
  return {
    ...fallback,
    headline: { ...headline, summary: values.summary },
    keyMoments,
    summaryLists: {
      strengths: values.summary_lists.strengths,
      growthAreas: values.summary_lists.growth_areas,
    },
    technical: {
      ...technical,
      competencies: technical.competencies.map((t) => ({
        ...t,
        commentary:
          values.technical_commentary.find((c) => c.key === t.key)?.text ?? "",
      })),
    },
    softSkills: {
      ...softSkills,
      dimensions: softSkills.dimensions.map((d) => ({
        ...d,
        commentary:
          values.soft_skill_commentary.find((c) => c.key === d.key)?.text ?? "",
      })),
    },
    composure: composure
      ? { ...composure, commentary: values.composure_commentary }
      : null,
    turns: report.turns.map((t) => {
      const row = values.turn_feedback.find((x) => x.turnIdx === t.turnIdx);
      const source = turnRows.find((x) => x.idx === t.turnIdx);
      return {
        ...t,
        feedback: row?.feedback ?? source?.scores?.gaps[0] ?? "",
        idealOutline: row?.ideal_outline ?? [],
      };
    }),
    practicePlan: values.practice_plan.map((item) => ({
      title: item.title,
      why: item.why,
      drill: item.drill,
      targetMetric: item.target_metric,
    })),
  };
}
