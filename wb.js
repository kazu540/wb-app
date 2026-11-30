// ホワイトバランス自動補正のしくみ（画像処理部分）
// 方針：
//  1. 写真をリニア（光の量に比例する値）に戻してから計算する
//  2. 「白・グレーっぽい部分」を探して、その色から光源の色を推定する
//  3. 夕焼けや電球の雰囲気を消しすぎないよう、補正の強さを調整できるようにする
//  4. 緑〜マゼンタ方向の補正は控えめにする（芝生や木の緑に引っぱられないように）
//  5. 人が写っているときは、肌が自然な色になるように補正量を調整する（肌色ガード）

// sRGB(0-255) → リニア(0-1)
export const S2L = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  S2L[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

// リニア(0-1) → sRGB(0-255)
const L2S_SIZE = 16384;
const L2S = new Uint8ClampedArray(L2S_SIZE + 1);
for (let i = 0; i <= L2S_SIZE; i++) {
  const c = i / L2S_SIZE;
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  L2S[i] = Math.round(s * 255);
}
const enc = (v) => L2S[v <= 0 ? 0 : v >= 1 ? L2S_SIZE : (v * L2S_SIZE + 0.5) | 0];

const lumOf = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/**
 * 光源の色を推定する。
 * @param {Uint8ClampedArray} data RGBA（縮小した画像で十分）
 * @returns {{r:number,g:number,b:number, confidence:number}} 光源色（リニア、緑=1に正規化）
 */
export function estimateIlluminant(data) {
  const n = data.length >> 2;
  const R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n), W = new Float32Array(n);
  let m = 0;
  for (let i = 0; i < n; i++) {
    const r8 = data[i * 4], g8 = data[i * 4 + 1], b8 = data[i * 4 + 2];
    // 白飛び・黒つぶれした部分は色の情報が信用できないので使わない
    if (r8 >= 245 || g8 >= 245 || b8 >= 245) continue;
    const r = S2L[r8], g = S2L[g8], b = S2L[b8];
    const y = lumOf(r, g, b);
    if (y < 0.008 || r < 1e-4 || g < 1e-4 || b < 1e-4) continue;
    R[m] = r; G[m] = g; B[m] = b; W[m] = Math.sqrt(y); m++;
  }
  if (m < 50) return { r: 1, g: 1, b: 1, confidence: 0 };

  // ① Shades of Gray（p=6）：画面全体の色の偏りからざっくり推定
  const p = 6;
  let sr = 0, sg = 0, sb = 0;
  for (let i = 0; i < m; i++) { sr += R[i] ** p; sg += G[i] ** p; sb += B[i] ** p; }
  let est = norm({ r: (sr / m) ** (1 / p), g: (sg / m) ** (1 / p), b: (sb / m) ** (1 / p) });
  const sog = est;

  // ② グレーっぽい画素を探して推定を絞り込む（だんだん条件を厳しくする）
  let confidence = 0;
  for (const sigma of [0.35, 0.22, 0.14, 0.1]) {
    const lr = Math.log(est.r / est.g), lb = Math.log(est.b / est.g);
    let ar = 0, ag = 0, ab = 0, aw = 0, tw = 0;
    for (let i = 0; i < m; i++) {
      const u = Math.log(R[i] / G[i]) - lr;
      const v = Math.log(B[i] / G[i]) - lb;
      const d2 = (u * u + v * v) / (sigma * sigma);
      tw += W[i];
      if (d2 > 9) continue;
      const w = Math.exp(-d2) * W[i];
      const s = 1 / lumOf(R[i], G[i], B[i]); // 明るさをそろえて色だけを平均する
      ar += R[i] * s * w; ag += G[i] * s * w; ab += B[i] * s * w; aw += w;
    }
    confidence = aw / tw;
    if (aw / tw < 0.02) break; // グレーっぽい部分がほとんど無い → ここまでの推定を使う
    est = norm({ r: ar, g: ag, b: ab });
  }
  // グレー部分が少ない写真は、全体推定と混ぜて極端にならないようにする
  const k = Math.min(1, confidence / 0.15);
  est = {
    r: Math.exp(k * Math.log(est.r) + (1 - k) * Math.log(sog.r)),
    g: 1,
    b: Math.exp(k * Math.log(est.b) + (1 - k) * Math.log(sog.b)),
  };
  return { ...est, confidence };
}

function norm(e) { return { r: e.r / e.g, g: 1, b: e.b / e.g }; }

/**
 * 光源色のうち、実際に打ち消す分を「色温度 T」「色かぶり M」の2方向で求める。
 * exact=true（スポイトで指定したとき）は、その色をそのまま打ち消す。
 */
export function illumTM(est, exact = false) {
  const u = Math.log(est.r), v = Math.log(est.b); // g=1 の対数色度
  let T = (u - v) / 2;   // + なら暖色（オレンジ）寄りの光
  let M = (u + v) / 2;   // 緑〜マゼンタ方向
  if (exact) return { T: Math.max(-1, Math.min(2, T)), M: Math.max(-0.6, Math.min(0.6, M)) };
  // 極端な推定は抑える（約2300K〜15000K相当）
  T = Math.max(-0.5, Math.min(1.6, T));
  // 太陽光・電球など「自然な光」の並び（黒体放射の軌跡）からのずれだけを色かぶりとみなす
  const locus = -0.1142 * T * T - 0.1854 * T;
  const dev = Math.max(-0.3, Math.min(0.3, M - locus));
  M = locus + dev * 0.6; // 軌跡からのずれ（緑・マゼンタかぶり）は控えめに補正
  return { T, M };
}

// 自然光で見た人の肌の色の範囲（対数色度）。色白〜濃い肌まで。
const SKIN_BOX = { t0: 0.2, t1: 0.74, m0: 0.03, m1: 0.2 };
const SKIN_CENTER = { T: 0.42, M: 0.1 };

/**
 * 肌色ガード：写真の中から肌らしい部分を探し、補正後の肌が自然な肌色の範囲に
 * 入るように、補正量の調整分（dT, dM）を求める。
 * ベージュの壁をグレーと勘違いして肌が青白くなる、LED照明で肌が緑っぽくなる、などを防ぐ。
 * @param {Uint8ClampedArray} data RGBA（縮小した画像で十分）
 * @param {{r,g,b}} est 推定した光源色
 * @returns {{dT:number, dM:number, frac:number, found:boolean}}
 */
export function skinGuard(data, est) {
  const none = { dT: 0, dM: 0, frac: 0, found: false };
  const { T: iT, M: iM } = illumTM(est);
  // 補正後の色度で、肌の候補になりうる範囲（補正が外れて青白く・緑っぽくなった肌も拾えるよう広め）
  const T0 = 0.06, T1 = 0.95, M0 = -0.04, M1 = 0.4, BIN = 0.03;
  const nT = Math.ceil((T1 - T0) / BIN), nM = Math.ceil((M1 - M0) / BIN);
  const hist = new Float32Array(nT * nM);
  const n = data.length >> 2;
  const pt = new Float32Array(n), pm = new Float32Array(n);
  let valid = 0, cand = 0;
  for (let i = 0; i < n; i++) {
    const r8 = data[i * 4], g8 = data[i * 4 + 1], b8 = data[i * 4 + 2];
    if (r8 >= 245 || g8 >= 245 || b8 >= 245) continue;
    const r = S2L[r8], g = S2L[g8], b = S2L[b8];
    const y = lumOf(r, g, b);
    if (y < 0.008 || r < 1e-4 || g < 1e-4 || b < 1e-4) continue;
    valid++;
    if (y < 0.015) continue; // 暗すぎる部分は肌の判定に使わない
    const u = Math.log(r / g), v = Math.log(b / g);
    const t = (u - v) / 2 - iT, m = (u + v) / 2 - iM;
    if (t < T0 || t >= T1 || m < M0 || m >= M1) continue;
    pt[cand] = t; pm[cand] = m; cand++;
    hist[((t - T0) / BIN | 0) * nM + ((m - M0) / BIN | 0)]++;
  }
  if (valid < 50 || cand < valid * 0.01) return none;

  // いちばん「肌らしい」かたまりを探す（数が多く、肌の範囲に近いもの）
  let best = -1, bt = 0, bm = 0;
  for (let a = 0; a < nT; a++) for (let c = 0; c < nM; c++) {
    let s = 0;
    for (let da = -1; da <= 1; da++) for (let dc = -1; dc <= 1; dc++) {
      const aa = a + da, cc = c + dc;
      if (aa >= 0 && aa < nT && cc >= 0 && cc < nM) s += hist[aa * nM + cc];
    }
    const t = T0 + (a + 0.5) * BIN, m = M0 + (c + 0.5) * BIN;
    const dt = Math.max(0, SKIN_BOX.t0 - t, t - SKIN_BOX.t1), dm = Math.max(0, SKIN_BOX.m0 - m, m - SKIN_BOX.m1);
    s *= Math.exp(-(dt * dt + dm * dm) / (0.15 * 0.15));
    if (s > best) { best = s; bt = t; bm = m; }
  }
  // かたまりの中心を求める
  let st = 0, sm = 0, k = 0;
  for (let i = 0; i < cand; i++) {
    const dt = pt[i] - bt, dm = pm[i] - bm;
    if (dt * dt + dm * dm < 0.1 * 0.1) { st += pt[i]; sm += pm[i]; k++; }
  }
  const frac = k / valid;
  if (frac < 0.015) return none;
  const t = st / k, m = sm / k;

  // 肌の範囲の外なら、範囲の内側（少し中心寄り）へ戻す
  const target = (x, lo, hi, c) => (x < lo ? lo + (c - lo) * 0.5 : x > hi ? hi + (c - hi) * 0.5 : x);
  const w = Math.min(1, (frac - 0.015) / 0.05); // 肌の面積が小さいときは控えめに
  const clamp = (x, a) => Math.max(-a, Math.min(a, x));
  // 暖める方向（青白くなった肌を戻す）はしっかり、冷やす方向は控えめに。
  // 木の家具やオレンジ色の物を肌と見間違えたときに、写真全体を青くしないため。
  const dT = Math.max(-0.06, Math.min(0.3, target(t, SKIN_BOX.t0, SKIN_BOX.t1, SKIN_CENTER.T) - t)) * w;
  const dM = clamp(target(m, SKIN_BOX.m0, SKIN_BOX.m1, SKIN_CENTER.M) - m, 0.15) * w;
  return { dT, dM, frac, found: true };
}

/**
 * 推定した光源と調整値から、R・G・B それぞれにかける倍率を求める。
 * @param {{r,g,b}} est 光源色
 * @param {{strength:number, temp:number, tint:number, skin?:{dT,dM}, exact?:boolean}} opt
 *   strength 0〜1（1で完全に白くする） / temp -100〜100（+で暖かく） / tint -100〜100（+でマゼンタ寄り）
 *   skin 肌色ガードの調整分 / exact スポイトで指定した色をそのまま打ち消す
 */
export function computeGains(est, { strength = 0.85, temp = 0, tint = 0, skin = null, exact = false } = {}) {
  let { T, M } = illumTM(est, exact);
  if (skin) { T -= skin.dT; M -= skin.dM; } // 肌が自然な色になるよう、打ち消す量を調整

  // 対数の倍率：光源の逆をかける
  let lr = -(T + M) * strength;
  let lg = 0;
  let lb = -(-T + M) * strength;

  // 手動の微調整
  const a = temp * 0.004, t = tint * 0.003;
  lr += a + t / 2; lb += -a + t / 2; lg += -t / 2;

  let gr = Math.exp(lr), gg = Math.exp(lg), gb = Math.exp(lb);
  // 明るさが変わらないように、光源の明るさを保つ
  const er = Math.exp(T + M), eb = Math.exp(-T + M);
  const k = lumOf(er, 1, eb) / lumOf(er * gr, gg, eb * gb);
  return { r: gr * k, g: gg * k, b: gb * k };
}

/** 指定した場所の色（RGBA の配列から平均）を光源色とみなす。白飛びが多いときは null。 */
export function sampleIlluminant(data, width, height, x, y, radius) {
  let r = 0, g = 0, b = 0, n = 0, all = 0;
  const x0 = Math.max(0, Math.round(x - radius)), x1 = Math.min(width - 1, Math.round(x + radius));
  const y0 = Math.max(0, Math.round(y - radius)), y1 = Math.min(height - 1, Math.round(y + radius));
  for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) {
    if ((xx - x) ** 2 + (yy - y) ** 2 > radius * radius) continue;
    all++;
    const i = (yy * width + xx) * 4;
    if (data[i] >= 250 || data[i + 1] >= 250 || data[i + 2] >= 250) continue;
    const lr = S2L[data[i]], lg = S2L[data[i + 1]], lb = S2L[data[i + 2]];
    if (lumOf(lr, lg, lb) < 0.005) continue;
    r += lr; g += lg; b += lb; n++;
  }
  if (!all || n < all * 0.5 || g <= 0 || r <= 0 || b <= 0) return null;
  return { r: r / g, g: 1, b: b / g, confidence: 1 };
}

/** 倍率を画像に適用する（data を上書き）。白飛び部分は色が付かないよう保護する。 */
export function applyGains(data, gains) {
  const { r: gr, g: gg, b: gb } = gains;
  for (let i = 0; i < data.length; i += 4) {
    const r8 = data[i], g8 = data[i + 1], b8 = data[i + 2];
    const r0 = S2L[r8], g0 = S2L[g8], b0 = S2L[b8];
    let r = r0 * gr, g = g0 * gg, b = b0 * gb;
    const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
    if (mx > 1) {
      // 1を超えたら色相を保ったまま収め、少し白に寄せる
      const f = Math.min(1, mx - 1);
      r = r / mx + (1 - r / mx) * f;
      g = g / mx + (1 - g / mx) * f;
      b = b / mx + (1 - b / mx) * f;
    }
    // もともと白飛びしていた部分は元のまま（白は白のまま）
    const m8 = r8 > g8 ? (r8 > b8 ? r8 : b8) : (g8 > b8 ? g8 : b8);
    if (m8 > 240) {
      const t = Math.min(1, (m8 - 240) / 14);
      r += (r0 - r) * t; g += (g0 - g) * t; b += (b0 - b) * t;
    }
    data[i] = enc(r); data[i + 1] = enc(g); data[i + 2] = enc(b);
  }
  return data;
}

/** 光源色からおおよその色温度（K）を求める（McCamy の近似式） */
export function estimateCCT(est) {
  const { r, g, b } = est;
  const X = 0.4124 * r + 0.3576 * g + 0.1805 * b;
  const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const Z = 0.0193 * r + 0.1192 * g + 0.9505 * b;
  const s = X + Y + Z;
  const x = X / s, y = Y / s;
  const n = (x - 0.332) / (0.1858 - y);
  const cct = 449 * n ** 3 + 3525 * n ** 2 + 6823.3 * n + 5520.33;
  return Math.max(1500, Math.min(15000, cct));
}
