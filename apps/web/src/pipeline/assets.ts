/** Self-hosted MediaPipe assets prepared by scripts/prepare-vendor.mjs. */
export const WASM_BASE = "/vendor/tasks-vision-1.2.0";

export const MODELS = {
  full: {
    variant: "full",
    url: "/vendor/models/pose_landmarker_full.float16.v1.task",
    sha256: "5134a3aad27a58b93da0088d431f366da362b44e3ccfbe3462b3827a839011b1",
    sizeMb: 9.0,
  },
  lite: {
    variant: "lite",
    url: "/vendor/models/pose_landmarker_lite.float16.v1.task",
    sha256: "59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a",
    sizeMb: 5.5,
  },
} as const;

export const INFERENCE_LONG_EDGES = [1280, 960, 720] as const;

/** COCO object detectors used for the racquet (ADR-017); input sizes from the model docs. */
export const RACQUET_MODELS = {
  lite0: {
    variant: "lite0",
    url: "/vendor/models/efficientdet_lite0.float16.v1.tflite",
    sha256: "4b59100025bea1235a84c1038879a6cccc9f6c49f5e41144e91e74d99e780993",
    sizeMb: 7.3,
    inputSize: 320,
  },
  lite2: {
    variant: "lite2",
    url: "/vendor/models/efficientdet_lite2.float16.v1.tflite",
    sha256: "5d4ebec1029bc9907aeadb9e7b4ac9cb1da6a19d01ad375210a9ae18ba173302",
    sizeMb: 12.1,
    inputSize: 448,
  },
} as const;

/** Reference setting for accuracy comparisons (the design default, 02 §4–§5). */
export const REFERENCE_SETTING = { model: "full", inferenceLongEdge: 1280 } as const;
