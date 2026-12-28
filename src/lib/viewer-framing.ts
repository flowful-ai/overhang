// Camera framing math for the 3D viewer, kept free of three.js so it can be
// unit tested in a node environment.

// Below this much free width the part would be framed too small to be useful,
// so it is centered in the full viewport, behind the overlay, instead.
const MIN_FREE_WIDTH_PX = 320;

/** Left inset (px) the framing should honor, given what is left beside it. */
export function effectiveInset(viewportWidth: number, insetLeft: number): number {
  if (insetLeft <= 0 || viewportWidth - insetLeft < MIN_FREE_WIDTH_PX) return 0;
  return insetLeft;
}

/**
 * Distance at which a sphere fits a free area as tall as the viewport. Fits the
 * narrower of the two FOVs: on a portrait (mobile) viewport the horizontal one
 * is the limit.
 */
export function fitDistance({ radius, vFovDeg, freeWidth, height }: {
  radius: number;
  vFovDeg: number;
  freeWidth: number;
  height: number;
}): number {
  const vFov = vFovDeg * (Math.PI / 180);
  const aspect = freeWidth > 0 && height > 0 ? freeWidth / height : 1;
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
  // 1.2x leaves room for the overlays (gizmo, dimensions, controls hint).
  return (radius / Math.sin(Math.min(vFov, hFov) / 2)) * 1.2;
}
