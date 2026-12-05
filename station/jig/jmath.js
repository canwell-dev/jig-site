// D-357: the reader's own elementary functions, built only from + − × ÷, sqrt and exact bit operations, so every
// engine (V8, SpiderMonkey, JavaScriptCore, .NET in the C# port) computes the same bits; the engines' own Math.sin
// and friends differ in the last bit. Algorithms and coefficients after fdlibm (Sun Microsystems, freely
// distributable); results within a few ulp of the correctly rounded value (test/jmath.test.mjs). Pure, like jig.js.
// The C# port (Jig.Core) translates this file line for line; change both together.

const F64 = new Float64Array(1), U32 = new Uint32Array(F64.buffer); // little-endian: U32[1] is the high word
const hi = (x) => { F64[0] = x; return U32[1] | 0; };
const lo = (x) => { F64[0] = x; return U32[0] >>> 0; };
const make = (h, l) => { U32[1] = h >>> 0; U32[0] = l >>> 0; return F64[0]; };
const withHi = (x, h) => { F64[0] = x; U32[1] = h >>> 0; return F64[0]; };
const withLo0 = (x) => { F64[0] = x; U32[0] = 0; return F64[0]; };

// x · 2^n, exact while the result is normal (fdlibm scalbn).
export function scalbn(x, n) {
  for (; n > 1023; n -= 1023) x *= 8.98846567431158e307; // 2^1023
  for (; n < -1022; n += 1022) x *= 2.2250738585072014e-308; // 2^-1022
  return x * make((n + 1023) << 20, 0);
}

// ---- sin, cos, tan --------------------------------------------------------------------------------------------
// Argument reduction x = k·π/2 + r (fdlibm's medium path: π/2 in three parts); exact for |x| < 2^19·π/2. Larger
// arguments reduce with the same formula, still the same bits everywhere, only less accurate.
const PIO2_1 = 1.57079632673412561417e+00, PIO2_1T = 6.07710050650619224932e-11;
const PIO2_2 = 6.07710050630396597660e-11, PIO2_2T = 2.02226624879595063154e-21;
const PIO2_3 = 2.02226624871116645580e-21, PIO2_3T = 8.47842766036889956997e-32;
const INVPIO2 = 6.36619772367581382433e-01;
function remPio2(x) { // [n, y0, y1]: x = n·π/2 + y0 + y1
  const ax = Math.abs(x);
  if (ax <= 7.85398163397448278999e-01) return [0, x, 0];
  const n = Math.round(ax * INVPIO2) * (x < 0 ? -1 : 1);
  let r = x - n * PIO2_1, w = n * PIO2_1T, y0 = r - w;
  const j = (hi(x) >> 20) & 0x7ff, i = j - ((hi(y0) >> 20) & 0x7ff);
  if (i > 16) { // 2nd iteration: 118 bits
    const t = r; w = n * PIO2_2; r = t - w; w = n * PIO2_2T - ((t - r) - w); y0 = r - w;
    const i2 = j - ((hi(y0) >> 20) & 0x7ff);
    if (i2 > 49) { // 3rd iteration: 151 bits
      const t2 = r; w = n * PIO2_3; r = t2 - w; w = n * PIO2_3T - ((t2 - r) - w); y0 = r - w;
    }
  }
  return [n, y0, (r - y0) - w];
}
const S1 = -1.66666666666666324348e-01, S2 = 8.33333333332248946124e-03, S3 = -1.98412698298579493134e-04,
  S4 = 2.75573137070700676789e-06, S5 = -2.50507602534068634195e-08, S6 = 1.58969099521155010221e-10;
function kSin(x, y) { // |x| <= π/4, y the tail of x
  const z = x * x, v = z * x, r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
  return x - ((z * (0.5 * y - v * r) - y) - v * S1);
}
const C1 = 4.16666666666666019037e-02, C2 = -1.38888888888741095749e-03, C3 = 2.48015872894767294178e-05,
  C4 = -2.75573143513906633035e-07, C5 = 2.08757232129817482790e-09, C6 = -1.13596475577881948265e-11;
function kCos(x, y) {
  const z = x * x, r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6))))), hz = 0.5 * z, w = 1 - hz;
  return w + (((1 - w) - hz) + (z * r - x * y));
}
export function sin(x) {
  if (!Number.isFinite(x)) return NaN;
  const [n, y0, y1] = remPio2(x);
  switch (((n % 4) + 4) % 4) { case 0: return kSin(y0, y1); case 1: return kCos(y0, y1); case 2: return -kSin(y0, y1); default: return -kCos(y0, y1); }
}
export function cos(x) {
  if (!Number.isFinite(x)) return NaN;
  const [n, y0, y1] = remPio2(x);
  switch (((n % 4) + 4) % 4) { case 0: return kCos(y0, y1); case 1: return -kSin(y0, y1); case 2: return -kCos(y0, y1); default: return kSin(y0, y1); }
}
export const tan = (x) => sin(x) / cos(x);

// ---- atan, atan2, asin, acos ----------------------------------------------------------------------------------
const ATANHI = [4.63647609000806093515e-01, 7.85398163397448278999e-01, 9.82793723247329054082e-01, 1.57079632679489655800e+00];
const ATANLO = [2.26987774529616870924e-17, 3.06161699786838301793e-17, 1.39033110312309984516e-17, 6.12323399573676603587e-17];
const AT = [3.33333333333329318027e-01, -1.99999999998764832476e-01, 1.42857142725034663711e-01, -1.11111104054623557880e-01,
  9.09088713343650656196e-02, -7.69187620504482999495e-02, 6.66107313738753120669e-02, -5.83357013379057348645e-02,
  4.97687799461593236017e-02, -3.65315727442169155270e-02, 1.62858201153657823623e-02];
export function atan(x) {
  if (Number.isNaN(x)) return NaN;
  const sgn = x < 0 ? -1 : 1, ax = Math.abs(x);
  if (ax >= 7.3786976294838206464e19) return sgn * (ATANHI[3] + ATANLO[3]); // 2^66
  let id = -1, t = ax;
  if (ax >= 0.4375) {
    if (ax < 1.1875) { if (ax < 0.6875) { id = 0; t = (2 * ax - 1) / (2 + ax); } else { id = 1; t = (ax - 1) / (ax + 1); } }
    else if (ax < 2.4375) { id = 2; t = (ax - 1.5) / (1 + 1.5 * ax); } else { id = 3; t = -1 / ax; }
  } else if (ax < 3.725290298461914e-9) return x; // 2^-28
  const z = t * t, w = z * z;
  const s1 = z * (AT[0] + w * (AT[2] + w * (AT[4] + w * (AT[6] + w * (AT[8] + w * AT[10])))));
  const s2 = w * (AT[1] + w * (AT[3] + w * (AT[5] + w * (AT[7] + w * AT[9]))));
  if (id < 0) return sgn * (t - t * (s1 + s2));
  return sgn * (ATANHI[id] - ((t * (s1 + s2) - ATANLO[id]) - t));
}
const PI = 3.1415926535897931160e+00, PI_LO = 1.2246467991473531772e-16;
export function atan2(y, x) {
  if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
  if (x === 1) return atan(y);
  if (y === 0) return Object.is(x, -0) || x < 0 ? (Object.is(y, -0) ? -PI : PI) : y;
  if (x === 0) return y < 0 ? -PI / 2 : PI / 2;
  if (!Number.isFinite(x)) {
    if (!Number.isFinite(y)) return (y < 0 ? -1 : 1) * (x > 0 ? PI / 4 : 3 * PI / 4);
    return x > 0 ? (y < 0 ? -0 : 0) : (y < 0 ? -PI : PI);
  }
  if (!Number.isFinite(y)) return y < 0 ? -PI / 2 : PI / 2;
  const z = atan(Math.abs(y / x)); // shortcut: fdlibm's exponent-gap cases left out; same bits everywhere, a little less accurate far off
  if (x > 0) return y < 0 ? -z : z;
  return y < 0 ? -(PI - (z - PI_LO)) : PI - (z - PI_LO);
}
export const asin = (x) => (Math.abs(x) > 1 ? NaN : atan2(x, Math.sqrt((1 - x) * (1 + x))));
export const acos = (x) => (Math.abs(x) > 1 ? NaN : atan2(Math.sqrt((1 - x) * (1 + x)), x));

// ---- exp, log, log2, pow --------------------------------------------------------------------------------------
const LN2_HI = 6.93147180369123816490e-01, LN2_LO = 1.90821492927058770002e-10, INVLN2 = 1.44269504088896338700e+00;
const P1 = 1.66666666666666019037e-01, P2 = -2.77777777770155933842e-03, P3 = 6.61375632143793436117e-05,
  P4 = -1.65339022054652515390e-06, P5 = 4.13813679705723846039e-08;
export function exp(x) {
  if (Number.isNaN(x)) return NaN;
  if (x > 7.09782712893383973096e+02) return Infinity;
  if (x < -7.45133219101941108420e+02) return 0;
  const ax = Math.abs(x);
  let k = 0, h = x, l = 0;
  if (ax > 0.5 * LN2_HI) {
    k = ax < 1.5 * LN2_HI ? (x < 0 ? -1 : 1) : Math.trunc(INVLN2 * x + (x < 0 ? -0.5 : 0.5));
    h = x - k * LN2_HI; l = k * LN2_LO;
  } else if (ax < 3.725290298461914e-9) return 1 + x;
  const r = h - l, t = r * r, c = r - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
  const y = 1 - ((l - (r * c) / (2 - c)) - h);
  return k === 0 ? y : scalbn(y, k);
}
const LG1 = 6.666666666666735130e-01, LG2 = 3.999999999940941908e-01, LG3 = 2.857142874366239149e-01, LG4 = 2.222219843214978396e-01,
  LG5 = 1.818357216161805012e-01, LG6 = 1.531383769920937332e-01, LG7 = 1.479819860511658591e-01;
// [k, f, hfsq, R]: x = 2^k · (1 + f), f in [√2/2 − 1, √2 − 1), and the log1p kernel's parts, for log and log2.
function logParts(x) {
  let hx = hi(x), k = 0;
  if (hx < 0x00100000) { k -= 54; x *= 18014398509481984; hx = hi(x); } // subnormal: scale up by 2^54
  k += (hx >> 20) - 1023; hx &= 0x000fffff;
  const i = (hx + 0x95f64) & 0x100000;
  x = withHi(x, hx | (i ^ 0x3ff00000)); k += i >> 20; // x or x/2 into [√2/2, √2)
  const f = x - 1, s = f / (2 + f), z = s * s, w = z * z;
  const R = z * (LG1 + w * (LG3 + w * (LG5 + w * LG7))) + w * (LG2 + w * (LG4 + w * LG6));
  return [k, f, s, R];
}
export function log(x) {
  if (Number.isNaN(x) || x < 0) return NaN;
  if (x === 0) return -Infinity;
  if (x === Infinity) return Infinity;
  const [k, f, s, R] = logParts(x), hfsq = 0.5 * f * f;
  return k * LN2_HI - ((hfsq - (s * (hfsq + R) + k * LN2_LO)) - f);
}
export function log2(x) { // exact at powers of two (fdlibm e_log2)
  if (Number.isNaN(x) || x < 0) return NaN;
  if (x === 0) return -Infinity;
  if (x === Infinity) return Infinity;
  const [k, f, s, R] = logParts(x);
  if (f === 0) return k;
  const hfsq = 0.5 * f * f, fh = withLo0(f - hfsq), fl = (f - fh) - hfsq + s * (hfsq + R);
  return k + (fh * 1.44269504072144627571e+00 + (fl * 1.44269504072144627571e+00 + (fh + fl) * 1.67517131648865118353e-10));
}
// x^y: whole exponents up to 64 by repeated squaring (exact where the product is), √ for halves, else exp(y·log x).
export function pow(x, y) {
  if (y === 0) return 1;
  if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
  if (Number.isInteger(y) && Math.abs(y) <= 64) {
    let r = 1, b = x, e = Math.abs(y);
    for (; e > 0; e >>= 1) { if (e & 1) r *= b; b *= b; }
    return y < 0 ? 1 / r : r;
  }
  if (y === 0.5) return x < 0 ? NaN : Math.sqrt(x);
  if (x === 0) return y > 0 ? 0 : Infinity;
  if (x < 0) return NaN; // a non-whole power of a negative number
  return exp(y * log(x));
}
export const exp2 = (x) => pow(2, x);

// √(Σ x²), scaled by the largest |x| and summed with Kahan's compensation (V8's Math.hypot, in plain arithmetic):
// no overflow or underflow, and the same bits everywhere.
export function hypot(...xs) {
  let max = 0, nan = false;
  for (const x of xs) { const a = Math.abs(x); if (a === Infinity) return Infinity; if (Number.isNaN(a)) nan = true; else if (a > max) max = a; }
  if (nan) return NaN;
  if (max === 0) return 0;
  let sum = 0, comp = 0;
  for (const x of xs) {
    const n = x / max, summand = n * n - comp, prelim = sum + summand;
    comp = (prelim - sum) - summand;
    sum = prelim;
  }
  return Math.sqrt(sum) * max;
}
