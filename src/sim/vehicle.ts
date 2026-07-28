/**
 * 由用户参数派生出完整的 SI 单位飞行器描述。
 *
 * 关键修正（相对原 Python 版）：
 *  1. **回收推进剂在上升前就被扣除**。原版让一级烧光 100% 推进剂后，
 *     在分离瞬间凭空发放 10% 的返场燃料 —— 火箭实际用掉 110% 的推进剂，
 *     使得整套 Δv 预算失去意义，而"回收要付出运力代价"恰恰是可回收火箭的灵魂。
 *  2. **箭体几何由推进剂体积反算**，因此改参数会实时改变 3D 模型。
 *     原版的 3D 模型读的是模块级常量，改参数模型纹丝不动。
 *  3. **区分"全部发动机"与"着陆点火台数"，并引入节流下限**。
 *     原版着陆时以全部推力（7.6 MN 打在 40 t 空箭上 ≈ 19 g）满油门下压，
 *     物理上不可能悬停 —— 这是它每次都硬着陆的直接原因。
 */

import { G0, pressureRatio } from './constants';
import { RECOVERY_RTLS, type Params } from './params';

/** 液氧/煤油按 2.36 混合比的平均密度 [kg/m³]，用于由质量反算贮箱体积。 */
const PROPELLANT_DENSITY = 1017;
/** 贮箱之外的结构系数：穹顶、级间段、发动机舱、栅格舵。 */
const STRUCTURE_FACTOR = 1.13;
/** 真空喷管在海平面的推力/比冲折损。 */
const VAC_NOZZLE_SL_THRUST = 0.82;
const VAC_NOZZLE_SL_ISP = 0.8;
/** 整流罩相对上面级直径的放大比，以及自身的长径比。 */
const FAIRING_DIAMETER_RATIO = 1.4;
const FAIRING_ASPECT = 2.5;
/** 部署后的荷载：迎风面积 [m²] 与阻力系数。渲染层按同一面积画它的尺寸。 */
export const PAYLOAD_DRAG_AREA = 4;
export const PAYLOAD_DRAG_CD = 1.2;

export interface Stage {
  dryMass: number;
  /** 装填的推进剂总量 [kg] */
  propellantTotal: number;
  /** 上升段可用推进剂 [kg]，= 总量 − 回收预留 */
  propellantAscent: number;
  /** 上升前锁定的回收推进剂 [kg] */
  propellantRecovery: number;
  /** 发动机总台数 */
  engineCount: number;
  /**
   * **单台**发动机的海平面/真空推力 [N]。
   * 推力永远是"台数 × 单台推力"，点几台由受力模型逐段指定 ——
   * 上升点全部、再入减速点几台、着陆只点一台，都是同一个公式。
   */
  thrustSLPerEngine: number;
  thrustVacPerEngine: number;
  /** 着陆点火（landing burn）台数 */
  landingEngines: number;
  /** 再入减速点火（entry burn）台数 */
  entryEngines: number;
  ispSL: number;
  ispVac: number;
  /** 归一化节流下限 0..1 */
  throttleMin: number;
  diameter: number;
  /** 由推进剂体积反算的箭体全长 [m] */
  height: number;
  dragArea: number;
  dragCd: number;
}

export interface GuidanceConfig {
  verticalRiseAlt: number;
  turnStartAlt: number;
  turnEndAlt: number;
  turnExponent: number;
  /** 着陆推力矢量相对铅垂线的最大倾角 [rad] */
  maxLandingTilt: number;
  touchdownSpeed: number;
  padRadius: number;
  targetOrbitAlt: number;
  /** RECOVERY_RTLS | RECOVERY_ASDS */
  recoveryMode: number;
  stage2Recovery: boolean;
  earthRotation: boolean;
  launchLatitude: number;
}

export interface Vehicle {
  stage1: Stage;
  stage2: Stage;
  payloadMass: number;
  fairingMass: number;
  fairingJettisonAlt: number;
  fairingDiameter: number;
  fairingHeight: number;
  /** 起飞总重 [kg] */
  glow: number;
  /** 起飞推重比 */
  liftoffTWR: number;
  /** 全箭总长 [m] */
  totalHeight: number;
  guidance: GuidanceConfig;
}

/** 由推进剂质量与直径反算箭体长度 [m]。 */
function stageHeight(propellantMass: number, diameter: number): number {
  const volume = propellantMass / PROPELLANT_DENSITY;
  const area = Math.PI * (diameter / 2) ** 2;
  return (volume / area) * STRUCTURE_FACTOR;
}

export function buildVehicle(p: Params): Vehicle {
  const s1Prop = p.s1PropellantMass * 1000;
  const s1Recovery = s1Prop * (p.s1RecoveryPropellant / 100);
  const s1ThrustSL = p.s1ThrustPerEngine * 1000;

  const stage1: Stage = {
    dryMass: p.s1DryMass * 1000,
    propellantTotal: s1Prop,
    propellantAscent: s1Prop - s1Recovery,
    propellantRecovery: s1Recovery,
    engineCount: p.s1EngineCount,
    thrustSLPerEngine: s1ThrustSL,
    // 质量流量固定时推力与比冲成正比，故真空推力由比冲比推出而非独立取值 ——
    // 这样 ṁ = F/(Isp·g₀) 在两个工况下自洽，不会出现"推力与比冲各说各话"。
    thrustVacPerEngine: s1ThrustSL * (p.s1IspVac / p.s1IspSL),
    landingEngines: Math.min(p.s1LandingEngines, p.s1EngineCount),
    entryEngines: Math.min(p.s1EntryEngines, p.s1EngineCount),
    ispSL: p.s1IspSL,
    ispVac: p.s1IspVac,
    throttleMin: p.s1ThrottleMin / 100,
    diameter: p.s1Diameter,
    height: stageHeight(s1Prop, p.s1Diameter),
    dragArea: Math.PI * (p.s1Diameter / 2) ** 2,
    dragCd: p.s1DragCd,
  };

  const s2Prop = p.s2PropellantMass * 1000;
  const s2Recovery = p.stage2Recovery >= 0.5 ? s2Prop * (p.s2RecoveryPropellant / 100) : 0;
  const s2ThrustVac = p.s2ThrustVac * 1000;

  const stage2: Stage = {
    dryMass: p.s2DryMass * 1000,
    propellantTotal: s2Prop,
    propellantAscent: s2Prop - s2Recovery,
    propellantRecovery: s2Recovery,
    engineCount: 1,
    thrustSLPerEngine: s2ThrustVac * VAC_NOZZLE_SL_THRUST,
    thrustVacPerEngine: s2ThrustVac,
    landingEngines: 1,
    entryEngines: 1,
    ispSL: p.s2IspVac * VAC_NOZZLE_SL_ISP,
    ispVac: p.s2IspVac,
    throttleMin: p.s2ThrottleMin / 100,
    diameter: p.s2Diameter,
    height: stageHeight(s2Prop, p.s2Diameter),
    dragArea: Math.PI * (p.s2Diameter / 2) ** 2,
    dragCd: p.s2DragCd,
  };

  const fairingDiameter = p.s2Diameter * FAIRING_DIAMETER_RATIO;
  const fairingHeight = fairingDiameter * FAIRING_ASPECT;
  const glow =
    stage1.dryMass + stage1.propellantTotal +
    stage2.dryMass + stage2.propellantTotal +
    p.fairingMass + p.payloadMass;

  return {
    stage1,
    stage2,
    payloadMass: p.payloadMass,
    fairingMass: p.fairingMass,
    fairingJettisonAlt: p.fairingJettisonAlt * 1000,
    fairingDiameter,
    fairingHeight,
    glow,
    liftoffTWR: thrustAt(stage1, 0) / (glow * G0),
    totalHeight: stage1.height + stage2.height + fairingHeight,
    guidance: {
      verticalRiseAlt: p.verticalRiseAlt,
      turnStartAlt: p.turnStartAlt,
      turnEndAlt: p.turnEndAlt * 1000,
      turnExponent: p.turnExponent,
      maxLandingTilt: (p.maxLandingTilt * Math.PI) / 180,
      touchdownSpeed: p.touchdownSpeed,
      padRadius: p.padRadius,
      targetOrbitAlt: p.targetOrbitAlt * 1000,
      recoveryMode: p.recoveryMode,
      stage2Recovery: p.stage2Recovery >= 0.5,
      earthRotation: p.earthRotation >= 0.5,
      launchLatitude: (p.launchLatitude * Math.PI) / 180,
    },
  };
}

/**
 * 背压修正后的推力 [N]。默认点全部发动机，传 engines 可只点其中几台。
 *
 * 火箭发动机的推力随环境压强线性变化（F = ṁ·v_e + A_e·(p_e − p_a)），
 * 因此海平面值与真空值之间按压强比插值即可。
 */
export function thrustAt(stage: Stage, altitude: number, engines = stage.engineCount): number {
  const pr = pressureRatio(altitude);
  return engines * (stage.thrustVacPerEngine
    - (stage.thrustVacPerEngine - stage.thrustSLPerEngine) * pr);
}

/**
 * 发动机布局的单位偏移：第一台居中，其余均布在单位圆上（自正上方起）。
 * 三维喷管群与仪表盘的发动机圆点共用这一份，两边永远长得一样。
 */
export function engineOffsets(n: number): Array<[number, number]> {
  if (n <= 0) return [];
  const offsets: Array<[number, number]> = [[0, 0]];
  for (let i = 1; i < n; i++) {
    const a = (2 * Math.PI * (i - 1)) / (n - 1) - Math.PI / 2;
    offsets.push([Math.cos(a), Math.sin(a)]);
  }
  return offsets;
}

/** 背压修正后的比冲 [s]。 */
export function ispAt(stage: Stage, altitude: number): number {
  const pr = pressureRatio(altitude);
  return stage.ispVac - (stage.ispVac - stage.ispSL) * pr;
}

/** 有效排气速度 [m/s]，齐奥尔科夫斯基公式里的 Isp·g₀。 */
export const exhaustVelocity = (isp: number): number => isp * G0;

/** RTLS 需要掉头反推，代价高于顺势下降的海上平台回收。 */
export const isRTLS = (g: GuidanceConfig): boolean => g.recoveryMode === RECOVERY_RTLS;
