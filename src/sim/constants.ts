/**
 * 物理常量与环境模型。
 *
 * 坐标系说明（与原 Python 版的关键差异）：
 *   本模拟在 **ECI 地心惯性系** 中积分 —— 原点在地心，不随地球自转。
 *   原版代码把同一套坐标称作 ECEF（地固系）却没有科氏力/离心项，
 *   命名与物理不符。这里改用正确的名字，并显式建模地球自转：
 *     · 发射场在 t 时刻的 ECI 位置 = Rz(ω·t) · ECEF 位置
 *     · 起飞瞬间火箭继承发射场的牵连速度（赤道约 465 m/s 向东）
 *   自转可通过参数关闭，用于对比"自转带来多少免费速度增量"。
 */

/** 地球半径 [m]（球体近似，忽略扁率） */
export const EARTH_RADIUS = 6_371_000;
/** 地球引力常数 GM [m³/s²]（WGS-84） */
export const MU_EARTH = 3.986004418e14;
/** 地球自转角速度 [rad/s]（恒星日） */
export const EARTH_ANGULAR_VELOCITY = 7.292115e-5;
/** 标准重力加速度 [m/s²]，用于 Isp → 有效排气速度换算 */
export const G0 = 9.80665;

/** 海平面大气密度 [kg/m³] */
export const RHO_SEA_LEVEL = 1.225;
/** 卡门线 [m]：以上视为真空 */
export const KARMAN_LINE = 100_000;
/** 干空气气体常数 [J/(kg·K)] */
const R_AIR = 287.053;
/** 海平面标准大气压 [Pa] */
const P_SEA_LEVEL = 101_325;

/**
 * 分层等温大气：每层给出基准高度、基准密度、标高。
 * 比原版的单一指数模型准确得多 —— 单一标高 8500 m 在 50 km 处会把密度高估近百倍，
 * 直接影响再入减速和最大动压的位置。
 */
const LAYERS: ReadonlyArray<{ h: number; rho: number; scale: number }> = [
  { h: 0, rho: 1.225, scale: 8440 },
  { h: 11_000, rho: 0.3639, scale: 6350 },
  { h: 20_000, rho: 0.0880, scale: 7360 },
  { h: 32_000, rho: 0.0132, scale: 9070 },
  { h: 47_000, rho: 0.00143, scale: 11_050 },
  { h: 51_000, rho: 0.000861, scale: 8180 },
  { h: 71_000, rho: 0.0000642, scale: 6570 },
  { h: 86_000, rho: 0.00000651, scale: 5500 },
];

/** 大气密度 [kg/m³]，高度低于 0 按海平面处理，高于卡门线返回 0。 */
export function density(altitude: number): number {
  if (altitude >= KARMAN_LINE) return 0;
  if (altitude <= 0) return RHO_SEA_LEVEL;
  let layer = LAYERS[0];
  for (let i = LAYERS.length - 1; i >= 0; i--) {
    if (altitude >= LAYERS[i].h) {
      layer = LAYERS[i];
      break;
    }
  }
  return layer.rho * Math.exp(-(altitude - layer.h) / layer.scale);
}

/** 1976 标准大气的温度剖面 [K]，分段线性。 */
function temperature(altitude: number): number {
  const h = Math.max(0, altitude);
  if (h < 11_000) return 288.15 - 0.0065 * h;
  if (h < 20_000) return 216.65;
  if (h < 32_000) return 216.65 + 0.001 * (h - 20_000);
  if (h < 47_000) return 228.65 + 0.0028 * (h - 32_000);
  if (h < 51_000) return 270.65;
  if (h < 71_000) return 270.65 - 0.0028 * (h - 51_000);
  return 214.65;
}

/** 声速 [m/s]。 */
export const speedOfSound = (altitude: number): number =>
  Math.sqrt(1.4 * R_AIR * temperature(altitude));

/** 马赫数。声速恒 > 0，无需特判。 */
export const machNumber = (speed: number, altitude: number): number =>
  speed / speedOfSound(altitude);

/**
 * 大气压与海平面之比，用于发动机推力/比冲的背压修正。
 * 原版按高度在 0~50 km 间线性插值，在 10 km 处会把背压低估约一倍；
 * 这里用 p = ρRT 从分层大气直接算，物理上正确且零额外参数。
 */
export function pressureRatio(altitude: number): number {
  if (altitude >= KARMAN_LINE) return 0;
  const h = Math.max(0, altitude);
  return (density(h) * R_AIR * temperature(h)) / P_SEA_LEVEL;
}

/** 阻力系数 Cd 对马赫数的插值表（跨声速阻力峰）。 */
const CD_TABLE: ReadonlyArray<readonly [number, number]> = [
  [0.0, 0.30], [0.5, 0.30], [0.8, 0.42], [1.0, 0.72],
  [1.2, 0.68], [2.0, 0.48], [3.0, 0.38], [5.0, 0.32], [10.0, 0.30],
];

/** 按马赫数插值得到相对阻力系数（再乘以外形的 Cd 基准值）。 */
export function dragCoefficientFactor(mach: number): number {
  const m = Math.max(0, Math.min(10, mach));
  for (let i = 1; i < CD_TABLE.length; i++) {
    const [m1, c1] = CD_TABLE[i];
    if (m <= m1) {
      const [m0, c0] = CD_TABLE[i - 1];
      const t = m1 === m0 ? 0 : (m - m0) / (m1 - m0);
      return (c0 + (c1 - c0) * t) / 0.3; // 归一到 Mach 0 时为 1.0
    }
  }
  return CD_TABLE[CD_TABLE.length - 1][1] / 0.3;
}
