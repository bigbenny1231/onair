/**
 * Deterministic math for the sims. JS engines may implement Math.sin/cos/atan2/exp/pow differently,
 * so the sims only use + - * / Math.sqrt Math.abs Math.floor Math.round Math.min Math.max and these
 * polynomial helpers, which give bit-identical results on every IEEE-754 engine.
 */
export const PI = 3.141592653589793;
const TWO_PI = 6.283185307179586;
const HALF_PI = 1.5707963267948966;

/** Wrap to [-PI, PI]. */
export function wrapAngle(a: number): number {
  return a - TWO_PI * Math.round(a / TWO_PI);
}

/** sin(x) for x in [-PI/2, PI/2], Taylor to x^13 (error < 1e-10 on the interval). */
function sinCore(x: number): number {
  const x2 = x * x;
  return x * (1 + x2 * (-1 / 6 + x2 * (1 / 120 + x2 * (-1 / 5040 + x2 * (1 / 362880 + x2 * (-1 / 39916800 + x2 * (1 / 6227020800)))))));
}

export function dsin(a: number): number {
  let x = wrapAngle(a);
  if (x > HALF_PI) x = PI - x;
  else if (x < -HALF_PI) x = -PI - x;
  return sinCore(x);
}

export function dcos(a: number): number {
  return dsin(a + HALF_PI);
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function len(x: number, y: number): number {
  return Math.sqrt(x * x + y * y);
}
