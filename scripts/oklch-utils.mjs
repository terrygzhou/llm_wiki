// OKLab → sRGB color math (D65), used to derive sRGB hex values for PWA
// manifest colors and to audit WCAG contrast of the design token pairs.
// References: https://www.w3.org/TR/color-2021/ (OKLab), BRADFORD transform.

// Fused LMS → linear sRGB matrix (Bradford LMS + D65 sRGB spec matrix combined,
// as in Björnson's Oklab reference implementation; white (1,1,1) → (1,1,1)).
const LMS_TO_SRGB_LINEAR = [
  4.076741861045642, -3.307913915544928, 0.23117208371722055,
 -1.2684382838037956, 2.6097516832339848, -0.3413133994301889,
 -0.0041960863437017, -0.7038103645187659, 1.7079858839262557,
];

function matrixVector(M, v) {
  return [
    M[0] * v[0] + M[1] * v[1] + M[2] * v[2],
    M[3] * v[0] + M[4] * v[1] + M[5] * v[2],
    M[6] * v[0] + M[7] * v[1] + M[8] * v[2],
  ];
}

/**
 * @param {number} L 0..1 OKLab lightness
 * @param {number} a
 * @param {number} b
 * @param {number|null} alpha 0..1
 * @returns {number[]} [r, g, b, a] 0..255 sRGB (out-of-gamut clamped)
 */
export function oklchToRgb(L, a, b, alpha = 1) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1056680491 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const lms = [l_ * l_ * l_, m_ * m_ * m_, s_ * s_ * s_];
  const rgbLin = matrixVector(LMS_TO_SRGB_LINEAR, lms);
  const gamma = (c) => {
    const v = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(Math.max(0, c), 1 / 2.4) - 0.055;
    return Math.max(0, Math.min(1, v));
  };
  const to255 = (c) => Math.round(gamma(c) * 255);
  return [to255(rgbLin[0]), to255(rgbLin[1]), to255(rgbLin[2]), alpha];
}

export function rgbHex([r, g, b, a = 1]) {
  const h = (n) => n.toString(16).padStart(2, "0").toUpperCase();
  const alphaHex = a < 1 ? h(Math.round(a * 255)) : "";
  return `#${h(r)}${h(g)}${h(b)}${alphaHex}`;
}

/** Relative luminance (WCAG) of an sRGB color. */
export function relLuminance([r, g, b]) {
  const f = (c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/** WCAG 2.x contrast ratio between two sRGB colors (1..21). */
export function contrastRatio(rgb1, rgb2) {
  const L1 = relLuminance(rgb1);
  const L2 = relLuminance(rgb2);
  const [hi, lo] = L1 > L2 ? [L1, L2] : [L2, L1];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Parse an oklch() CSS color, e.g. `oklch(0.16 0.005 260)` or `oklch(1 0 0 / 12%)`.
 * CSS oklch() syntax is (L C H): lightness 0..1, chroma 0..1, hue in degrees.
 * @returns {{L:number,a:number,b:number,alpha:number}|null}
 */
export function parseOklch(css) {
  const m = css.match(/oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+)%?)?\)/);
  if (!m) return null;
  const [, L, C, H, alpha] = m;
  const Lnum = parseFloat(L);
  const chroma = parseFloat(C);
  const hueRad = (parseFloat(H) * Math.PI) / 180;
  const alphaNum = alpha === undefined ? 1 : alpha.endsWith("%") ? parseFloat(alpha) / 100 : parseFloat(alpha);
  return { L: Lnum, a: chroma * Math.cos(hueRad), b: chroma * Math.sin(hueRad), alpha: alphaNum };
}

export function oklchToRgbParsed(css) {
  const p = parseOklch(css);
  if (!p) throw new Error(`unparseable oklch color: ${css}`);
  return oklchToRgb(p.L, p.a, p.b, p.alpha);
}
