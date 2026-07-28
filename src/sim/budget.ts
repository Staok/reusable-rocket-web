/**
 * 发射前的 Δv 预算与可行性预检。
 *
 * 用齐奥尔科夫斯基公式在点火之前就算清楚"这个构型行不行、差多少"，
 * 而不是让用户跑完一次七十分钟的任务才发现二级早就没油了。
 *
 * 这里的估算与求解器彼此独立：预检给的是解析量级，求解器给的是数值真相。
 * 两者不完全一致是正常的 —— 预检的职责是在明显不可行时提前拦住，
 * 以及把"钱花在哪儿"用瀑布图讲清楚。
 */

import { EARTH_ANGULAR_VELOCITY, EARTH_RADIUS, G0 } from './constants';
import { circularVelocity } from './geo';
import { isRTLS, type Vehicle } from './vehicle';

/** Δv 瀑布图的一项。need 为消耗，gain 为赠送。 */
export interface BudgetItem {
  key: string;
  label: string;
  /** m/s，恒为正数；kind 决定它是加还是减 */
  value: number;
  kind: 'need' | 'gain';
  hint: string;
}

export type CheckLevel = 'ok' | 'warn' | 'fail';

export interface Check {
  label: string;
  level: CheckLevel;
  value: string;
  message: string;
}

export interface Budget {
  items: BudgetItem[];
  /** 入轨所需的总 Δv [m/s] */
  required: number;
  /** 一级 + 二级上升段能提供的总 Δv [m/s] */
  available: number;
  stage1DeltaV: number;
  stage2DeltaV: number;
  /** 余量 = available − required，负数表示入不了轨 */
  margin: number;
  /** 回收所需 / 回收可用 [m/s] */
  recoveryRequired: number;
  recoveryAvailable: number;
  recoveryMargin: number;
  checks: Check[];
  level: CheckLevel;
  headline: string;
}

const tsiolkovsky = (isp: number, m0: number, mf: number): number =>
  mf > 0 && m0 > mf ? isp * G0 * Math.log(m0 / mf) : 0;

/**
 * 重力损失估算。推重比越低，火箭在克服重力上浪费的时间越长。
 * 系数按真实运载火箭（推重比 1.3~1.4 时约 1.5 km/s）标定。
 */
const gravityLoss = (twr: number): number =>
  Math.max(700, Math.min(4000, 700 + 1100 / Math.max(0.35, twr - 0.35)));

/** 气动损失估算：与箭体长细比和迎风面积载荷相关，量级 150~450 m/s。 */
function dragLoss(v: Vehicle): number {
  const ballisticCoeff = v.glow / (v.stage1.dragArea * v.stage1.dragCd);
  return Math.max(120, Math.min(500, 45_000 / Math.max(90, ballisticCoeff)));
}

/** 地球自转在发射场纬度上赠送的东向初速。 */
const rotationGain = (v: Vehicle): number =>
  v.guidance.earthRotation
    ? EARTH_ANGULAR_VELOCITY * EARTH_RADIUS * Math.cos(v.guidance.launchLatitude)
    : 0;

export function computeBudget(v: Vehicle): Budget {
  const { stage1: s1, stage2: s2, guidance: g } = v;

  // ── 需求侧 ──────────────────────────────────────────────────────────────
  const orbitSpeed = circularVelocity(g.targetOrbitAlt);
  const gLoss = gravityLoss(v.liftoffTWR);
  const dLoss = dragLoss(v);
  const spin = rotationGain(v);
  const required = orbitSpeed + gLoss + dLoss - spin;

  const items: BudgetItem[] = [
    {
      key: 'orbit', label: '环绕速度', value: orbitSpeed, kind: 'need',
      hint: `${(g.targetOrbitAlt / 1000).toFixed(0)} km 高度上维持圆轨道所需的速度。这是无法讨价还价的部分。`,
    },
    {
      key: 'gravity', label: '重力损失', value: gLoss, kind: 'need',
      hint: '爬升过程中推力有一部分只是在抵消重力、没有转化为速度。推重比越低、爬得越慢，浪费得越多。',
    },
    {
      key: 'drag', label: '气动损失', value: dLoss, kind: 'need',
      hint: '穿越稠密大气时被空气吃掉的速度。箭体越细长、面积载荷越大，损失越小。',
    },
    {
      key: 'spin', label: '地球自转赠送', value: spin, kind: 'gain',
      hint: `发射场纬度 ${((g.launchLatitude * 180) / Math.PI).toFixed(1)}° 处，地面本身就在以这个速度向东运动，火箭起飞时白拿。纬度越低赠送越多。`,
    },
  ];

  // ── 供给侧 ──────────────────────────────────────────────────────────────
  const massAfterS1 = v.glow - s1.propellantAscent;
  const stage1DeltaV = tsiolkovsky(0.28 * s1.ispSL + 0.72 * s1.ispVac, v.glow, massAfterS1);

  const s2Start = s2.dryMass + s2.propellantTotal + v.fairingMass + v.payloadMass;
  const stage2DeltaV = tsiolkovsky(s2.ispVac, s2Start, s2Start - s2.propellantAscent);
  const available = stage1DeltaV + stage2DeltaV;
  const margin = available - required;

  // ── 回收预算 ────────────────────────────────────────────────────────────
  // 分离时的水平速度大致等于 MECO 速度；RTLS 要把它反过来，ASDS 顺势下降。
  const mecoSpeedGuess = stage1DeltaV - gLoss * 0.75 - dLoss + spin;
  const boostback = isRTLS(g) ? Math.max(0, mecoSpeedGuess) * 1.05 : 0;
  const reentry = 1150;

  // 着陆点火的 Δv 里，很大一部分不是用来减速的，而是纯粹在抵消重力：
  // 减速度越小燃烧越久，重力损失越大 —— 这就是为什么箭体太重时怎么烧都停不住。
  const landingMass = s1.dryMass + s1.propellantRecovery * 0.35;
  const landingNetAccel = Math.max(
    0.5, (0.9 * s1.landingThrustSL) / landingMass - G0,
  );
  const terminalSpeed = 260;
  const landing = terminalSpeed * (1 + G0 / landingNetAccel);

  const recoveryRequired = boostback + reentry + landing;
  const sepMass = s1.dryMass + s1.propellantRecovery;
  const recoveryAvailable = tsiolkovsky(s1.ispVac, sepMass, s1.dryMass);
  const recoveryMargin = recoveryAvailable - recoveryRequired;

  // ── 逐项检查 ────────────────────────────────────────────────────────────
  const checks: Check[] = [];

  checks.push({
    label: '起飞推重比',
    value: v.liftoffTWR.toFixed(2),
    level: v.liftoffTWR < 1.02 ? 'fail' : v.liftoffTWR < 1.2 ? 'warn' : 'ok',
    message: v.liftoffTWR < 1.02
      ? '推力小于重量，火箭会被工位托在原地烧燃料，直到烧轻了才能离地。加发动机或减推进剂。'
      : v.liftoffTWR < 1.2
        ? '离地太慢，重力损失会显著吃掉运力。'
        : v.liftoffTWR > 2.0
          ? '起飞很猛，会较早撞上最大动压，注意箭体结构。'
          : '离地加速度合适。',
  });

  checks.push({
    label: '入轨 Δv 余量',
    value: `${margin >= 0 ? '+' : ''}${(margin / 1000).toFixed(2)} km/s`,
    level: margin < 0 ? 'fail' : margin < 400 ? 'warn' : 'ok',
    message: margin < 0
      ? `还差 ${Math.abs(margin).toFixed(0)} m/s 才能入轨。减荷载、降轨道高度，或增加二级推进剂。`
      : margin < 400
        ? '余量很薄，参数稍有不利就会入不了轨。'
        : '速度预算充裕。',
  });

  // 着陆点火时的推重比：此刻箭体已接近空重
  const landingTWR = s1.landingThrustSL / (landingMass * G0);
  const minTWR = landingTWR * s1.throttleMin;
  checks.push({
    label: '着陆推重比',
    value: `${landingTWR.toFixed(2)} ~ ${minTWR.toFixed(2)}`,
    level: landingTWR < 1.25 ? 'fail' : minTWR > 1.0 ? 'fail' : landingTWR < 1.8 ? 'warn' : 'ok',
    message: landingTWR < 1.25
      ? '着陆推力不足以让箭体减速，会直接砸下去。减少回收推进剂预留，或增加着陆点火台数。'
      : minTWR > 1.0
        ? '即使节流到底，推力仍大于重量 —— 箭体无法悬停，只会被推着往上飞。减少着陆点火台数或降低节流下限。'
        : landingTWR < 1.8
          ? '减速余量偏小，着陆窗口会很紧。'
          : '推力区间合适，可以悬停杀速。',
  });

  checks.push({
    label: '回收 Δv 余量',
    value: `${recoveryMargin >= 0 ? '+' : ''}${(recoveryMargin / 1000).toFixed(2)} km/s`,
    level: recoveryMargin < 0 ? 'fail' : recoveryMargin < 1200 ? 'warn' : 'ok',
    message: recoveryMargin < 0
      ? isRTLS(g)
        ? `返回发射场需要掉头反推，还差 ${Math.abs(recoveryMargin).toFixed(0)} m/s。提高回收推进剂预留，或改用海上平台回收。`
        : `回收推进剂不足 ${Math.abs(recoveryMargin).toFixed(0)} m/s，一级回不来。`
      : recoveryMargin < 250
        ? '回收余量很薄，着陆时几乎会把推进剂用尽。'
        : '返场推进剂充足。',
  });

  if (g.stage2Recovery) {
    const s2SepMass = s2.dryMass + s2.propellantRecovery;
    const s2RecoveryAvail = tsiolkovsky(s2.ispVac, s2SepMass, s2.dryMass);
    // 从轨道返回：离轨 + 再入减速 + 着陆
    const s2RecoveryNeed = 200 + 1500 + 600;
    checks.push({
      label: '二级回收 Δv',
      value: `${((s2RecoveryAvail - s2RecoveryNeed) / 1000).toFixed(2)} km/s`,
      level: s2RecoveryAvail < s2RecoveryNeed ? 'fail'
        : s2RecoveryAvail < s2RecoveryNeed * 1.15 ? 'warn' : 'ok',
      message: s2RecoveryAvail < s2RecoveryNeed
        ? '从轨道返回要先离轨、再耗散近 8 km/s 的动能，代价远高于一级。提高二级回收预留，或关掉二级回收。'
        : '二级返场推进剂够用 —— 但别忘了它是从运力里扣的。',
    });
  }

  const worst: CheckLevel = checks.some((c) => c.level === 'fail') ? 'fail'
    : checks.some((c) => c.level === 'warn') ? 'warn' : 'ok';

  const headline = worst === 'fail'
    ? '这个构型飞不成 —— 下面标红的项必须先解决'
    : worst === 'warn'
      ? '可以一试，但余量偏薄，成败在毫厘之间'
      : '各项余量充足，可以点火';

  return {
    items, required, available, stage1DeltaV, stage2DeltaV, margin,
    recoveryRequired, recoveryAvailable, recoveryMargin,
    checks, level: worst, headline,
  };
}
