// Viewport snapshots attached to a prompt. A full-resolution PNG of a 4K
// canvas is several MB and is resent with the turn, so snapshots are
// downscaled to a JPEG with a bounded long edge (the server caps image size).

export const SNAPSHOT_MAX_EDGE = 1024;
export const SNAPSHOT_JPEG_QUALITY = 0.85;
// JPEG has no alpha: the WebGL canvas is transparent, so paint the viewer's
// background (gray-50 / dark gray-900) under it instead of letting it turn black.
const SNAPSHOT_BACKGROUND = { light: "#f9fafb", dark: "#111827" } as const;

// Output size preserving aspect ratio, never upscaling. Null for a canvas with
// no drawable area. Pure; unit-tested in snapshot.test.ts.
export function snapshotSize(
  width: number,
  height: number,
  maxEdge: number = SNAPSHOT_MAX_EDGE,
): { width: number; height: number } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

// Browser-only: draw the source canvas into a downscaled canvas and encode it.
// cropLeft (CSS px) leaves out the strip kept free for the parameters panel.
export function captureSnapshot(
  source: HTMLCanvasElement,
  { cropLeft, dark }: { cropLeft: number; dark: boolean },
): string | null {
  const left = source.clientWidth > 0 ? Math.round((cropLeft / source.clientWidth) * source.width) : 0;
  const size = snapshotSize(source.width - left, source.height);
  if (!size) return null;
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = dark ? SNAPSHOT_BACKGROUND.dark : SNAPSHOT_BACKGROUND.light;
  ctx.fillRect(0, 0, size.width, size.height);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, left, 0, source.width - left, source.height, 0, 0, size.width, size.height);
  return canvas.toDataURL("image/jpeg", SNAPSHOT_JPEG_QUALITY);
}
