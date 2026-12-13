// Turbo colormap (Google, Apache-2.0 polynomial approximation) as a 256-entry LUT.
function turbo(x) {
  const r = 34.61 + x * (1172.33 - x * (10793.56 - x * (33300.12 - x * (38394.49 - x * 14825.05))));
  const g = 23.31 + x * (557.33 + x * (1225.33 - x * (3574.96 - x * (1073.77 + x * 707.56))));
  const b = 27.2 + x * (3211.1 - x * (15327.97 - x * (27814 - x * (22569.18 - x * 6838.66))));
  const c = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return [c(r), c(g), c(b)];
}

/** Packed RGBA uint32 LUT (little-endian ABGR) plus rgb triplets. */
export const LUT_RGB = new Uint8Array(256 * 3);
export const LUT32 = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  // Darken the very bottom so the noise floor reads as "night", not blue mush.
  const x = i / 255;
  let [r, g, b] = turbo(x);
  if (x < 0.18) {
    const k = x / 0.18;
    r = Math.round(r * k * 0.6);
    g = Math.round(g * k * 0.7 + 8 * (1 - k));
    b = Math.round(b * k * 0.85 + 14 * (1 - k));
  }
  LUT_RGB[i * 3] = r; LUT_RGB[i * 3 + 1] = g; LUT_RGB[i * 3 + 2] = b;
  LUT32[i] = (255 << 24) | (b << 16) | (g << 8) | r;
}

export function colorIndex(db, min, max) {
  const t = (db - min) / (max - min || 1);
  return t <= 0 ? 0 : t >= 1 ? 255 : (t * 255) | 0;
}

export function cssColor(i) {
  return `rgb(${LUT_RGB[i * 3]},${LUT_RGB[i * 3 + 1]},${LUT_RGB[i * 3 + 2]})`;
}
