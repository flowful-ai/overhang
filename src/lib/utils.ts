import { z } from "zod";

/**
 * Decode a base64 string to bytes
 */
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binaryString = window.atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

/**
 * Decode a base64 string to a Blob
 */
export function base64ToBlob(base64: string, mimeType: string = "application/octet-stream"): Blob {
  return new Blob([base64ToBytes(base64)], { type: mimeType });
}

/**
 * Application constants
 */
export const APP_CONSTANTS = {
  MAX_PROMPT_LENGTH: 10000,
  MAX_CODE_LENGTH: 50_000,
  STL_MIME_TYPE: "application/sla",
} as const;

/**
 * Target printer build volume (Bambu default, mm, cubic). Single TS source:
 * interpolated into the system prompt (cad-agent.ts) and drawn as the
 * viewer's build plate (ThreeDViewer.tsx). The cad-worker's overflow warnings
 * read BUILD_VOLUME_MM in cad-worker/main.py — keep the two in sync.
 */
export const BUILD_VOLUME_MM = 256;

/**
 * Request body shared by the /api/render-cad and /api/export-3mf routes: a
 * single CadQuery code string bounded by MAX_CODE_LENGTH. Defined once so the
 * two routes can't drift on the validation.
 */
export const CodeBodySchema = z.object({
  code: z.string().min(1, "Missing code").max(APP_CONSTANTS.MAX_CODE_LENGTH),
});

// GPT-6 Luna is the default: 8/8 in the 2026-12-28 evals at the lowest cost per
// design (docs/evals/2026-12-28-model-refresh.md). The others are the current
// model of each family that did well in the 2026-07-02 sweep.
//
// webSearch: whether the model gets OpenRouter web search (options built in
// src/lib/web-search.ts). Enabled only where a live turn confirmed a search AND
// the runCadquery call in the same step:
// - GPT-6 Luna, native: confirmed 2026-12-28 ("Enclosure for a Raspberry Pi 5",
//   cited the mechanical drawing, then called the tool).
// - The others: not tested. Their predecessors were not confirmed either.
//
// temperature: whether OpenRouter lists `temperature` in the model's
// supported_parameters (GET /api/v1/models, checked 2026-12-28). Where it is
// not listed, OpenRouter silently drops it, so the agent turn doesn't send it.
//
// imageInput: whether the model takes images (OpenRouter
// architecture.input_modalities includes "image", checked 2026-12-28). Those
// models get preview images of each render to check their result against the
// request; the others get the text geometry report only.
export const MODELS = [
  { id: "openai/gpt-6-luna", name: "GPT-6 Luna", webSearch: "native", temperature: false, imageInput: true },
  { id: "anthropic/claude-sonnet-5.6", name: "Claude Sonnet 5.6", webSearch: false, temperature: false, imageInput: true },
  { id: "google/gemini-helium", name: "Gemini Helium", webSearch: false, temperature: true, imageInput: true },
  { id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash", webSearch: false, temperature: true, imageInput: true },
] as const;

export const ALLOWED_MODEL_IDS = MODELS.map(m => m.id) as string[];

/** Whether web search is enabled for this model id (see MODELS). Unlisted ids: no. */
export function modelSupportsWebSearch(modelId: string): boolean {
  return MODELS.find((m) => m.id === modelId)?.webSearch === "native";
}

/**
 * Whether the model takes image input (see MODELS). Unlisted ids (eval
 * candidates): no, since an image sent to a text-only model fails the request.
 */
export function modelSupportsImageInput(modelId: string): boolean {
  return MODELS.find((m) => m.id === modelId)?.imageInput ?? false;
}

/** Whether the model accepts a temperature (see MODELS). Unlisted ids (eval candidates): yes. */
export function modelSupportsTemperature(modelId: string): boolean {
  return MODELS.find((m) => m.id === modelId)?.temperature ?? true;
}

/** The requested model when it is on the allowlist, otherwise the default (first) model. */
export function allowedModelId(requested: string | undefined): string {
  return requested && ALLOWED_MODEL_IDS.includes(requested) ? requested : ALLOWED_MODEL_IDS[0];
}

/** UUID v4 used to correlate frontend API requests with cad-worker logs. */
export function generateRequestId(): string {
  return crypto.randomUUID();
}
