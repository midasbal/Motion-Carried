/**
 * The engraved pattern of the print card, drawn from a digest. Every curve is a ring whose radius
 * swings with two waves; the strength, count and phase of each wave come from the digest's own
 * bytes (four bytes to a ring, eight rings for the thirty-two bytes), so the same digest always
 * draws the same picture and a digest that differs in a single byte draws a different one. It is
 * a picture of the digest, not a proof of it: the proof is the recompute.
 */

export const RINGS = 8;
const POINTS = 220;

export interface Ring {
  /** Which ring it is, counted from the inside. */
  readonly id: string;
  readonly order: number;
  /** SVG path data. */
  readonly d: string;
}

/** The rings of the pattern, as SVG path data in a box of `size` units centred on its middle. */
export function patternRings(digest: string, size = 200): readonly Ring[] {
  const clean = digest.toLowerCase().replace(/[^0-9a-f]/g, "");
  const byteAt = (i: number): number => {
    const at = (i * 2) % Math.max(2, clean.length - (clean.length % 2));
    return Number.parseInt(clean.slice(at, at + 2) || "00", 16);
  };
  const half = size / 2;
  const inner = half * 0.46;
  const outer = half * 0.96;
  const rings: Ring[] = [];
  for (let k = 0; k < RINGS; k++) {
    const b0 = byteAt(k * 4);
    const b1 = byteAt(k * 4 + 1);
    const b2 = byteAt(k * 4 + 2);
    const b3 = byteAt(k * 4 + 3);
    // Waves per turn: whole numbers, so the ring closes on itself.
    const w1 = 3 + (b0 % 9);
    const w2 = 2 + (b2 % 12);
    const a1 = 0.05 + (b1 / 255) * 0.1;
    const a2 = 0.02 + (b3 / 255) * 0.07;
    const ph1 = (b1 / 255) * Math.PI * 2;
    const ph2 = (b3 / 255) * Math.PI * 2;
    const base = inner + ((outer - inner) * (k + 0.5)) / RINGS;
    let d = "";
    for (let i = 0; i <= POINTS; i++) {
      const t = (i / POINTS) * Math.PI * 2;
      const r = base * (1 + a1 * Math.sin(w1 * t + ph1) + a2 * Math.sin(w2 * t + ph2));
      const x = half + r * Math.cos(t);
      const y = half + r * Math.sin(t);
      d += `${i === 0 ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}`;
    }
    rings.push({ id: `ring-${k}`, order: k, d: `${d}Z` });
  }
  return rings;
}
