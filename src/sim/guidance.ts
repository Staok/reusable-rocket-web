/**
 * 制导律。
 *
 *  1. **上升**：标准重力转弯剖面 + 二级对远地点误差闭环定标关机 + 远地点圆化点火。
 *     关机判据是轨道要素而非速度模长 —— 速度达标但方向朝天，只会画出一条极扁的
 *     椭圆再砸回地面。
 *
 *  2. **着陆**：悬停杀速律。能量法给出下降速度剖面（含制动前馈），横向用零脱靶量
 *     ZEM/ZEV 制导，最后把合成推力矢量的倾角硬钳制在铅垂线附近，保证垂直减速权限
 *     永远优先。横向与垂直直接相加再归一化是行不通的：远离目标时横向项量级会压过
 *     垂直项十倍，箭体几乎横推、根本不减垂直速度。
 *
 *  3. 所有几何都在着陆场的局部 ENU 系里算，且相对速度扣掉着陆场随地球转动的牵连速度。
 */

import { altitudeOf, carriedVelocity, enuFrame, orbitElements } from './geo';
import { G0, density } from './constants';
import {
  airRelativeVelocity, clampThrottle, gravityAccel, RETRO_DRAG_CD,
  type BodyState, type Control,
} from './dynamics';
import {
  clampTilt, dot, lincomb, norm, normalize, rejectFrom, scale, sub, type Vec3,
} from './vec3';
import { thrustAt, type GuidanceConfig, type Stage } from './vehicle';

/** 低于这个速度就没有可靠的航向可言，退回正东 [m/s] */
const MIN_HEADING_SPEED = 50;

// ── 公用几何 ───────────────────────────────────────────────────────────────

/**
 * 单位水平顺行方向：当前航向在当地水平面上的投影，速度过小则退回正东。
 *
 * 上升转弯、二级俯仰、圆化点火、离轨制动、反推返场全都以它为基准
 * （后两者取其反向），因此集中在一处定义，避免五份各自带着魔法阈值的副本。
 */
export function downrangeDirection(pos: Vec3, vel: Vec3, minSpeed = 1): Vec3 {
  const { east, up } = enuFrame(pos);
  const horiz = rejectFrom(vel, up);
  return norm(horiz) > minSpeed ? normalize(horiz) : east;
}

/** 单位水平逆行方向 —— 离轨制动与反推返场共用。 */
export const retrogradeHorizontal = (pos: Vec3, vel: Vec3): Vec3 =>
  scale(downrangeDirection(pos, vel), -1);

// ── 上升段 ─────────────────────────────────────────────────────────────────

/**
 * 一级重力转弯的推力方向。
 *
 * 俯仰角（相对铅垂线）随高度按幂律从 0° 平滑张开到 90°：
 *   θ(h) = 90° · frac^exponent,  frac = (h − h_start)/(h_end − h_start)
 * 指数小于 1 表示"先快后慢"地压低弹道 —— 早期多换水平速度以削减重力损失。
 */
export function ascentDirection(pos: Vec3, vel: Vec3, g: GuidanceConfig): Vec3 {
  const { up } = enuFrame(pos);
  const alt = altitudeOf(pos);

  if (alt < g.verticalRiseAlt) return up;

  // 已经有可观水平速度时沿当前航向继续转弯，保证轨道面自洽；起步阶段用正东。
  const downrange = downrangeDirection(pos, vel, MIN_HEADING_SPEED);

  const start = Math.max(g.turnStartAlt, g.verticalRiseAlt);
  const span = Math.max(1, g.turnEndAlt - start);
  const frac = Math.max(0, Math.min(1, (alt - start) / span));
  const theta = (Math.PI / 2) * Math.pow(frac, g.turnExponent);

  return normalize(lincomb(up, Math.cos(theta), downrange, Math.sin(theta)));
}

/** 当前航迹倾角（速度矢量与当地水平面的夹角）[rad]。 */
export function flightPathAngle(pos: Vec3, vel: Vec3): number {
  const speed = norm(vel);
  if (speed < 1e-6) return Math.PI / 2;
  return Math.asin(Math.max(-1, Math.min(1, dot(vel, enuFrame(pos).up) / speed)));
}

/** 二级最大抬头角 [rad] —— 再高就是在跟重力硬顶，得不偿失。 */
const MAX_ASCENT_PITCH = 0.45;
/** 低于这个高度必须强制爬升，否则会掉回稠密大气 [m] */
const ATMOSPHERE_GUARD_ALT = 100_000;

/**
 * 二级推力方向：直接对"远地点误差"闭环。
 *
 *   俯仰角（相对当地水平面）= 0.45 rad × (目标远地点 − 当前远地点) / 目标远地点
 *
 * 远地点差得越远抬头越多，逼近目标时自动压平。因为二级的关机判据本就是
 * "远地点达标"，直接拿远地点做反馈量，控制目标与关机判据天然一致：
 * 关机瞬间必然仍在爬升，于是"滑行到远地点 → 远地点圆化"这条经典路径才成立。
 *
 * 原版用固定的目标垂直速度做 P 控制且俯仰角被 clip 到非负，
 * 远地点长期卡在一百多公里，二级只能一路烧到燃料耗尽，
 * 速度冲到 9.4 km/s 却仍不在任何闭合轨道上。
 */
export function stage2AscentDirection(pos: Vec3, vel: Vec3, g: GuidanceConfig): Vec3 {
  const { up } = enuFrame(pos);
  const downrange = downrangeDirection(pos, vel, MIN_HEADING_SPEED);

  const apo = orbitElements(pos, vel).apoapsisAlt;
  const apoError = Math.max(0, Math.min(1, (g.targetOrbitAlt - apo) / g.targetOrbitAlt));
  let pitch = MAX_ASCENT_PITCH * apoError;

  // 保底：高度掉到 100 km 以下时无条件抬头，绝不让上面级重新扎进稠密大气
  const alt = altitudeOf(pos);
  if (alt < ATMOSPHERE_GUARD_ALT) {
    const urgency = (ATMOSPHERE_GUARD_ALT - alt) / 40_000;
    pitch = Math.max(pitch, Math.min(MAX_ASCENT_PITCH, urgency * MAX_ASCENT_PITCH));
  }

  return normalize(lincomb(downrange, Math.cos(pitch), up, Math.sin(pitch)));
}

/** 圆化点火方向：纯水平顺行 —— 在远地点抬高近地点的最优方向。 */
export const circularizeDirection = downrangeDirection;

// ── 回收段 ─────────────────────────────────────────────────────────────────

/** 相对大气的逆行方向 —— 再入段箭体尾部朝前。 */
export function retrogradeDirection(pos: Vec3, vel: Vec3, omega: number): Vec3 {
  const rel = airRelativeVelocity(pos, vel, omega);
  const n = norm(rel);
  return n > 1e-6 ? scale(rel, -1 / n) : enuFrame(pos).up;
}

/** 拉平高度：以下切换为悬停下降，不再执行制动剖面。 */
const FLARE_ALT = 20;
/** 剖面在拉平高度处的设计速度 [m/s] */
const FLARE_ENTRY_SPEED = 5;
/** 拉平段的目标下降率 [m/s] */
const TOUCHDOWN_RATE = 2.5;
/** 垂直速度环增益 [1/s] */
const VERTICAL_GAIN = 1.2;
/**
 * 制动段的标称油门。速度剖面按 BRAKING_THROTTLE × 最大推力规划，
 * 于是跟踪剖面时油门就稳定在这个值，留下约 10% 余量给横向修正与扰动。
 */
export const BRAKING_THROTTLE = 0.9;
/** 低于这个高度，垂直下降率要为横向修正让路 [m] */
const LATERAL_PRIORITY_ALT = 4000;
/** 为对准着陆场最多愿意"多花"的时间 [s] */
const MAX_HOVER_WAIT = 18;
/** 估算终端速度时的参考高度 —— 着陆点火大致发生在这个高度量级 [m] */
const TERMINAL_REF_ALT = 1500;
/** 点火高度相对理论最小值的安全裕度 */
const IGNITION_MARGIN = 1.7;
/** 制动前馈在剖面附近平滑投入的速度带宽 [m/s]，用来消除末段的油门抖动 */
const FEEDFORWARD_BLEND = 4;

/**
 * 横向制导模式。
 *  · full     —— 完整 ZEM/ZEV，位置与速度都收敛到着陆场
 *  · velocity —— 只消除水平速度，不追位置。箭体"自然停在哪里"就是哪里，
 *                用它算出的落点正是海上平台该停的位置
 */
export type LateralMode = 'full' | 'velocity';

/**
 * 尾部朝前自由下降时的终端速度 [m/s]：重力与阻力平衡处的速度。
 * 着陆点火要减掉的就是它 —— 发射前预检与实际制导都以此为准，两处才不会各说各话。
 */
/** TERMINAL_REF_ALT 是编译期常量，这一次查表没必要在十几万次调用里重复。 */
const TERMINAL_REF_DENSITY = density(TERMINAL_REF_ALT);

export const terminalDescentSpeed = (mass: number, stage: Stage, gLocal = G0): number =>
  Math.sqrt((2 * mass * gLocal) / (TERMINAL_REF_DENSITY * RETRO_DRAG_CD * stage.dragArea));

/** 净减速度的下限 [m/s²]：推力还不足以抵消重力时，剖面仍需一个正数才有意义。 */
const MIN_BRAKING_ACCEL = 0.5;

/**
 * 制动段的净减速度 [m/s²] —— 着陆点火的推力扣掉重力之后还剩多少。
 *
 * 着陆制导、点火时机判据、发射前预检三处必须共用同一个定义。各写一份的话，
 * 用户拖动直径、节流下限或着陆点火台数时，实际着陆行为会变而预检结论不变。
 */
export const brakingNetAccel = (
  mass: number, stage: Stage, gLocal: number, altitude: number,
): number => Math.max(
  MIN_BRAKING_ACCEL,
  (thrustAt(stage, altitude, stage.landingEngines) * BRAKING_THROTTLE) / mass - gLocal,
);

/**
 * 从终端速度刹停所需的落差 [m]：高于它点火没有意义，气动减速是免费的。
 *
 * 用**当前**质量而非烧完时的质量来估算减速能力，是有意为之的保守选择：
 * 那份"烧到最后才有"的减速能力，在点火之初根本拿不出来。两种更激进的写法都实测过 ——
 * 按末质量算点火高度降到 4.5 km、着地 211 m/s；按全程均值算降到 13.8 km、
 * 着地 146 m/s 且推进剂烧光。恒加速度剖面本就不理解大气，IGNITION_MARGIN 这个
 * 系数承担了很大一部分标定作用，动它要连着整条下降段一起重新验证。
 *
 * 附带说明一个会被质疑的现象：默认构型的着陆点火发生在三十几公里高处，
 * 而真实猎鹰 9 是在五公里上下。差别不在这条公式，而在质量 —— 本模型不建模栅格舵，
 * 横向修正全靠发动机，回收预留因此高达 15%，箭体在着陆段比真实一级重得多，
 * 自然必须更早开始制动。这与 README 里「无栅格舵气动操纵」那条简化是同一件事。
 */
export function aeroBrakingCeiling(body: BodyState, stage: Stage, gLocal: number): number {
  const aNet = brakingNetAccel(body.mass, stage, gLocal, TERMINAL_REF_ALT);
  const v = terminalDescentSpeed(body.mass, stage, gLocal);
  return ((v * v) / (2 * aNet)) * IGNITION_MARGIN + FLARE_ALT;
}

/**
 * 着陆制导（悬停杀速）。
 *
 * 垂直通道用能量法给出允许的下降速度剖面，落得比剖面快就点火、比剖面慢就关机 ——
 * 点火时机由剖面自动决定，无需另设"着陆点火高度"。
 * 横向通道是零脱靶量制导。最后把合成推力矢量的倾角钳制在 maxLandingTilt 内，
 * 保证垂直减速权限永远优先。
 */
export function landingControl(
  body: BodyState,
  padPos: Vec3,
  stage: Stage,
  g: GuidanceConfig,
  omega: number,
  mode: LateralMode,
): Control {
  const { up } = enuFrame(body.pos);
  const alt = altitudeOf(body.pos);
  const maxAccel = body.mass > 0 ? thrustAt(stage, alt, stage.landingEngines) / body.mass : 0;
  if (maxAccel <= 0 || body.propellant <= 0) return { throttle: 0, dir: up };

  const gLocal = norm(gravityAccel(body.pos));
  const relVel = sub(body.vel, carriedVelocity(padPos, omega));
  const toPad = rejectFrom(sub(padPos, body.pos), up);
  const lateralVel = rejectFrom(relVel, up);
  const vUp = dot(relVel, up);

  // —— 垂直通道：能量法速度剖面 + 前馈 ——
  // 关键：命令加速度里必须含剖面本身要求的制动量 aNet（前馈）。
  // 只有反馈项 K·(v_profile − v) 时，一旦贴上剖面误差归零、命令退化为悬停，
  // 箭体就以恒定速度一路砸下去 —— 这正是原版"点火了却停不住"的数学根源。
  const aNet = brakingNetAccel(body.mass, stage, gLocal, alt);

  // —— 气动减速优先：太高就不点火 ——
  // 恒加速度剖面不知道大气的存在，在四十公里高、每秒一点四公里时它会喊"立刻全力制动"。
  // 但箭体尾部朝前，穿过稠密大气后必然收敛到终端速度（两百多 m/s），这段减速是免费的。
  // 只有当高度逼近"从终端速度刹停所需的距离"时点火才有意义。
  // 本模型的点火高度比真实猎鹰 9 高得多，原因见 aeroBrakingCeiling 的注释。
  if (alt > aeroBrakingCeiling(body, stage, gLocal)) {
    return { throttle: 0, dir: up };
  }

  const hEff = Math.max(0, alt - FLARE_ALT);
  const braking = hEff > 0;
  let vTarget = braking
    ? -Math.sqrt(FLARE_ENTRY_SPEED * FLARE_ENTRY_SPEED + 2 * aNet * hEff)
    : -TOUCHDOWN_RATE;

  // 剩余飞行时间 = 自由下降到点火高度 + 制动减速两段之和。
  // 横向制导必须知道"还剩多久"才能算出脱靶量，这个估计比 h/v 准确得多。
  const vDown = Math.max(0, -vUp);
  const ignitionAlt = (vDown * vDown) / (2 * aNet);
  const timeToGo = Math.max(
    1,
    (vDown > 1 ? Math.max(0, alt - ignitionAlt) / vDown : 0) + vDown / aNet,
  );

  // —— 垂直与横向的耦合：横向没收敛就不许继续下沉 ——
  // 两个通道各自算各自的会出现"垂直已经贴地、横向还差几百米"的情形，箭体只能带着
  // 水平速度砸在场坪外。这里按"把横向修完还需要多久"给下降率设一个上限，
  // 即真实火箭"悬停等对准"的行为。代价是多烧推进剂，而这个代价会如实出现在战报里。
  const latCap = maxAccel * Math.sin(g.maxLandingTilt);
  if (braking && alt < LATERAL_PRIORITY_ALT && latCap > 0.1) {
    const settle = norm(lateralVel) / latCap + 2 * Math.sqrt(norm(toPad) / latCap);
    // 上限 MAX_HOVER_WAIT：悬停每秒都要付出 1 g 的推进剂代价，
    // 无限等下去会把推进剂全烧在半空中，最后反而是自由落体触地。
    vTarget = Math.max(vTarget, -alt / Math.max(2, Math.min(MAX_HOVER_WAIT, settle)));
  }

  // —— 横向通道：零脱靶量（ZEM/ZEV）制导 a = 6·e/t² − 4·v/t ——
  // 这条律同时把水平位置和水平速度收敛到零，而且天然理解"我离着陆场还有
  // 五十公里，但我正以 1.2 km/s 朝它飞去" —— 此时它命令的是减速而不是加速。
  // 换成看当前位置偏差的 PD 就会在下降初期猛推，反而把弹道打歪。
  // 横向先算：即便垂直通道要求关机，姿态也应当继续朝着着陆场修正 —— 相位机在
  // "已点火但制导要求关机"时会把油门压到节流下限，那段被迫的燃烧不该白烧。
  const aLatRaw = mode === 'full'
    ? lincomb(toPad, 6 / (timeToGo * timeToGo), lateralVel, -4 / timeToGo)
    : scale(lateralVel, -4 / timeToGo);
  const latMag = norm(aLatRaw);
  const aLat = latMag > latCap ? scale(aLatRaw, latCap / latMag) : aLatRaw;

  // 前馈只在"确实落得不比剖面慢"时投入。
  // 若无条件加上 aNet，控制律 aVert = g + aNet + K·(vTarget − vUp) 会在
  //   vUp = vTarget + aNet/K
  // 处出现一个**稳定平衡点**，而这个速度是正的 —— 箭体推力恰好等于重力，
  // 停在几十米高处缓慢上升，一直烧到推进剂耗尽再自由落体砸下去。
  // 落在剖面上方时正确的动作是收油门让它掉回剖面。
  // 投入比例在剖面附近平滑过渡：硬开关会让油门在末段来回跳半档。
  const feedForward = braking
    ? aNet * Math.max(0, Math.min(1, (vTarget - vUp) / FEEDFORWARD_BLEND + 1))
    : 0;
  const aVert = gLocal + feedForward + VERTICAL_GAIN * (vTarget - vUp);

  // —— 合成并钳制倾角 ——
  // 即使 aVert ≤ 0（要求关机），也要给出一个含横向修正的姿态供上层使用
  const dir = clampTilt(lincomb(up, Math.max(aVert, 0.1), aLat, 1), up, g.maxLandingTilt);
  if (aVert <= 0) return { throttle: 0, dir };
  // 倾斜后垂直分量被削弱，按余弦补偿油门，保证垂直减速量不打折
  const required = aVert / Math.max(0.25, dot(dir, up));
  return { throttle: clampThrottle(stage, required / maxAccel), dir };
}

/**
 * 再入减速点火的高度窗口 [m]。
 * 由制导层拥有：相位机据此进入/退出再入段，油门函数据此判断是否点火，
 * 两处读同一个来源，就不会出现"相位跑起来了但发动机永远不点火"的错位。
 */
export const REENTRY_WINDOW = { top: 70_000, bottom: 40_000 } as const;

/** 再入减速的触发与收手速度 [m/s] */
const REENTRY_TRIGGER_SPEED = 1900;
const REENTRY_RELEASE_SPEED = 1250;
/** 再入点火的油门上限 —— 留一档余量给姿态控制 */
const REENTRY_MAX_THROTTLE = 0.9;

/**
 * 再入减速点火的油门。
 *
 * 高速穿越稠密大气会烧毁箭体，也会让后续着陆点火来不及减速。
 * 速度高于阈值就沿逆行方向点火放血，低于阈值即关机把推进剂留给着陆。
 */
export function reentryBurnThrottle(
  speedRel: number,
  altitude: number,
  stage: Stage,
): number {
  if (altitude > REENTRY_WINDOW.top || altitude < REENTRY_WINDOW.bottom) return 0;
  if (speedRel < REENTRY_RELEASE_SPEED) return 0;
  const excess = (speedRel - REENTRY_RELEASE_SPEED)
    / (REENTRY_TRIGGER_SPEED - REENTRY_RELEASE_SPEED);
  return clampThrottle(stage, Math.min(1, excess) * REENTRY_MAX_THROTTLE);
}
