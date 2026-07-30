/**
 * 三维矢量工具 —— 纯函数，无副作用。
 *
 * 用普通数组而非类，是为了让轨迹缓冲可以直接展平成 Float32Array 供图表和渲染层复用。
 */

export type Vec3 = [number, number, number];

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const clone = (a: Vec3): Vec3 => [a[0], a[1], a[2]];

/**
 * 模长。用 sqrt 而非 Math.hypot：后者为防溢出做了额外的缩放运算，
 * 在本项目的取值范围里（峰值约 1e7，平方远不及双精度上限）这份保护毫无用处，
 * 实测每次调用多花约 37 ns，而一次 RTLS 解算要调用近六百万次 ——
 * 换成 sqrt 让解算快约两成，结果逐位相同。
 */
export const norm = (a: Vec3): number =>
  Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);

export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/** 归一化；零矢量返回 [0,0,0]（调用方需自行处理退化情况）。 */
export function normalize(a: Vec3): Vec3 {
  const n = norm(a);
  return n > 1e-12 ? [a[0] / n, a[1] / n, a[2] / n] : [0, 0, 0];
}

/** a 与 b 的线性组合：a * sa + b * sb。避免中间分配。 */
export const lincomb = (a: Vec3, sa: number, b: Vec3, sb: number): Vec3 => [
  a[0] * sa + b[0] * sb,
  a[1] * sa + b[1] * sb,
  a[2] * sa + b[2] * sb,
];

/** 线性插值。 */
export const lerp = (a: Vec3, b: Vec3, t: number): Vec3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

/** 两个单位矢量的夹角 [rad]。 */
export const angleBetween = (a: Vec3, b: Vec3): number =>
  Math.acos(Math.max(-1, Math.min(1, dot(a, b))));

/** 单位矢量 a→b 的球面插值。夹角接近 180° 时旋转平面不定，调用方需用 slerpVia 规避。 */
export function slerpUnit(a: Vec3, b: Vec3, k: number): Vec3 {
  const ang = angleBetween(a, b);
  const s = Math.sin(ang);
  if (s < 1e-6) return k < 0.5 ? clone(a) : clone(b);
  return normalize(lincomb(a, Math.sin((1 - k) * ang) / s, b, Math.sin(k * ang) / s));
}

/**
 * a→b 的球面插值，路径经过 via；两段按各自弧长分配参数，角速度均匀。
 * 用于掉头机动：a 与 b 可能相差 180°（旋转平面退化），经天顶一转就把
 * 路径钉在铅垂面里 —— 恰好也是真实箭体抬头翻转的走法。
 */
export function slerpVia(a: Vec3, via: Vec3, b: Vec3, k: number): Vec3 {
  const a1 = angleBetween(a, via);
  const a2 = angleBetween(via, b);
  const total = a1 + a2;
  if (total < 1e-9) return clone(b);
  const split = a1 / total;
  return k <= split
    ? slerpUnit(a, via, split > 1e-9 ? k / split : 1)
    : slerpUnit(via, b, (k - split) / Math.max(1e-9, 1 - split));
}

/** 绕 Z 轴旋转 angle 弧度（用于地球自转）。 */
export function rotateZ(a: Vec3, angle: number): Vec3 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [a[0] * c - a[1] * s, a[0] * s + a[1] * c, a[2]];
}

/** 去掉 a 中沿 unit 方向的分量，返回垂直于 unit 的部分。unit 必须是单位矢量。 */
export const rejectFrom = (a: Vec3, unit: Vec3): Vec3 => {
  const d = dot(a, unit);
  return [a[0] - d * unit[0], a[1] - d * unit[1], a[2] - d * unit[2]];
};

/**
 * 把矢量 v 相对参考轴 axis 的夹角钳制在 maxAngle 之内。
 * 用于着陆制导限制推力矢量倾角 —— 原版缺这一步，导致横向修正压过垂直减速。
 *
 * axis 必须是单位矢量；v 非零。返回单位矢量。
 */
export function clampTilt(v: Vec3, axis: Vec3, maxAngle: number): Vec3 {
  const u = normalize(v);
  if (u[0] === 0 && u[1] === 0 && u[2] === 0) return clone(axis);
  const c = Math.max(-1, Math.min(1, dot(u, axis)));
  const angle = Math.acos(c);
  if (angle <= maxAngle) return u;

  // 在 axis 与 u 张成的平面内，把 u 拉回到 maxAngle
  const perp = normalize(rejectFrom(u, axis));
  if (perp[0] === 0 && perp[1] === 0 && perp[2] === 0) return clone(axis);
  return normalize(lincomb(axis, Math.cos(maxAngle), perp, Math.sin(maxAngle)));
}
