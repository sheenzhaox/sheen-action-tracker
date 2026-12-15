import { describe, expect, it } from "vitest";
import {
  DEFAULT_RACQUET_GATING,
  DEFAULT_RACQUET_ROI,
  RACQUET_STATE,
} from "./racquet.ts";
import {
  PTRK_MISSING,
  PtrkError,
  decodeOtrk,
  encodeOtrk,
  otrkMatchesPtrk,
  readOtrkFile,
  writeOtrkFile,
  type OtrkTrack,
  type PtrkTrack,
} from "./io.ts";

function makeOtrk(frames = 3): OtrkTrack {
  const box = new Int16Array(frames * 4).fill(PTRK_MISSING);
  const score = new Int16Array(frames).fill(PTRK_MISSING);
  const roi = new Int16Array(frames * 4).fill(PTRK_MISSING);
  const state = new Uint8Array(frames).fill(RACQUET_STATE.missing);
  state[0] = RACQUET_STATE.observed;
  box.set([400, 800, 1200, 1600], 0);
  score[0] = 7123;
  roi.set([0, 0, 2400, 2400], 0);
  return {
    header: {
      schema: "otrk/1",
      object: "tennis_racket",
      frames,
      video: { sha256: "0".repeat(64), displayWidth: 1920, displayHeight: 1080 },
      provider: { id: "test", modelSha256: "f".repeat(64), delegate: "GPU", inputSize: 320 },
      dominantHand: "right",
      roi: { anchor: "racquet_wrist", ...DEFAULT_RACQUET_ROI },
      gating: DEFAULT_RACQUET_GATING,
      createdAt: "2026-10-30T00:00:00.000Z",
    },
    timestamps: Float64Array.from({ length: frames }, (_, i) => i * 16.683),
    state,
    box,
    score,
    roi,
  };
}

const reencode = (t: OtrkTrack, edit: (bytes: Uint8Array, payload: number) => void) => {
  const bytes = encodeOtrk(t);
  const headerLen = new DataView(bytes.buffer).getUint32(6, true);
  edit(bytes, 10 + headerLen);
  return bytes;
};

describe("OTRK codec", () => {
  it("round-trips through gzip", async () => {
    const t = makeOtrk();
    const back = await readOtrkFile(await writeOtrkFile(t));
    expect(back.header).toEqual(t.header);
    expect([...back.timestamps]).toEqual([...t.timestamps]);
    expect([...back.state]).toEqual([...t.state]);
    expect([...back.box]).toEqual([...t.box]);
    expect([...back.score]).toEqual([...t.score]);
    expect([...back.roi]).toEqual([...t.roi]);
  });

  it("rejects length mismatches when encoding", () => {
    const t = makeOtrk();
    expect(() => encodeOtrk({ ...t, score: new Int16Array(1) })).toThrow(PtrkError);
  });

  it("rejects truncated files and bad magic", () => {
    const bytes = encodeOtrk(makeOtrk());
    expect(() => decodeOtrk(bytes.subarray(0, bytes.length - 2))).toThrow(PtrkError);
    const bad = bytes.slice();
    bad[0] = 0x50;
    expect(() => decodeOtrk(bad)).toThrow(/magic/);
  });

  it("rejects an invalid state value", () => {
    const f = 3;
    const bytes = reencode(makeOtrk(f), (b, p) => {
      b[p + f * 8 + 1] = 9;
    });
    expect(() => decodeOtrk(bytes)).toThrow(/invalid state/);
  });

  it("rejects an inverted box and an observed frame without a box", () => {
    const inverted = makeOtrk();
    inverted.box.set([1200, 800, 400, 1600], 0);
    expect(() => decodeOtrk(encodeOtrk(inverted))).toThrow(/invalid box/);
    const empty = makeOtrk();
    empty.box.fill(PTRK_MISSING);
    expect(() => decodeOtrk(encodeOtrk(empty))).toThrow(/no box/);
  });

  it("rejects non-increasing timestamps and out-of-range scores", () => {
    const t = makeOtrk();
    t.timestamps[2] = t.timestamps[1] as number;
    expect(() => decodeOtrk(encodeOtrk(t))).toThrow(/not increasing/);
    const s = makeOtrk();
    s.score[1] = 20000;
    expect(() => decodeOtrk(encodeOtrk(s))).toThrow(/invalid score/);
  });

  it("matches a pose track only with identical timestamps", () => {
    const t = makeOtrk();
    const pose = { timestamps: Float64Array.from(t.timestamps) } as PtrkTrack;
    expect(otrkMatchesPtrk(t, pose)).toBe(true);
    pose.timestamps[1] = 17;
    expect(otrkMatchesPtrk(t, pose)).toBe(false);
    expect(otrkMatchesPtrk(t, { timestamps: new Float64Array(2) } as PtrkTrack)).toBe(false);
  });
});
