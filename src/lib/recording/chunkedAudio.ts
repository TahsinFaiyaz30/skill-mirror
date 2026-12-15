import { MIC_RECORD } from "@/lib/config/constants";
import type { AudioChunkStatus } from "@/types/interview";

export const DEFAULT_AUDIO_CHUNK_MS = 45_000;

export type AudioChunkMeta = {
  chunkIndex: number;
  storagePath: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  bytes: number;
  turnIdx: number | null;
  status: AudioChunkStatus;
};

export type AssembledChunkManifest = {
  chunks: AudioChunkMeta[];
  totalDurationMs: number;
  totalBytes: number;
  missingIndices: number[];
  complete: boolean;
};

/**
 * Deterministically assembles an ordered audio chunk manifest for post-interview
 * transcription: deduplicates by `chunkIndex` (preferring assembled/uploaded over failed),
 * sorts by `chunkIndex`, flags any gaps, and computes total duration & bytes.
 */
export function assembleChunkManifest(
  rawChunks: readonly AudioChunkMeta[],
): AssembledChunkManifest {
  const byIndex = new Map<number, AudioChunkMeta>();
  const rank = (status: AudioChunkStatus) =>
    status === "assembled" ? 3 : status === "uploaded" ? 2 : 1;

  for (const chunk of rawChunks) {
    if (chunk.chunkIndex < 0) continue;
    const prev = byIndex.get(chunk.chunkIndex);
    if (!prev || rank(chunk.status) >= rank(prev.status)) {
      byIndex.set(chunk.chunkIndex, chunk);
    }
  }

  const ordered = [...byIndex.values()]
    .filter((c) => c.status !== "failed")
    .sort((a, b) => a.chunkIndex - b.chunkIndex);

  const missingIndices: number[] = [];
  if (ordered.length > 0) {
    const maxIdx = ordered[ordered.length - 1].chunkIndex;
    const present = new Set(ordered.map((c) => c.chunkIndex));
    for (let i = 0; i <= maxIdx; i++) {
      if (!present.has(i)) missingIndices.push(i);
    }
  }

  const totalDurationMs = ordered.reduce(
    (sum, c) => sum + Math.max(0, c.durationMs || c.endMs - c.startMs),
    0,
  );
  const totalBytes = ordered.reduce((sum, c) => sum + Math.max(0, c.bytes), 0);

  return {
    chunks: ordered,
    totalDurationMs,
    totalBytes,
    missingIndices,
    complete: ordered.length > 0 && missingIndices.length === 0,
  };
}

export type RecordedAudioChunk = {
  chunkIndex: number;
  blob: Blob;
  startMs: number;
  endMs: number;
  durationMs: number;
  turnIdx: number | null;
};

/**
 * Records discrete 30-60s audio chunks (default 45s) during a live interview and emits
 * self-contained WebM/Opus blobs immediately so they can upload in the background with
 * retry-on-failure, leaving only a tiny final chunk at interview end.
 */
export class ChunkedAudioRecorder {
  private readonly stream: MediaStream;
  private readonly clock: () => number;
  private readonly chunkMs: number;
  private readonly onChunk: (chunk: RecordedAudioChunk) => void;
  private recorder: MediaRecorder | null = null;
  private buffer: Blob[] = [];
  private chunkStartMs = 0;
  private chunkIndex = 0;
  private activeTurnIdx: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(
    stream: MediaStream,
    clock: () => number,
    onChunk: (chunk: RecordedAudioChunk) => void,
    chunkMs = DEFAULT_AUDIO_CHUNK_MS,
  ) {
    this.stream = new MediaStream(stream.getAudioTracks());
    this.clock = clock;
    this.onChunk = onChunk;
    this.chunkMs = Math.max(10_000, chunkMs);
  }

  start() {
    this.stopped = false;
    this.startSegment();
    this.timer = setInterval(() => {
      if (!this.stopped) void this.rotate();
    }, this.chunkMs);
  }

  setTurnIdx(turnIdx: number | null) {
    this.activeTurnIdx = turnIdx;
  }

  private startSegment() {
    this.buffer = [];
    this.chunkStartMs = Math.max(0, this.clock());
    const rec = new MediaRecorder(this.stream, MIC_RECORD);
    rec.ondataavailable = ({ data }) => {
      if (data.size) this.buffer.push(data);
    };
    rec.start(1000);
    this.recorder = rec;
  }

  async rotate(): Promise<RecordedAudioChunk | null> {
    const rec = this.recorder;
    if (!rec || rec.state === "inactive") return null;
    const emitted = await this.finishCurrent(rec);
    if (!this.stopped) {
      this.startSegment();
    }
    return emitted;
  }

  private finishCurrent(rec: MediaRecorder): Promise<RecordedAudioChunk | null> {
    const startMs = this.chunkStartMs;
    const turnIdx = this.activeTurnIdx;
    return new Promise((resolve) => {
      rec.onstop = () => {
        const endMs = Math.max(startMs, this.clock());
        const blob = new Blob(this.buffer, { type: MIC_RECORD.mimeType });
        this.buffer = [];
        if (blob.size === 0) {
          resolve(null);
          return;
        }
        const chunk: RecordedAudioChunk = {
          chunkIndex: this.chunkIndex++,
          blob,
          startMs,
          endMs,
          durationMs: Math.max(0, endMs - startMs),
          turnIdx,
        };
        this.onChunk(chunk);
        resolve(chunk);
      };
      rec.onerror = () => resolve(null);
      rec.stop();
    });
  }

  async stop(): Promise<RecordedAudioChunk | null> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const rec = this.recorder;
    this.recorder = null;
    if (!rec || rec.state === "inactive") return null;
    return this.finishCurrent(rec);
  }
}
