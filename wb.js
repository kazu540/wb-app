// ホワイトバランス自動補正のしくみ（画像処理部分）
// 方針：
//  1. 写真をリニア（光の量に比例する値）に戻してから計算する
//  2. 「白・グレーっぽい部分」を探して、その色から光源の色を推定する
//  3. 夕焼けや電球の雰囲気を消しすぎないよう、補正の強さを調整できるようにする
//  4. 緑〜マゼンタ方向の補正は控えめにする（芝生や木の緑に引っぱられないように）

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
 * 推定した光源と調整値から、R・G・B それぞれにかける倍率を求める。
 * @param {{r,g,b}} est 光源色
 * @param {{strength:number, temp:number, tint:number}} opt
 *   strength 0〜1（1で完全に白くする） / temp -100〜100（+で暖かく） / tint -100〜100（+でマゼンタ寄り）
 */
export function computeGains(est, { strength = 0.85, temp = 0, tint = 0 } = {}) {
  // 光源の色を「色温度（青〜オレンジ）」と「色かぶり（緑〜マゼンタ）」の2方向に分ける
  const u = Math.log(est.r), v = Math.log(est.b); // g=1 の対数色度
  let T = (u - v) / 2;   // + なら暖色（オレンジ）寄りの光
  let M = (u + v) / 2;   // 緑〜マゼンタ方向
  // 極端な推定は抑える（約2300K〜15000K相当）
  T = Math.max(-0.5, Math.min(1.6, T));
  // 太陽光・電球など「自然な光」の並び（黒体放射の軌跡）からのずれだけを色かぶりとみなす
  const locus = -0.1142 * T * T - 0.1854 * T;
  const dev = Math.max(-0.3, Math.min(0.3, M - locus));
  M = locus + dev * 0.6; // 軌跡からのずれ（緑・マゼンタかぶり）は控えめに補正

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
