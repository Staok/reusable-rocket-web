/**
 * 物理常量与环境模型 —— 每个数字都可溯源。
 *
 * 坐标系：本模拟在 **ECI 地心惯性系** 中积分 —— 原点在地心，不随地球自转。
 *   · 发射场在 t 时刻的 ECI 位置 = Rz(ω·t) · ECEF 位置
 *   · 起飞瞬间火箭继承发射场的牵连速度（赤道约 465 m/s 向东）
 *   自转可通过参数关闭，用于对比"自转带来多少免费速度增量"。
 *
 * 数据来源
 *   [WGS84]   NIMA TR8350.2《World Geodetic System 1984》第 3 版：
 *             GM = 3.986004418×10¹⁴ m³/s²、ω = 7.292115×10⁻⁵ rad/s
 *   [IUGG]    国际大地测量与地球物理学联合会平均地球半径 R₁ = 6371.0088 km
 *   [ISO]     ISO 80000-3 标准重力加速度 g₀ = 9.80665 m/s²
 *   [US1976]  NOAA/NASA/USAF《U.S. Standard Atmosphere, 1976》(NASA-TM-X-74335)
 *             表 I 的 7 段基准高度、温度梯度、基准压强；
 *             R* = 8.31432 J/(mol·K)、M₀ = 28.9644 g/mol ⇒ R = 287.0528 J/(kg·K)
 *   [FAI]     国际航空联合会以 100 km 为大气与太空的分界（卡门线）
 */

/** 地球半径 [m]：[IUGG] 平均半径取整（球体近似，忽略扁率与 J₂） */
export const EARTH_RADIUS = 6_371_000;
/** 地球引力常数 GM [m³/s²] —— [WGS84] */
export const MU_EARTH = 3.986004418e14;
/** 地球自转角速度 [rad/s]（恒星日）—— [WGS84] */
export const EARTH_ANGULAR_VELOCITY = 7.292115e-5;
/** 标准重力加速度 [m/s²]，用于 Isp → 有效排气速度换算 —— [ISO] */
export const G0 = 9.80665;

/** 卡门线 [m] —— [FAI]。仅用于展示"已进入太空"，不参与物理判据。 */
export const KARMAN_LINE = 100_000;

/** 干空气比气体常数 [J/(kg·K)]：通用气体常数 ÷ 空气摩尔质量 —— [US1976] */
const R_AIR = 287.0528;
/** 空气比热比，用于声速 */
const GAMMA = 1.4;

/**
 * [US1976] 表 I 的分层基准：基准位势高度 h [m]、基准温度 T [K]、
 * 温度梯度 L [K/m]、基准压强 p [Pa]。
 *
 * 密度**不单独存表**，而是由理想气体状态方程 ρ = p/(RT) 导出。
 * 这样温度、压强、密度三个剖面天然自洽，层界处连续 —— 上一版用 8 个
 * 手工拟合的标高做纯指数衰减，在 11 km 层界处密度有 9% 的跳变。
 */
const LAYERS: ReadonlyArray<{ h: number; T: number; L: number; p: number }> = [
  { h: 0, T: 288.15, L: -0.0065, p: 101_325 },
  { h: 11_000, T: 216.65, L: 0, p: 22_632.1 },
  { h: 20_000, T: 216.65, L: 0.001, p: 5_474.89 },
  { h: 32_000, T: 228.65, L: 0.0028, p: 868.019 },
  { h: 47_000, T: 270.65, L: 0, p: 110.906 },
  { h: 51_000, T: 270.65, L: -0.0028, p: 66.9389 },
  { h: 71_000, T: 214.65, L: -0.002, p: 3.95642 },
];

/** [US1976] 的模型顶界（位势高度）及其基准状态。 */
const MODEL_TOP = 84_852;
const TOP_T = 186.946;
const TOP_P = 0.37338;

/**
 * 参与受力计算的大气上界 [m]。顶界以上按 186.946 K 的等温标高外推，
 * 到 140 km 时 ρ ≈ 3×10⁻¹⁰ kg/m³，即使以 8 km/s 掠过动压也不足 0.01 Pa，
 * 因此在此截断为 0，既省掉轨道段的无谓计算，又不引入可观的物理误差。
 */
export const ATMOSPHERE_TOP = 140_000;

/** 找到高度所属的基准层。 */
function layerAt(h: number): { h: number; T: number; L: number; p: number } {
  for (let i = LAYERS.length - 1; i > 0; i--) {
    if (h >= LAYERS[i].h) return LAYERS[i];
  }
  return LAYERS[0];
}

/**
 * 单条缓存的大气状态。
 *
 * 一个积分步里，derivative / dragAccel / thrustAt / ispAt / machNumber 会拿
 * **同一个**高度反复查大气：实测一次 RTLS 解算里 pressure() 被调用 345 万次、
 * layerAt() 553 万次，而 derivative() 只有 95 万次，整条 CPU 剖面里 pressure
 * 自身就占 22.6%。这些调用的参数完全相同，命中率接近 100%，
 * 一次 layerAt + 一次幂运算就够服务全部消费者。
 *
 * 缓存不改变任何返回值 —— 同一输入仍然得到同一输出，只是不再重算。
 */
let cachedAlt = NaN;
let cachedT = LAYERS[0].T;
let cachedP = LAYERS[0].p;

function evaluate(altitude: number): void {
  if (altitude === cachedAlt) return;
  cachedAlt = altitude;

  // 温度：[US1976] 分段线性；顶界以上按 186.946 K 等温外推
  const h = Math.min(MODEL_TOP, Math.max(0, altitude));
  const b = layerAt(h);
  cachedT = b.T + b.L * (h - b.h);

  // 压强：[US1976] 的闭式解 —— 梯度层 p = p_b·(T/T_b)^(−g₀/(R·L))，
  // 等温层 p = p_b·exp(−g₀·(h−h_b)/(R·T_b))。用表中公布的基准压强作层界起点，
  // 因此各层界与官方表逐位吻合。
  if (altitude >= ATMOSPHERE_TOP) cachedP = 0;
  else if (altitude > MODEL_TOP) {
    cachedP = TOP_P * Math.exp((-G0 * (altitude - MODEL_TOP)) / (R_AIR * TOP_T));
  } else if (b.L === 0) {
    cachedP = b.p * Math.exp((-G0 * (h - b.h)) / (R_AIR * b.T));
  } else {
    cachedP = b.p * (cachedT / b.T) ** (-G0 / (R_AIR * b.L));
  }
}

/** 大气温度 [K]。 */
export function temperature(altitude: number): number {
  evaluate(altitude);
  return cachedT;
}

/** 大气压强 [Pa]。 */
export function pressure(altitude: number): number {
  evaluate(altitude);
  return cachedP;
}

/** 大气密度 [kg/m³]，由状态方程 ρ = p/(R·T) 导出。 */
export function density(altitude: number): number {
  evaluate(altitude);
  return cachedP > 0 ? cachedP / (R_AIR * cachedT) : 0;
}

/** 声速 [m/s]：a = √(γRT)。 */
export function speedOfSound(altitude: number): number {
  evaluate(altitude);
  return Math.sqrt(GAMMA * R_AIR * cachedT);
}

/** 马赫数。声速恒 > 0，无需特判。 */
export const machNumber = (speed: number, altitude: number): number =>
  speed / speedOfSound(altitude);

/**
 * 大气压与海平面之比，用于发动机推力/比冲的背压修正。
 * 火箭发动机的推力 F = ṁ·v_e + A_e·(p_e − p_a)，随环境压强线性变化，
 * 因此这个比值就是海平面值与真空值之间的插值系数。
 */
export function pressureRatio(altitude: number): number {
  evaluate(altitude);
  return cachedP / LAYERS[0].p;
}

/**
 * 阻力系数对马赫数的相对变化（跨声速阻力峰）。
 *
 * 形状取自细长旋成体的经典 Cd(M) 走势：亚声速平坦、Mach 1 附近因激波阻力
 * 骤升到约 2.4 倍、随后随马赫数缓降。绝对值由参数「阻力系数」给定，
 * 本表只负责相对变化，故归一到 Mach 0 处为 1.0。
 * 这是**工程近似**，不是某型火箭的实测风洞数据。
 */
// 拆成两条扁平数组而不是元组数组：这个函数每次解算要跑近百万次，
// 元组解构会为每次比较建一个中间对象，实测占到 CPU 剖面的 7.7%。
const CD_MACH = new Float64Array([0.0, 0.5, 0.8, 1.0, 1.2, 2.0, 3.0, 5.0, 10.0]);
const CD_VALUE = new Float64Array([0.30, 0.30, 0.42, 0.72, 0.68, 0.48, 0.38, 0.32, 0.30]);
const CD_LAST = CD_MACH.length - 1;
const CD_REFERENCE = CD_VALUE[0];

/** 按马赫数插值得到相对阻力系数（再乘以外形的 Cd 基准值）。 */
export function dragCoefficientFactor(mach: number): number {
  const m = Math.max(0, Math.min(CD_MACH[CD_LAST], mach));
  for (let i = 1; i <= CD_LAST; i++) {
    const m1 = CD_MACH[i];
    if (m <= m1) {
      const m0 = CD_MACH[i - 1];
      const c0 = CD_VALUE[i - 1];
      const t = m1 === m0 ? 0 : (m - m0) / (m1 - m0);
      return (c0 + (CD_VALUE[i] - c0) * t) / CD_REFERENCE;
    }
  }
  return CD_VALUE[CD_LAST] / CD_REFERENCE;
}
