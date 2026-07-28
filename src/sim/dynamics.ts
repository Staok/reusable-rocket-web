/**
 * 受力模型与 RK4 积分器。
 *
 * 所有函数为纯函数：输入状态，输出新状态，不改动入参。
 * 制导指令（油门与推力方向）在一个积分步内保持恒定（零阶保持）。
 */

import { MU_EARTH, density, dragCoefficientFactor, machNumber } from './constants';
import { altitudeOf, carriedVelocity } from './geo';
import { add, lincomb, norm, scale, sub, type Vec3 } from './vec3';
import { exhaustVelocity, ispAt, thrustAt, type Stage } from './vehicle';

/**
 * 尾部朝前（发动机先行）时的阻力系数。
 * 平底钝体本身约 1.2~1.4，再加上展开的栅格舵与裸露的发动机舱，
 * 取 1.6 —— 正是这份阻力替箭体免费消耗掉大部分再入动能，
 * 数值偏小会让着陆点火被迫从四十公里就开始，把推进剂烧在半空中。
 */
export const RETRO_DRAG_CD = 1.6;

export interface BodyState {
  pos: Vec3;
  vel: Vec3;
  /** 当前总质量 [kg]（含剩余推进剂） */
  mass: number;
  /** 剩余推进剂 [kg] */
  propellant: number;
}

export interface BodyForces {
  /** 发动机所属的级；null 表示无动力体（荷载、整流罩） */
  stage: Stage | null;
  /** 是否只点着陆用的少数几台发动机 */
  landingEngines: boolean;
  dragArea: number;
  dragCd: number;
  /** 地球自转角速度 [rad/s]，用于求相对大气的速度；0 表示大气静止 */
  omega: number;
}

export interface Control {
  /** 0..1，已由调用方钳制到节流下限之上 */
  throttle: number;
  /** 推力方向单位矢量 */
  dir: Vec3;
}

export const COAST: Control = { throttle: 0, dir: [0, 0, 1] };

/** 引力加速度 [m/s²]。 */
export function gravityAccel(pos: Vec3): Vec3 {
  const r = norm(pos);
  if (r < 1) return [0, 0, 0];
  const k = -MU_EARTH / (r * r * r);
  return [pos[0] * k, pos[1] * k, pos[2] * k];
}

/**
 * 相对大气的速度。大气随地球一起转，所以气动力必须用相对速度算 ——
 * 近地面这是约 465 m/s 的差别，直接影响再入减速和落点精度。
 */
export const airRelativeVelocity = (pos: Vec3, vel: Vec3, omega: number): Vec3 =>
  omega === 0 ? vel : sub(vel, carriedVelocity(pos, omega));

/** 气动阻力加速度 [m/s²]。 */
export function dragAccel(pos: Vec3, vel: Vec3, mass: number, f: BodyForces): Vec3 {
  const alt = altitudeOf(pos);
  const rho = density(alt);
  if (rho <= 0 || mass <= 0) return [0, 0, 0];
  const vRel = airRelativeVelocity(pos, vel, f.omega);
  const speed = norm(vRel);
  if (speed < 1e-6) return [0, 0, 0];
  const cd = f.dragCd * dragCoefficientFactor(machNumber(speed, alt));
  const k = (-0.5 * rho * speed * cd * f.dragArea) / mass;
  return [vRel[0] * k, vRel[1] * k, vRel[2] * k];
}

/** 动压 q = ½ρv²（用相对大气速度）[Pa]。 */
export function dynamicPressure(pos: Vec3, vel: Vec3, omega: number): number {
  const speed = norm(airRelativeVelocity(pos, vel, omega));
  return 0.5 * density(altitudeOf(pos)) * speed * speed;
}

/** 当前可用推力 [N]（未乘油门）。 */
export function availableThrust(f: BodyForces, alt: number): number {
  return f.stage ? thrustAt(f.stage, alt, f.landingEngines) : 0;
}

interface Deriv {
  dPos: Vec3;
  dVel: Vec3;
  dMass: number;
}

function derivative(s: BodyState, f: BodyForces, c: Control): Deriv {
  const alt = altitudeOf(s.pos);
  let acc = add(gravityAccel(s.pos), dragAccel(s.pos, s.vel, s.mass, f));
  let dMass = 0;

  if (f.stage && c.throttle > 0 && s.propellant > 0 && s.mass > 0) {
    const thrust = availableThrust(f, alt) * c.throttle;
    acc = lincomb(acc, 1, c.dir, thrust / s.mass);
    dMass = -thrust / exhaustVelocity(ispAt(f.stage, alt));
  }
  return { dPos: s.vel, dVel: acc, dMass };
}

const shifted = (s: BodyState, d: Deriv, h: number): BodyState => ({
  pos: lincomb(s.pos, 1, d.dPos, h),
  vel: lincomb(s.vel, 1, d.dVel, h),
  mass: Math.max(0, s.mass + d.dMass * h),
  propellant: Math.max(0, s.propellant + d.dMass * h),
});

/**
 * 单步 RK4。返回新状态，不修改入参。
 *
 * 调用方须先用 throttleForBurn() 处理"这一步会把推进剂烧干"的情形，
 * 否则质量与推进剂会在步内出现不一致的钳位。
 */
export function rk4Step(s: BodyState, f: BodyForces, c: Control, dt: number): BodyState {
  const k1 = derivative(s, f, c);
  const k2 = derivative(shifted(s, k1, dt / 2), f, c);
  const k3 = derivative(shifted(s, k2, dt / 2), f, c);
  const k4 = derivative(shifted(s, k3, dt), f, c);

  const w = dt / 6;
  const combine = (a: Vec3, b: Vec3, cc: Vec3, d: Vec3, base: Vec3): Vec3 => [
    base[0] + w * (a[0] + 2 * b[0] + 2 * cc[0] + d[0]),
    base[1] + w * (a[1] + 2 * b[1] + 2 * cc[1] + d[1]),
    base[2] + w * (a[2] + 2 * b[2] + 2 * cc[2] + d[2]),
  ];

  const dMass = w * (k1.dMass + 2 * k2.dMass + 2 * k3.dMass + k4.dMass);
  return {
    pos: combine(k1.dPos, k2.dPos, k3.dPos, k4.dPos, s.pos),
    vel: combine(k1.dVel, k2.dVel, k3.dVel, k4.dVel, s.vel),
    mass: Math.max(0, s.mass + dMass),
    propellant: Math.max(0, s.propellant + dMass),
  };
}

/**
 * 把油门缩到"这一步刚好烧完剩余推进剂"，保证质量严格守恒。
 * 返回值已钳制在 [0, requested]；推进剂耗尽时返回 0。
 */
export function throttleForBurn(
  s: BodyState,
  f: BodyForces,
  requested: number,
  dt: number,
): number {
  if (!f.stage || requested <= 0 || s.propellant <= 0) return 0;
  const alt = altitudeOf(s.pos);
  const mdot = (availableThrust(f, alt) * requested) / exhaustVelocity(ispAt(f.stage, alt));
  if (mdot <= 0) return 0;
  const needed = mdot * dt;
  return needed <= s.propellant ? requested : (requested * s.propellant) / needed;
}

/** 把油门钳制到 [节流下限, 1]；命令值低于下限的一半则直接关机。 */
export function clampThrottle(stage: Stage, cmd: number): number {
  if (cmd <= stage.throttleMin * 0.5) return 0;
  return Math.max(stage.throttleMin, Math.min(1, cmd));
}

/** 便捷构造：给定位置与速度的无动力体。 */
export const inertBody = (pos: Vec3, vel: Vec3, mass: number): BodyState => ({
  pos: scale(pos, 1),
  vel: scale(vel, 1),
  mass,
  propellant: 0,
});
