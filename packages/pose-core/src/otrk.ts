import type { RacquetGating, RacquetRoiConfig } from "./racquet.ts";
import { RACQUET_STATE } from "./racquet.ts";
import { PTRK_LIMITS, PTRK_MISSING, PtrkError, gunzipBytes, gzipBytes, type PtrkTrack } from "./ptrk.ts";

/**
 * OTRK v1 racquet track (designs/02-pose-pipeline.md §14.4), stored next to the raw PTRK.
 * Layout (little-endian): "OTRK" | version u16 | headerLen u32 | header JSON (padded to 8-byte
 * alignment) | timestamps f64[F] | state u8[F] | box i16[F*4] | score i16[F] | roi i16[F*4]; gzip.
 */
export const OTRK_MAGIC = "OTRK";
export const OTRK_VERSION = 1;

export interface OtrkHeader {
  schema: "otrk/1";
  object: "tennis_racket";
  frames: number;
  video: { sha256: string; displayWidth: number; displayHeight: number };
  provider: { id: string; modelSha256: string; delegate: "GPU" | "CPU"; inputSize: number };
  dominantHand: "left" | "right" | "unknown";
  roi: RacquetRoiConfig & { anchor: "racquet_wrist" };
  gating: RacquetGating;
  createdAt: string;
}

export interface OtrkTrack {
  header: OtrkHeader;
  /** Same tPlay timestamps as the raw PTRK of the analysis. */
  timestamps: Float64Array;
  /** RACQUET_STATE per frame. */
  state: Uint8Array;
  /** [x0, y0, x1, y1] display px ×4 per frame; PTRK_MISSING when absent. */
  box: Int16Array;
  /** Detector score ×10000 (gating only, not accuracy); PTRK_MISSING when absent. */
  score: Int16Array;
  /** Crop searched this frame, display px ×4; PTRK_MISSING when no crop was searched. */
  roi: Int16Array;
}

const sizes = (f: number) => ({ timestamps: f * 8, state: f, box: f * 8, score: f * 2, roi: f * 8 });

export function encodeOtrk(track: OtrkTrack): Uint8Array<ArrayBuffer> {
  const f = track.timestamps.length;
  if (track.header.frames !== f) throw new PtrkError(`header.frames ${track.header.frames} != ${f}`);
  const expect: Array<[string, number, number]> = [
    ["state", track.state.length, f],
    ["box", track.box.length, f * 4],
    ["score", track.score.length, f],
    ["roi", track.roi.length, f * 4],
  ];
  for (const [name, got, want] of expect) if (got !== want) throw new PtrkError(`${name} length ${got} != ${want}`);

  let headerBytes = new TextEncoder().encode(JSON.stringify(track.header));
  const pad = (8 - ((10 + headerBytes.length) % 8)) % 8;
  if (pad) {
    const padded = new Uint8Array(headerBytes.length + pad).fill(0x20);
    padded.set(headerBytes);
    headerBytes = padded;
  }
  const payload = Object.values(sizes(f)).reduce((a, b) => a + b, 0);
  const out = new Uint8Array(10 + headerBytes.length + payload);
  const dv = new DataView(out.buffer);
  out.set(new TextEncoder().encode(OTRK_MAGIC), 0);
  dv.setUint16(4, OTRK_VERSION, true);
  dv.setUint32(6, headerBytes.length, true);
  out.set(headerBytes, 10);
  let o = 10 + headerBytes.length;
  for (const t of track.timestamps) {
    dv.setFloat64(o, t, true);
    o += 8;
  }
  out.set(track.state, o);
  o += f;
  for (const arr of [track.box, track.score, track.roi]) {
    for (const v of arr) {
      dv.setInt16(o, v, true);
      o += 2;
    }
  }
  return out;
}

function parseHeader(json: string): OtrkHeader {
  let h: unknown;
  try {
    h = JSON.parse(json);
  } catch {
    throw new PtrkError("header is not valid JSON");
  }
  const r = h as Partial<OtrkHeader> | null;
  if (!r || typeof r !== "object" || r.schema !== "otrk/1") throw new PtrkError("unsupported header schema");
  if (r.object !== "tennis_racket" || !Number.isInteger(r.frames)) throw new PtrkError("header fields invalid");
  if (!r.video || !Number.isFinite(r.video.displayWidth) || !Number.isFinite(r.video.displayHeight)) {
    throw new PtrkError("header.video invalid");
  }
  if (!["left", "right", "unknown"].includes(r.dominantHand as string)) throw new PtrkError("header.dominantHand invalid");
  return r as OtrkHeader;
}

/** Decode an uncompressed OTRK buffer, validating sizes and values; never trusts the input. */
export function decodeOtrk(bytes: Uint8Array): OtrkTrack {
  if (bytes.length > PTRK_LIMITS.maxDecompressedBytes) throw new PtrkError("file too large");
  if (bytes.length < 10) throw new PtrkError("truncated");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (new TextDecoder().decode(bytes.subarray(0, 4)) !== OTRK_MAGIC) throw new PtrkError("bad magic");
  const version = dv.getUint16(4, true);
  if (version !== OTRK_VERSION) throw new PtrkError(`unsupported version ${version}`);
  const headerLen = dv.getUint32(6, true);
  if (headerLen > PTRK_LIMITS.maxHeaderBytes || 10 + headerLen > bytes.length) throw new PtrkError("bad header length");
  const header = parseHeader(new TextDecoder().decode(bytes.subarray(10, 10 + headerLen)));
  const f = header.frames;
  if (f < 0 || f > PTRK_LIMITS.maxFrames) throw new PtrkError(`frame count ${f} out of range`);
  const payload = Object.values(sizes(f)).reduce((a, b) => a + b, 0);
  if (bytes.length !== 10 + headerLen + payload) throw new PtrkError("section sizes do not match header");

  let o = 10 + headerLen;
  const timestamps = new Float64Array(f);
  for (let i = 0; i < f; i++, o += 8) {
    const t = dv.getFloat64(o, true);
    if (!Number.isFinite(t)) throw new PtrkError(`timestamp ${i} not finite`);
    if (i > 0 && t <= (timestamps[i - 1] as number)) throw new PtrkError(`timestamp ${i} not increasing`);
    timestamps[i] = t;
  }
  const state = bytes.slice(o, o + f);
  o += f;
  const readI16 = (n: number) => {
    const arr = new Int16Array(n);
    for (let i = 0; i < n; i++, o += 2) arr[i] = dv.getInt16(o, true);
    return arr;
  };
  const box = readI16(f * 4);
  const score = readI16(f);
  const roi = readI16(f * 4);

  for (let i = 0; i < f; i++) {
    const s = state[i] as number;
    if (s > RACQUET_STATE.rejected) throw new PtrkError(`invalid state ${s} at frame ${i}`);
    const b = box.subarray(i * 4, i * 4 + 4);
    const present = b.some((v) => v !== PTRK_MISSING);
    if (present && (b.includes(PTRK_MISSING) || (b[0] as number) >= (b[2] as number) || (b[1] as number) >= (b[3] as number))) {
      throw new PtrkError(`invalid box at frame ${i}`);
    }
    if (s === RACQUET_STATE.observed && !present) throw new PtrkError(`observed frame ${i} has no box`);
    const sc = score[i] as number;
    if (sc !== PTRK_MISSING && (sc < 0 || sc > 10000)) throw new PtrkError(`invalid score at frame ${i}`);
  }
  return { header, timestamps, state, box, score, roi };
}

/** A racquet track belongs to a pose track only when their frames and timestamps match exactly. */
export function otrkMatchesPtrk(racquet: OtrkTrack, pose: PtrkTrack): boolean {
  const n = racquet.timestamps.length;
  if (n !== pose.timestamps.length) return false;
  for (let i = 0; i < n; i++) if (racquet.timestamps[i] !== pose.timestamps[i]) return false;
  return true;
}

export async function writeOtrkFile(track: OtrkTrack): Promise<Uint8Array<ArrayBuffer>> {
  return gzipBytes(encodeOtrk(track));
}

export async function readOtrkFile(bytes: Uint8Array): Promise<OtrkTrack> {
  return decodeOtrk(await gunzipBytes(bytes));
}
