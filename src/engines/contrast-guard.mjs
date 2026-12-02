/**
 * contrast-guard — Pure WCAG 2.1 + Perceptual CIELAB Delta-E Math Engine
 * Synced from https://github.com/JavierFrancoLeal/contrast-guard (Node >= 18 compatible,
 * zero DOM/CDP string duplication per Solow Gate).
 */

/**
 * @forensic-contract
 * @id GOV-CTG-001
 * @origin CoDesigned-With-Founder
 * @invariant Parses #rgb/#rgba/#rrggbb/#rrggbbaa/rgb()/rgba() into clamped [r,g,b,a] or null
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test parseColor("#ffffff") -> [255, 255, 255, 1]
 */
export function parseColor(str) {
  if (!str || typeof str !== "string") return null;
  const s = str.trim();

  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (!/^[0-9a-f]+$/i.test(hex)) return null;
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
        1,
      ];
    }
    if (hex.length === 4) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
        parseInt(hex[3] + hex[3], 16) / 255,
      ];
    }
    if (hex.length === 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        1,
      ];
    }
    if (hex.length === 8) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        parseInt(hex.slice(6, 8), 16) / 255,
      ];
    }
    return null;
  }

  const m = s.match(
    /^rgba?\(\s*(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)(?:[,/\s]+(\d+(?:\.\d+)?%?))?\s*\)$/i
  );
  if (!m) return null;
  let alpha = 1;
  if (m[4] !== undefined) {
    alpha = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : Number(m[4]);
  }
  const clamp255 = (n) => Math.max(0, Math.min(255, Number(n)));
  return [clamp255(m[1]), clamp255(m[2]), clamp255(m[3]), Math.max(0, Math.min(1, alpha))];
}

export function parseGradientStops(bgImg) {
  if (!bgImg || bgImg === "none" || !bgImg.includes("gradient")) return [];
  const stops = [];
  const re =
    /rgba?\(\s*\d+(?:\.\d+)?[,\s]+\d+(?:\.\d+)?[,\s]+\d+(?:\.\d+)?(?:[,/\s]+\d+(?:\.\d+)?%?)?\s*\)|#[0-9a-f]{3,8}\b/gi;
  let m;
  while ((m = re.exec(bgImg)) !== null) {
    const c = parseColor(m[0]);
    if (c) stops.push(c);
  }
  return stops;
}

export function compositeOver(fg, bg) {
  const a = fg[3];
  const inv = 1 - a;
  return [fg[0] * a + bg[0] * inv, fg[1] * a + bg[1] * inv, fg[2] * a + bg[2] * inv, 1];
}

export function srgbToLinear(c) {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(rgb) {
  return (
    0.2126 * srgbToLinear(rgb[0]) +
    0.7152 * srgbToLinear(rgb[1]) +
    0.0722 * srgbToLinear(rgb[2])
  );
}

export function contrastRatio(fg, bg, backdrop = [255, 255, 255, 1]) {
  const effBg = bg[3] !== undefined && bg[3] < 1 ? compositeOver(bg, backdrop) : bg;
  const effFg = fg[3] !== undefined && fg[3] < 1 ? compositeOver(fg, effBg) : fg;
  const l1 = relativeLuminance(effFg);
  const l2 = relativeLuminance(effBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function rgbToLab(rgb) {
  const r = srgbToLinear(rgb[0]);
  const g = srgbToLinear(rgb[1]);
  const b = srgbToLinear(rgb[2]);
  let x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047;
  let y = (r * 0.2126 + g * 0.7152 + b * 0.0722) / 1.0;
  let z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  x = f(x);
  y = f(y);
  z = f(z);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

export function deltaE(rgb1, rgb2) {
  const a = rgbToLab(rgb1);
  const b = rgbToLab(rgb2);
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/**
 * @forensic-contract
 * @id GOV-CTG-002
 * @origin CoDesigned-With-Founder
 * @invariant Deterministic WCAG 2.1 contrast ratio (>=4.5 normal / >=3.0 large) and CIELAB Delta-E
 * @blast-radius pure, zero-network, no-fs, no-shell
 * @golden-test auditColorPair({ fg: "#0f172a", bg: "#ffffff" }).pass -> true
 */
export function auditColorPair({
  fg,
  bg,
  backdrop = "#ffffff",
  isLargeText = false,
  minNormal = 4.5,
  minLarge = 3.0,
}) {
  const fgRgba = typeof fg === "string" ? parseColor(fg) : fg;
  if (!fgRgba) throw new Error(`Invalid foreground color: ${fg}`);
  const backdropRgba = typeof backdrop === "string" ? parseColor(backdrop) : backdrop;
  if (!backdropRgba) throw new Error(`Invalid backdrop color: ${backdrop}`);

  let bgCandidates = [];
  if (typeof bg === "string" && bg.includes("gradient")) {
    bgCandidates = parseGradientStops(bg);
  } else {
    const parsed = typeof bg === "string" ? parseColor(bg) : bg;
    if (parsed) bgCandidates = [parsed];
  }
  if (!bgCandidates.length) throw new Error(`Invalid background color/gradient: ${bg}`);

  const required = isLargeText ? minLarge : minNormal;
  let worstRatio = Infinity;
  let worstBg = bgCandidates[0];
  let worstDeltaE = Infinity;

  for (const rawCand of bgCandidates) {
    const effBg = rawCand[3] !== undefined && rawCand[3] < 1 ? compositeOver(rawCand, backdropRgba) : rawCand;
    const effFg = fgRgba[3] < 1 ? compositeOver(fgRgba, effBg) : fgRgba;
    const ratio = contrastRatio(effFg, effBg);
    const de = deltaE(effFg, effBg);
    if (ratio < worstRatio) {
      worstRatio = ratio;
      worstBg = effBg;
    }
    if (de < worstDeltaE) worstDeltaE = de;
  }

  return {
    pass: worstRatio >= required,
    worstRatio: Number(worstRatio.toFixed(2)),
    requiredRatio: required,
    worstDeltaE: Number(worstDeltaE.toFixed(1)),
    worstBg: worstBg.slice(0, 3).map((x) => Math.round(x)),
  };
}
