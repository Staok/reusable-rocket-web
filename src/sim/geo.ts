/**
 * 几何与轨道力学工具：ECI ⇄ ECEF、局部 ENU 坐标系、轨道要素。
 */

import { EARTH_ANGULAR_VELOCITY, EARTH_RADIUS, MU_EARTH } from './constants';
import { cross, norm, normalize, rejectFrom, rotateZ, scale, sub, type Vec3 } from './vec3';

/** 高度（相对球体表面）[m] */
export const altitudeOf = (pos: Vec3): number => norm(pos) - EARTH_RADIUS;

/** 由经纬度与高度生成地固系坐标。 */
export function ecefFromLatLon(latRad: number, lonRad: number, alt = 0): Vec3 {
  const r = EARTH_RADIUS + alt;
  return [
    r * Math.cos(latRad) * Math.cos(lonRad),
    r * Math.cos(latRad) * Math.sin(lonRad),
    r * Math.sin(latRad),
  ];
}

/** 地固系 → 惯性系（t=0 时两系重合）。omega=0 表示关闭自转。 */
export const ecefToEci = (p: Vec3, t: number, omega: number): Vec3 => rotateZ(p, omega * t);

/**
 * 局部东-北-天单位矢量。Z 轴在 ECI/ECEF 中共享，所以这组基在两系中形式一致。
 * 极点附近 east 退化，此处回退到 X 轴以保证正交基有效。
 */
export function enuFrame(pos: Vec3): { east: Vec3; north: Vec3; up: Vec3 } {
  const up = normalize(pos);
  let east = cross([0, 0, 1], up);
  if (norm(east) < 1e-9) east = [1, 0, 0];
  else east = normalize(east);
  const north = cross(up, east);
  return { east, north, up };
}

/** 自转导致的牵连速度（惯性系中随地球一起转的物体的速度）。 */
export const carriedVelocity = (pos: Vec3, omega: number): Vec3 => [
  -omega * pos[1],
  omega * pos[0],
  0,
];

/** 地球自转角速度，按开关返回 0 或真实值。 */
export const omegaFor = (rotationEnabled: boolean): number =>
  rotationEnabled ? EARTH_ANGULAR_VELOCITY : 0;

export interface OrbitElements {
  /** 半长轴 [m]，双曲轨道为负 */
  semiMajorAxis: number;
  eccentricity: number;
  /** 远地点高度 [m]，逃逸轨道为 Infinity */
  apoapsisAlt: number;
  /** 近地点高度 [m]，可为负（意味着弹道会撞地） */
  periapsisAlt: number;
  /** 轨道倾角 [rad] */
  inclination: number;
  /** 环绕周期 [s]，非闭合轨道为 Infinity */
  period: number;
}

/**
 * 由状态矢量解算轨道要素。
 *
 * 原版用 |v| ≥ v_circ 判断"入轨"，这是错的 —— 速度模长达标但方向朝天，
 * 只会画出一条极扁的椭圆再砸回地面。只有近地点高度才能真正定义"入轨"。
 */
export function orbitElements(pos: Vec3, vel: Vec3): OrbitElements {
  const r = norm(pos);
  const v = norm(vel);
  const energy = (v * v) / 2 - MU_EARTH / r;
  const hVec = cross(pos, vel);
  const h = norm(hVec);

  const a = Math.abs(energy) < 1e-12 ? Infinity : -MU_EARTH / (2 * energy);
  const eSq = 1 + (2 * energy * h * h) / (MU_EARTH * MU_EARTH);
  const e = Math.sqrt(Math.max(0, eSq));
  const inclination = h > 1e-9 ? Math.acos(Math.max(-1, Math.min(1, hVec[2] / h))) : 0;

  const bound = Number.isFinite(a) && energy < 0;
  return {
    semiMajorAxis: a,
    eccentricity: e,
    apoapsisAlt: bound ? a * (1 + e) - EARTH_RADIUS : Infinity,
    periapsisAlt: Number.isFinite(a) ? a * (1 - e) - EARTH_RADIUS : -EARTH_RADIUS,
    inclination,
    period: bound ? 2 * Math.PI * Math.sqrt((a * a * a) / MU_EARTH) : Infinity,
  };
}

/** 圆轨道速度 [m/s]。 */
export const circularVelocity = (alt: number): number =>
  Math.sqrt(MU_EARTH / (EARTH_RADIUS + alt));

/** 把任意位置沿径向投到地表。与坐标系无关，输入输出同系。 */
export const surfaceOf = (pos: Vec3): Vec3 => scale(normalize(pos), EARTH_RADIUS);

/**
 * 相对着陆场的水平偏差 [m] —— 着陆成败就靠这个数判定。
 * 两个位置必须在同一坐标系、同一时刻。
 */
export function padMissDistance(pos: Vec3, padPos: Vec3): number {
  return norm(rejectFrom(sub(pos, padPos), normalize(pos)));
}
