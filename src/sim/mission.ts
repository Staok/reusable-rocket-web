/**
 * 任务求解器：一次性把整条飞行剖面解算完，输出可回放的轨迹、事件与战报。
 *
 * 「先解算，后回放」而非「实时步进」，带来三个原版拿不到的能力：
 *   · 时间轴可以拖动、倒带、变速 —— 物理步长与渲染帧率彻底解耦；
 *   · 反推点火时长可以用打靶法反解 —— 实时模拟负担不起十几次重复积分，
 *     而这正是让一级真正落回着陆场（而非以数百 m/s 撞地）的关键；
 *   · 内核是纯函数，可以在 Node 里做单元测试，不需要图形环境。
 */

import { G0 } from './constants';
import {
  airRelativeVelocity, dynamicPressure, gravityAccel, rk4Step, throttleForBurn,
  RETRO_DRAG_CD, type BodyForces, type BodyState, type Control,
} from './dynamics';
import {
  altitudeOf, carriedVelocity, ecefFromLatLon, ecefToEci, enuFrame,
  circularVelocity, omegaFor, orbitElements, padMissDistance, surfaceOf, type OrbitElements,
} from './geo';
import {
  REENTRY_WINDOW, ascentDirection, circularizeDirection, downrangeDirection, flightPathAngle,
  landingControl, reentryBurnThrottle, retrogradeDirection, retrogradeHorizontal,
  stage2AscentDirection, type LateralMode,
} from './guidance';
import {
  clone, dot, lerp, lincomb, norm, normalize, rotateZ, slerpUnit, slerpVia, sub, type Vec3,
} from './vec3';
import {
  PAYLOAD_DRAG_AREA, PAYLOAD_DRAG_CD, exhaustVelocity, isRTLS, thrustAt,
  type GuidanceConfig, type Stage, type Vehicle,
} from './vehicle';

// ── 时序常数 ───────────────────────────────────────────────────────────────
/** 一级关机到级间分离的间隔 [s] */
const MECO_TO_SEPARATION = 3;
/** 分离到二级点火的间隔 [s] */
const SEPARATION_TO_IGNITION = 4;
/** 分离后一级保持原姿态直线滑行的时间 [s] —— 先离远点再掉头 */
const SEPARATION_TO_FLIP = 2;
/** 冷气推进器把一级从顺航向转到回收姿态所需时间 [s]，与真实翻转同量级 */
const FLIP_DURATION = 8;
/** 二级入轨到荷载部署的间隔 [s] */
const ORBIT_TO_DEPLOY = 20;
/** 荷载部署到二级离轨点火的间隔 [s]（留出安全距离） */
const DEPLOY_TO_DEORBIT = 240;
/** RTLS 着陆区与发射工位的间距 [m] —— 箭体不能落在自己刚离开的塔架上 */
const RTLS_PAD_OFFSET = 500;

// ── 数据结构 ───────────────────────────────────────────────────────────────

export interface BodyFrame {
  /** 惯性系位置。锚点约定：指该飞行体的**尾部**（渲染网格的原点） */
  pos: Vec3;
  vel: Vec3;
  mass: number;
  throttle: number;
  /** 推力方向单位矢量；关机时退化为箭体朝向 */
  dir: Vec3;
  /** 剩余推进剂 [kg]。积分器本就精确知道它，不该让消费方用质量倒推 */
  propellant: number;
  alt: number;
  /** 相对大气的速度大小 [m/s] */
  speed: number;
  /** 动压 [Pa] */
  q: number;
  /**
   * 当前推力 [N]。与 propellant 同理：积分器本就精确知道它，不该让消费方
   * 用 accelG×mass 倒推 —— 一来 sampleTrack 对 accelG 与 mass 是各自独立插值的，
   * 两者乘积在插值时刻不等于任何一帧的真实推力；二来 accelG 的语义随时可能
   * 扩展成含气动的真实过载，那时倒推会静默地算错。
   */
  thrust: number;
  /** 过载 [g]，仅计推力贡献 */
  accelG: number;
}

export interface Track {
  times: number[];
  frames: BodyFrame[];
}

export interface MissionEvent {
  t: number;
  key: string;
  label: string;
  detail: string;
}

export interface LandingReport {
  attempted: boolean;
  success: boolean;
  /** 落点到着陆场中心的水平距离 [m] */
  missDistance: number;
  touchdownSpeed: number;
  propellantLeft: number;
  reason: string;
}

export interface MissionReport {
  orbitAchieved: boolean;
  orbit: OrbitElements;
  targetOrbitAlt: number;
  payloadDelivered: boolean;
  maxQ: number;
  maxQTime: number;
  maxQAlt: number;
  maxAccelG: number;
  mecoTime: number;
  mecoAlt: number;
  mecoSpeed: number;
  stage1: LandingReport;
  stage2: LandingReport;
  /** 解算耗时 [ms] */
  solveMs: number;
}

export interface MissionSolution {
  vehicle: Vehicle;
  omega: number;
  /** 各飞行体的轨迹，时间单调递增 */
  stack: Track;
  upper: Track;
  booster: Track;
  payload: Track;
  events: MissionEvent[];
  report: MissionReport;
  /** 地固系中的发射场与着陆场位置 */
  launchSiteEcef: Vec3;
  padS1Ecef: Vec3;
  padS2Ecef: Vec3 | null;
  duration: number;
  /** 抛整流罩时刻 [s]，不抛则为 Infinity —— 渲染层据此决定整流罩是否还挂在箭上 */
  fairingJettisonTime: number;
}

// ── 轨迹记录 ───────────────────────────────────────────────────────────────

const emptyTrack = (): Track => ({ times: [], frames: [] });

/** 二分查找 + 线性插值：取任意时刻的飞行体状态。超出区间则钳到端点。 */
export function sampleTrack(track: Track, t: number): BodyFrame | null {
  const n = track.times.length;
  if (n === 0) return null;
  if (t <= track.times[0]) return track.frames[0];
  if (t >= track.times[n - 1]) return track.frames[n - 1];

  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (track.times[mid] <= t) lo = mid;
    else hi = mid;
  }
  const t0 = track.times[lo];
  const t1 = track.times[hi];
  const a = track.frames[lo];
  const b = track.frames[hi];
  const k = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
  const mix = (x: number, y: number) => x + (y - x) * k;
  return {
    pos: lerp(a.pos, b.pos, k),
    vel: lerp(a.vel, b.vel, k),
    mass: mix(a.mass, b.mass),
    throttle: k < 0.5 ? a.throttle : b.throttle,
    // 姿态做球面插值：高轨道段记录间隔可达 2 s，掉头这类姿态机动
    // 取最近帧会呈 45° 台阶。油门与推力仍取最近帧（点火/关机没有中间态）
    dir: slerpUnit(a.dir, b.dir, k),
    propellant: mix(a.propellant, b.propellant),
    alt: mix(a.alt, b.alt),
    speed: mix(a.speed, b.speed),
    q: mix(a.q, b.q),
    // 推力与油门一样是阶跃量（点火/关机没有中间态），跟着最近的那一帧走，
    // 插值会在关机瞬间画出一段并不存在的"半推力"
    thrust: k < 0.5 ? a.thrust : b.thrust,
    accelG: mix(a.accelG, b.accelG),
  };
}

/** 轨迹是否在时刻 t 处存在（渲染层据此决定是否显示该飞行体）。 */
export const trackActiveAt = (track: Track, t: number): boolean =>
  track.times.length > 0
  && t >= track.times[0] - 1e-9
  && t <= track.times[track.times.length - 1] + 1e-9;

/** 存在则取样，否则返回 null —— 消费方只需一次判空。 */
export const sampleActive = (track: Track, t: number): BodyFrame | null =>
  trackActiveAt(track, t) ? sampleTrack(track, t) : null;

/**
 * 活跃时取样；轨迹结束后**停在最后一帧**（开始前仍为 null）。
 * tf 是帧自己的采样时刻 —— 地固系渲染必须用它转换：着陆的一级是钉在
 * 场坪上的，用回放时刻转的话它会随地球自转滑走（任务结尾漂出上千公里）。
 */
export function sampleHeld(
  track: Track, t: number,
): { f: BodyFrame; tf: number; held: boolean } | null {
  const f = sampleActive(track, t);
  if (f) return { f, tf: t, held: false };
  const n = track.times.length;
  return n > 0 && t >= track.times[n - 1]
    ? { f: track.frames[n - 1], tf: track.times[n - 1], held: true }
    : null;
}

/**
 * 此刻的"主飞行器"：级间分离前是整箭，分离后是上面级。
 * HUD、遥测曲线、相机三处都要这个判断，集中在这里避免三份规则各自漂移。
 */
export const primaryTrack = (sol: MissionSolution, t: number): Track =>
  trackActiveAt(sol.upper, t) ? sol.upper : sol.stack;

/** 时刻 t 之前最近发生的事件 —— HUD 的相位标签与时间轴共用。 */
export function currentEvent(events: MissionEvent[], t: number): MissionEvent | null {
  let found: MissionEvent | null = null;
  for (const ev of events) {
    if (ev.t > t + 1e-6) break;
    found = ev;
  }
  return found;
}

// ── 入轨判据 ───────────────────────────────────────────────────────────────

/** 近地点低于此高度的轨道会很快被大气拖垮，不算入轨 [m]。 */
const ORBIT_DECAY_FLOOR = 140_000;
/** 与目标高度的允许偏差：绝对值下限 [m] 与相对比例，取大者。 */
const ORBIT_MIN_TOLERANCE = 10_000;
const ORBIT_REL_TOLERANCE = 0.05;
/** 判"圆轨道"的偏心率上限。 */
const ORBIT_ECCENTRICITY_LIMIT = 0.02;
/** 荷载分离弹簧给出的相对速度 [m/s]，真实任务是这个量级。 */
const DEPLOY_SEPARATION_SPEED = 0.5;

// ── 积分驱动 ───────────────────────────────────────────────────────────────

type ControlFn = (b: BodyState, t: number) => Control;
type StopFn = (b: BodyState, t: number) => string | null;

/** 按高度与是否点火选择积分步长：稠密大气与着陆段细，轨道滑行段粗。 */
function stepSize(alt: number, powered: boolean): number {
  if (alt < 3_000) return 0.02;
  if (alt < 80_000) return powered ? 0.05 : 0.1;
  if (alt < 200_000) return 0.25;
  return powered ? 0.5 : 2;
}

/** 记录间隔：保证回放插值足够平滑，同时不让轨道滑行段撑爆内存。 */
function recordInterval(alt: number): number {
  if (alt < 3_000) return 0.1;
  if (alt < 200_000) return 0.25;
  return 2;
}

interface PropagateOptions {
  forces: BodyForces;
  control: ControlFn;
  stop: StopFn;
  /** 相对起始时刻的最长积分时间 [s] */
  maxDuration: number;
  /** 传入则记录轨迹 */
  track?: Track;
}

interface PropagateResult {
  body: BodyState;
  t: number;
  reason: string;
}

function makeFrame(b: BodyState, c: Control, f: BodyForces): BodyFrame {
  const alt = altitudeOf(b.pos);
  const thrust = f.stage && c.throttle > 0
    ? thrustAt(f.stage, alt, f.engines) * c.throttle
    : 0;
  return {
    pos: clone(b.pos),
    vel: clone(b.vel),
    mass: b.mass,
    throttle: c.throttle,
    dir: clone(c.dir),
    propellant: b.propellant,
    alt,
    speed: norm(airRelativeVelocity(b.pos, b.vel, f.omega)),
    q: dynamicPressure(b.pos, b.vel, f.omega),
    thrust,
    accelG: b.mass > 0 ? thrust / b.mass / G0 : 0,
  };
}

function record(track: Track, t: number, b: BodyState, c: Control, f: BodyForces): void {
  track.times.push(t);
  track.frames.push(makeFrame(b, c, f));
}

/** 相位切换点的时间分辨率 [s]：二分细化到这个精度就收手。 */
const STOP_REFINE_TOLERANCE = 1e-3;

/**
 * 通用积分驱动：给定受力配置、制导律与停止条件，推进到停止或超时。
 * 上升、反推、再入、着陆全部复用这一个循环。
 *
 * 停止条件只能在步末判定，因此**跨过条件的那一步必须回头细化**：轨道机动时
 * 一步 0.5 s 就是十几 m/s 的 Δv，而近地点高度对 Δv 的灵敏度约 1.8 km 每 m/s ——
 * 不细化的话，一步就能让"400 km 圆轨道"变成 415×445 km。触地、关机、
 * 再入窗口同理，所以细化做在这个通用循环里，而不是逐个相位打补丁。
 */
function propagate(start: BodyState, t0: number, opt: PropagateOptions): PropagateResult {
  let b = start;
  let t = t0;
  const end = t0 + opt.maxDuration;
  let nextRecord = t0;

  /** 每条退出路径都必须记下最后一帧，否则轨迹会在相位交界处断开。 */
  const finish = (reason: string): PropagateResult => {
    if (opt.track) record(opt.track, t, b, opt.control(b, t), opt.forces);
    return { body: b, t, reason };
  };

  const stopNow = opt.stop(b, t);
  if (stopNow) return finish(stopNow);

  while (t < end) {
    const alt = altitudeOf(b.pos);
    const cmd = opt.control(b, t);
    const dt = Math.min(stepSize(alt, cmd.throttle > 0), end - t);
    /** 这一步实际执行的指令：油门先缩到"刚好烧完剩余推进剂"。 */
    const controlFor = (h: number): Control => (cmd.throttle > 0
      ? { throttle: throttleForBurn(b, opt.forces, cmd.throttle, h), dir: cmd.dir }
      : cmd);
    const advance = (h: number): BodyState => rk4Step(b, opt.forces, controlFor(h), h);

    // 记录的是实际执行的油门而非制导的原始指令 —— 帧里的过载由它算出，
    // 在"这一步刚好烧干"的那一帧上两者会差出好几倍。
    if (opt.track && t >= nextRecord - 1e-9) {
      record(opt.track, t, b, controlFor(dt), opt.forces);
      nextRecord = t + recordInterval(alt);
    }

    const next = advance(dt);
    if (opt.stop(next, t + dt)) {
      // 二分出刚好触发条件的那一刻。循环不变式：lo 侧不满足条件（h=0 就是本步起点，
      // 上一轮已确认它不满足），hi 侧满足；因此收敛后的 hi 必然是一个真实的越界点。
      let lo = 0;
      let hi = dt;
      while (hi - lo > STOP_REFINE_TOLERANCE) {
        const mid = (lo + hi) / 2;
        if (opt.stop(advance(mid), t + mid)) hi = mid;
        else lo = mid;
      }
      b = advance(hi);
      t += hi;
      // 理由必须取自**细化后**的状态。整步末尾可能同时满足多个条件而由靠前的那条
      // 胜出，细化到更早的时刻后胜出的往往是另一条 —— 比如二级同时越过远地点目标
      // 与抛罩高度时，若沿用整步的理由，就会带着一个尚未到达远地点的状态宣称
      // "远地点已定标"，整流罩也永远抛不掉。
      return finish(opt.stop(b, t) ?? 'refined');
    }

    b = next;
    t += dt;
  }

  return finish('timeout');
}

/**
 * 无动力滑行时的指令。油门为零，但方向仍要给一个有意义的值：
 * 渲染层靠它摆箭体姿态，用一个常量哨兵（+Z）会让上面级在整个轨道段都指着北天极。
 * 滑行时箭体顺航向，与真实弹道姿态一致。
 */
const coasting = (b: BodyState): Control => ({ throttle: 0, dir: normalize(b.vel) });

const ascentForces = (stage: Stage, omega: number): BodyForces => ({
  stage, engines: stage.engineCount, dragArea: stage.dragArea, dragCd: stage.dragCd, omega,
});

const inertForces = (omega: number): BodyForces => ({
  stage: null, engines: 0,
  dragArea: PAYLOAD_DRAG_AREA, dragCd: PAYLOAD_DRAG_CD, omega,
});

/** 回收段：箭体尾部朝前，用钝体阻力系数；engines 指明这一段点几台，默认点满。 */
const recoveryForces = (
  stage: Stage, omega: number, engines = stage.engineCount,
): BodyForces => ({
  stage, engines, dragArea: stage.dragArea, dragCd: RETRO_DRAG_CD, omega,
});

// ── 上升段 ─────────────────────────────────────────────────────────────────

interface AscentOutcome {
  separation: { t: number; body: BodyState } | null;
  deploy: { t: number; body: BodyState; payload: BodyState } | null;
  orbit: OrbitElements;
  orbitAchieved: boolean;
  meco: { t: number; alt: number; speed: number };
  endTime: number;
}

/**
 * 发射台托举 —— 两件事合在一起：
 *
 *  1. **点火到释放之间的那几秒。** 真实火箭不是一点火就走的：发动机先点着，
 *     推力在两三秒内爬到额定值，箭上计算机确认九台都健康，压紧装置才松开。
 *     这几秒里推进剂是照烧不误的。少了这一段，画面上火箭会在 T+0 那一帧
 *     就弹射出去，和任何一次真实发射直播都不像。
 *  2. **推重比不足时被工位一直托着。** 这比让它"穿过地面往下掉"诚实得多，
 *     也让推力不够的构型有一个直观可见的结果。
 *
 * 返回真正离地时刻的状态。
 */
function padHold(
  start: BodyState, stage: Stage, floorPropellant: number, omega: number,
  track: Track, forces: BodyForces,
) {
  let body = start;
  let t = 0;
  const full = thrustAt(stage, 0);
  const weight = () => body.mass * norm(gravityAccel(body.pos));
  const step = 0.05;
  let nextRecord = 0;
  while ((t < IGNITION_HOLD || full <= weight()) && body.propellant > floorPropellant && t < 900) {
    // 推力爬升期间流量同比例减少 —— 烧掉的推进剂要对得上实际产生的推力。
    // 油门按爬升比例记录，仪表盘与尾焰因此能看见推力起来的过程。
    const ramp = Math.min(1, t / IGNITION_HOLD);
    if (t >= nextRecord - 1e-9) {
      record(track, t, body, { throttle: ramp, dir: enuFrame(body.pos).up }, forces);
      nextRecord = t + 1;
    }
    const mdot = (full * ramp) / (stage.ispSL * G0);
    const burn = Math.min(mdot * step, body.propellant - floorPropellant);
    // 台上箭体在惯性系里随地球走圆弧，位置与速度每步同步旋转 —— 不转的话，
    // 地固系画面里火箭会以地表自转线速度（约 0.4 km/s）滑出发射台。
    // 轨迹按秒记帧：只记两端时，长托举（推力不足可达十几分钟）的弦割
    // 会让回放中的箭体沉到地面以下几公里再冒出来。
    body = {
      ...body,
      pos: rotateZ(body.pos, omega * step),
      vel: rotateZ(body.vel, omega * step),
      mass: body.mass - burn,
      propellant: body.propellant - burn,
    };
    t += step;
  }
  return { body, t };
}

function solveAscent(
  v: Vehicle,
  omega: number,
  stackTrack: Track,
  upperTrack: Track,
  events: MissionEvent[],
): AscentOutcome {
  const g = v.guidance;
  const launchPos = ecefFromLatLon(g.launchLatitude, 0);
  const start: BodyState = {
    pos: launchPos,
    vel: carriedVelocity(launchPos, omega),
    mass: v.glow,
    propellant: v.stage1.propellantTotal,
  };

  const f1 = ascentForces(v.stage1, omega);
  const f2 = ascentForces(v.stage2, omega);
  const mecoAt = v.stage1.propellantRecovery;

  // 中止路径共用：记事件、封装结果。meco / separation 随飞行推进而填充，
  // 由闭包捕获，省掉把它们一路当参数往下传。
  let meco: AscentOutcome['meco'] = { t: 0, alt: 0, speed: 0 };
  let separation: AscentOutcome['separation'] = null;
  const abort = (
    t: number, body: BodyState, label: string, detail: string,
  ): AscentOutcome => {
    events.push({ t, key: 'fail', label, detail });
    return {
      separation, deploy: null,
      orbit: orbitElements(body.pos, body.vel), orbitAchieved: false,
      meco, endTime: t,
    };
  };

  // —— 发射台约束 ——
  const hold = padHold(start, v.stage1, mecoAt, omega, stackTrack, f1);
  events.push({
    t: 0, key: 'ignition', label: '点火',
    detail: `${v.stage1.engineCount} 台发动机点着，推力爬升中 —— 压紧装置要等推力确认后才松开`,
  });
  // 超出正常点火保持的部分，才是"推力真的不够、被工位一直托着"
  if (hold.t > IGNITION_HOLD + 0.5) {
    events.push({
      t: IGNITION_HOLD, key: 'holddown', label: '推力不足 · 工位托举',
      detail: `起飞推重比仅 ${v.liftoffTWR.toFixed(2)}，需先烧掉 `
        + `${((start.propellant - hold.body.propellant) / 1000).toFixed(0)} t 推进剂才能离地`,
    });
  }
  events.push({
    t: hold.t, key: 'liftoff', label: '离塔',
    detail: `推重比 ${(thrustAt(v.stage1, 0) / (hold.body.mass * G0)).toFixed(2)}`,
  });

  // —— 一级动力飞行，烧到回收预留线为止 ——
  const ascent1 = propagate(hold.body, hold.t, {
    forces: f1,
    control: (b) => ({ throttle: 1, dir: ascentDirection(b.pos, b.vel, g) }),
    stop: (b) => {
      if (b.propellant <= mecoAt + 1e-6) return 'meco';
      if (altitudeOf(b.pos) < -100) return 'crash';
      return null;
    },
    maxDuration: 900,
    track: stackTrack,
  });

  meco = {
    t: ascent1.t,
    alt: altitudeOf(ascent1.body.pos),
    speed: norm(airRelativeVelocity(ascent1.body.pos, ascent1.body.vel, omega)),
  };

  if (ascent1.reason === 'crash') {
    return abort(ascent1.t, ascent1.body, '飞行失败', '一级未能离开地面');
  }
  events.push({
    t: ascent1.t, key: 'meco', label: '一级关机 MECO',
    detail: `${(meco.alt / 1000).toFixed(1)} km · ${(meco.speed / 1000).toFixed(2)} km/s`,
  });

  // —— 关机后短暂滑行，然后级间分离 ——
  const toSep = propagate(ascent1.body, ascent1.t, {
    forces: f1,
    control: coasting,
    stop: (_b, t) => (t >= ascent1.t + MECO_TO_SEPARATION ? 'sep' : null),
    maxDuration: MECO_TO_SEPARATION,
    track: stackTrack,
  });
  const sepTime = toSep.t;
  events.push({ t: sepTime, key: 'separation', label: '级间分离', detail: '一级转入回收航段' });

  separation = {
    t: sepTime,
    body: {
      pos: toSep.body.pos, vel: toSep.body.vel,
      mass: v.stage1.dryMass + v.stage1.propellantRecovery,
      propellant: v.stage1.propellantRecovery,
    },
  };

  // 锚点约定（见 BodyFrame.pos）：整箭与一级同锚（一级尾部），二级的尾部在
  // 一级头顶 —— 分离时沿箭体轴向上移一个一级身位，二级才是"从一级头部分开"，
  // 而不是瞬移下来与一级重叠。42 m 的偏移对公里尺度的弹道与轨道要素毫无影响。
  const sepAxis = normalize(toSep.body.vel);
  let upper: BodyState = {
    pos: lincomb(toSep.body.pos, 1, sepAxis, v.stage1.height),
    vel: toSep.body.vel,
    mass: v.stage2.dryMass + v.stage2.propellantTotal + v.fairingMass + v.payloadMass,
    propellant: v.stage2.propellantTotal,
  };

  // —— 分离后滑行到二级点火 ——
  let r = propagate(upper, sepTime, {
    forces: f2,
    control: coasting,
    stop: (_b, t) => (t >= sepTime + SEPARATION_TO_IGNITION ? 'ignite' : null),
    maxDuration: SEPARATION_TO_IGNITION,
    track: upperTrack,
  });
  upper = r.body;
  events.push({
    t: r.t, key: 'mvac', label: '二级点火',
    detail: `航迹倾角 ${((flightPathAngle(upper.pos, upper.vel) * 180) / Math.PI).toFixed(1)}°，`
      + '开始向目标远地点定标',
  });

  // —— 二级动力飞行：抬远地点，途中抛整流罩 ——
  const s2Reserve = v.stage2.propellantRecovery;

  /** 整流罩还在不在。抛罩可能发生在动力段，也可能发生在滑行段。 */
  let hasFairing = v.fairingMass > 0;
  const jettisonFairing = (body: BodyState, at: number): BodyState => {
    hasFairing = false;
    events.push({
      t: at, key: 'fairing', label: '抛整流罩',
      detail: `甩掉 ${(v.fairingMass / 1000).toFixed(1)} t 死重`,
    });
    return { ...body, mass: body.mass - v.fairingMass };
  };
  const fairingDue = (b: BodyState): boolean =>
    hasFairing && altitudeOf(b.pos) >= v.fairingJettisonAlt;

  /**
   * 跑一段可能被抛罩打断的航段：断了就甩掉整流罩再把剩下的跑完。
   * 抛罩只可能发生一次（jettisonFairing 会清掉 hasFairing），所以最多重入一次。
   */
  const throughFairing = (
    leg: (from: BodyState, t0: number) => PropagateResult, from: BodyState, t0: number,
  ): PropagateResult => {
    const r = leg(from, t0);
    return r.reason === 'fairing' ? leg(jettisonFairing(r.body, r.t), r.t) : r;
  };

  const burnToApoapsis = (from: BodyState, t0: number): PropagateResult =>
    propagate(from, t0, {
      forces: f2,
      control: (b) => ({ throttle: 1, dir: stage2AscentDirection(b.pos, b.vel, g) }),
      stop: (b) => {
        if (b.propellant <= s2Reserve + 1e-6) return 'depleted';
        // 抛罩排在远地点判据之前：两者同一步内一起越过时，先甩掉死重才是对的
        if (fairingDue(b)) return 'fairing';
        if (orbitElements(b.pos, b.vel).apoapsisAlt >= g.targetOrbitAlt) return 'apoapsis-set';
        if (altitudeOf(b.pos) < 0) return 'crash';
        return null;
      },
      maxDuration: 1200,
      track: upperTrack,
    });

  r = throughFairing(burnToApoapsis, upper, r.t);
  upper = r.body;

  if (r.reason === 'crash') {
    return abort(r.t, upper, '任务失败', '二级能量不足，弹道落回地面');
  }
  events.push({
    t: r.t, key: 'seco1', label: '二级关机 · 远地点已定标',
    detail: `远地点 ${(orbitElements(upper.pos, upper.vel).apoapsisAlt / 1000).toFixed(0)} km`,
  });

  // —— 滑行到远地点 ——
  // 抛罩高度设得比关机高度还高时（例如 130 km，而远地点在 105 km 处就已定标），
  // 整流罩只能在这一段抛掉。少了这条，它会被一路背进轨道。
  const coastToApoapsis = (from: BodyState, t0: number): PropagateResult =>
    propagate(from, t0, {
      forces: f2,
      control: coasting,
      stop: (b) => {
        if (fairingDue(b)) return 'fairing';
        if (dot(b.vel, normalize(b.pos)) <= 0) return 'apoapsis';
        if (altitudeOf(b.pos) < 0) return 'crash';
        return null;
      },
      maxDuration: 3000,
      track: upperTrack,
    });

  const coast = throughFairing(coastToApoapsis, upper, r.t);
  upper = coast.body;
  if (coast.reason === 'crash') {
    return abort(coast.t, upper, '任务失败', '弹道未能出大气层');
  }
  events.push({
    t: coast.t, key: 'apoapsis', label: '抵达远地点',
    detail: `滑行 ${(coast.t - r.t).toFixed(0)} s，准备圆化`,
  });

  // —— 圆化点火：把近地点抬到目标高度 ——
  // 上限保护：远地点被推离目标一倍以上说明构型或姿态有问题，继续烧只会把轨道
  // 拉得更扁，及时停手并如实上报，而不是一路烧到燃料耗尽还宣称"入轨"。
  // 关机判据就是"圆化"这个词的定义：速度达到当地圆轨道速度 √(μ/r)。
  // 不能写成"近地点 ≥ 目标高度"—— 点火点本身就在目标高度上，近地点是从下方
  // **渐近**逼近点火半径、只在正圆那一瞬间相等的，浮点上差几厘米就永远不成立，
  // 燃烧会一路冲到安全网才停手（实测得到 400×900 km 而不是 400×400 km）。
  // 速度穿越圆轨道速度则是一次干净的横截穿越，配合二分细化可精确到米级。
  const apoCeiling = g.targetOrbitAlt * 2 + 100_000;
  const circ = propagate(upper, coast.t, {
    forces: f2,
    control: (b) => ({ throttle: 1, dir: circularizeDirection(b.pos, b.vel) }),
    stop: (b) => {
      if (b.propellant <= s2Reserve + 1e-6) return 'depleted';
      if (norm(b.vel) >= circularVelocity(altitudeOf(b.pos))) return 'circular';
      if (orbitElements(b.pos, b.vel).apoapsisAlt > apoCeiling) return 'overshoot';
      return null;
    },
    maxDuration: 600,
    track: upperTrack,
  });
  upper = circ.body;

  const orbit = orbitElements(upper.pos, upper.vel);
  // 判"入轨"要同时满足三件事，缺一不可：
  //   1. 轨道闭合且不会立刻衰减 —— 近地点高于 140 km；
  //   2. 确实是**用户要的那条**高度 —— 只用第 1 条的话，请求 210 km 却只达成
  //      160×167 km 也算成功，差了 24% 还宣称达标；
  //   3. 确实是**圆**轨道 —— 只看近地点的话，400×900 km 会被判成"400 km 入轨"，
  //      而这正是圆化关机判据刚刚修掉的那个失败。
  // 容差用"绝对值与相对值取大"：纯相对值在 200 km 目标上放过 30 km 偏差，
  // 在 1200 km 目标上却要放过 180 km。
  const orbitTolerance = Math.max(ORBIT_MIN_TOLERANCE, g.targetOrbitAlt * ORBIT_REL_TOLERANCE);
  const orbitAchieved = orbit.periapsisAlt >= ORBIT_DECAY_FLOOR
    && orbit.periapsisAlt >= g.targetOrbitAlt - orbitTolerance
    && orbit.eccentricity < ORBIT_ECCENTRICITY_LIMIT;
  events.push({
    t: circ.t,
    key: orbitAchieved ? 'orbit' : 'orbit-fail',
    label: orbitAchieved ? '入轨' : '入轨未达标',
    detail: `近地点 ${(orbit.periapsisAlt / 1000).toFixed(0)} km · `
      + `远地点 ${(orbit.apoapsisAlt / 1000).toFixed(0)} km · `
      + `偏心率 ${orbit.eccentricity.toFixed(4)}`
      // 圆化段自己的诊断不该被扔掉：烧到燃料耗尽、或被上限保护拦下，
      // 都是用户需要知道的原因
      + (circ.reason === 'depleted' ? ' · 二级推进剂耗尽' : '')
      + (circ.reason === 'overshoot' ? ' · 姿态异常，圆化被安全上限拦下' : ''),
  });

  // —— 部署荷载 ——
  const toDeploy = propagate(upper, circ.t, {
    forces: f2,
    control: coasting,
    stop: (_b, t) => (t >= circ.t + ORBIT_TO_DEPLOY ? 'deploy' : null),
    maxDuration: ORBIT_TO_DEPLOY,
    track: upperTrack,
  });
  upper = toDeploy.body;

  // 荷载的轨迹由顶层的在轨滑行 propagate 记录，它的首帧就在部署时刻，无需在此额外记一次。
  // 分离弹簧装在二级头部的适配器上，沿箭体轴向把荷载向前弹出：荷载从**二级头部**
  // 出现并渐渐拉开，而不是凭空叠在二级尾部。动量守恒，二级反向获得相应速度。
  const deployAxis = normalize(upper.vel);
  const upperMassAfter = upper.mass - v.payloadMass;
  const payload: BodyState = {
    pos: lincomb(upper.pos, 1, deployAxis,
      v.stage2.height + Math.sqrt(PAYLOAD_DRAG_AREA) / 2),
    vel: lincomb(upper.vel, 1, deployAxis, DEPLOY_SEPARATION_SPEED),
    mass: v.payloadMass,
    propellant: 0,
  };
  upper = {
    ...upper,
    mass: upperMassAfter,
    vel: upperMassAfter > 0
      ? lincomb(upper.vel, 1, deployAxis,
        (-DEPLOY_SEPARATION_SPEED * v.payloadMass) / upperMassAfter)
      : upper.vel,
  };
  events.push({
    t: toDeploy.t, key: 'deploy', label: '荷载部署',
    detail: `${(v.payloadMass / 1000).toFixed(1)} t 有效载荷释放`,
  });

  return {
    separation,
    deploy: { t: toDeploy.t, body: upper, payload },
    orbit, orbitAchieved, meco,
    endTime: toDeploy.t,
  };
}

// ── 回收段 ─────────────────────────────────────────────────────────────────

/**
 * 未成功的着陆战报。attempted=false 表示压根没进回收航段。
 * propellantLeft 要如实传进来 —— "被自己推上天"这类失败恰恰是余料最有诊断价值的时候，
 * 一律写 0 等于把最该看的数字抹掉。
 */
const noSuccess = (
  reason: string, attempted: boolean, propellantLeft = 0,
): LandingReport => ({
  attempted, success: false, missDistance: NaN, touchdownSpeed: NaN,
  propellantLeft: attempted ? propellantLeft : NaN, reason,
});

/** 把惯性系位置投影到地固系的地表点 —— 用于确定着陆场坐标。 */
const surfaceEcef = (posEci: Vec3, t: number, omega: number): Vec3 =>
  surfaceOf(rotateZ(posEci, -omega * t));

interface DescentInput {
  start: BodyState;
  t0: number;
  stage: Stage;
  padEcef: Vec3;
  boostbackDuration: number;
  omega: number;
  label: string;
}

interface DescentOptions {
  lateral: LateralMode;
  /** 只有正式下降才记录；参考弹道跑完即弃，两者总是同时有或同时无 */
  rec?: { track: Track; events: MissionEvent[] };
}

/**
 * 回收下降段：反推 → 逆行滑行 → 再入减速 → 悬停杀速着陆，直到触地。
 *
 * 同一段逻辑跑两种横向模式：
 *  · velocity —— 只消除水平速度、不追位置，落点即"箭体自然会停在哪里"。
 *    海上平台就停在这个点（现实中驳船正是开到预测落区去接）。参考弹道与正式下降
 *    共用同一套垂直律和同样的速度归零逻辑，两者自洽，残差只有几十米。
 *    原版把着陆场按经纬度写死在配置里，放在弹道学上根本够不到的地方，注定失败。
 *  · full     —— 正式下降，完整 ZEM/ZEV 把位置残差也修掉，并记录轨迹与事件。
 */
function runDescent(
  input: DescentInput, g: GuidanceConfig, opt: DescentOptions,
): PropagateResult {
  const { stage, padEcef, omega } = input;
  // 三段点火各有各的台数：反推掉头要大推力（全部），再入减速点几台，着陆只点一台。
  // 真实猎鹰 9 正是这样作业的 —— 若再入也点满 9 台，每秒会烧掉 2.5 t 推进剂，
  // 预留比例改动 1% 还不够这段点火烧 2 秒，回收成败就会呈现出不连续的跳变。
  const boostForces = recoveryForces(stage, omega);
  const entryForces = recoveryForces(stage, omega, stage.entryEngines);
  const landForces = recoveryForces(stage, omega, stage.landingEngines);
  const track = opt.rec?.track;
  const events = opt.rec?.events;
  let body = input.start;
  let t = input.t0;

  // —— 反推点火：推力保持水平逆行，纵向弹道基本不受扰动 ——
  if (input.boostbackDuration > 0.1) {
    const r = propagate(body, t, {
      forces: boostForces,
      control: (b) => ({ throttle: 1, dir: retrogradeHorizontal(b.pos, b.vel) }),
      stop: (b, tt) => {
        if (tt >= input.t0 + input.boostbackDuration) return 'done';
        if (b.propellant <= 0) return 'dry';
        return null;
      },
      maxDuration: input.boostbackDuration,
      track,
    });
    body = r.body;
    t = r.t;
    events?.push({
      t: input.t0, key: `${input.label}-boostback`, label: `${input.label} 反推点火`,
      detail: `冷气掉头已到位，点火 ${input.boostbackDuration.toFixed(0)} s 逆推返场`,
    });
  }

  // —— 逆行滑行至再入窗口 ——
  const toReentry = propagate(body, t, {
    forces: entryForces,
    control: (b) => ({ throttle: 0, dir: retrogradeDirection(b.pos, b.vel, omega) }),
    stop: (b) => {
      const alt = altitudeOf(b.pos);
      if (alt <= 0) return 'ground';
      if (alt < REENTRY_WINDOW.top && dot(b.vel, normalize(b.pos)) < 0) return 'reentry';
      return null;
    },
    maxDuration: 4000,
    track,
  });
  body = toReentry.body;
  t = toReentry.t;
  if (toReentry.reason === 'ground') return { body, t, reason: 'ground' };

  // —— 再入减速点火 ——
  const reentryStart = t;
  const propellantBefore = body.propellant;
  const reentry = propagate(body, t, {
    forces: entryForces,
    control: (b) => ({
      throttle: reentryBurnThrottle(
        norm(airRelativeVelocity(b.pos, b.vel, omega)), altitudeOf(b.pos), stage,
      ),
      dir: retrogradeDirection(b.pos, b.vel, omega),
    }),
    stop: (b) => (altitudeOf(b.pos) < REENTRY_WINDOW.bottom ? 'done' : null),
    maxDuration: 400,
    track,
  });
  if (reentry.body.propellant < propellantBefore - 1) {
    events?.push({
      t: reentryStart, key: `${input.label}-reentry`, label: `${input.label} 再入减速`,
      detail: '逆行点火，在稠密大气前放掉多余速度',
    });
  }
  body = reentry.body;
  t = reentry.t;

  // —— 自由下降 + 悬停杀速着陆（点火时机由速度剖面自动决定）——
  //
  // 着陆点火是**一次连续燃烧**：真实火箭点着了就必须一直烧到触地，中途熄火再复燃
  // 既没有那么多点火剂，姿态也扛不住。若允许来回熄火，制导律会用"脉冲悬停"变相
  // 突破节流下限 —— 于是"着陆点火台数太多、节流不下去就停不住"这条真实约束会凭空消失。
  const descentStart = t;
  let ignitionAlt = Infinity;
  const descent = propagate(body, t, {
    forces: landForces,
    control: (b, tt) => {
      const padAt = ecefToEci(padEcef, tt, omega);
      const c = landingControl(b, padAt, stage, g, omega, opt.lateral);
      if (c.throttle > 0) {
        if (ignitionAlt === Infinity) ignitionAlt = altitudeOf(b.pos);
        return c;
      }
      // 已点火却被要求关机：只能收到节流下限（收不下去就只好推着箭体往上飘）。
      // 姿态沿用制导给的方向 —— 它已经含着横向修正，退化成纯铅垂等于白烧这一段。
      if (ignitionAlt < Infinity && b.propellant > 0) {
        return { throttle: stage.throttleMin, dir: c.dir };
      }
      return { throttle: 0, dir: retrogradeDirection(b.pos, b.vel, omega) };
    },
    stop: (b) => {
      if (altitudeOf(b.pos) <= 0) return 'ground';
      // 节流下限推力大于重量时，上面那条"点着了就不能熄火"会把箭体一路顶回天上 ——
      // 实测能飞到几百公里再落回来。这不是需要积分下去的弹道，而是一次已经确定的
      // 着陆失败：及时收手并如实上报，比跑满 1200 s 再交出一个悬在空中的末帧诚实。
      if (altitudeOf(b.pos) > ignitionAlt + RUNAWAY_CLIMB) return 'pushed-up';
      return null;
    },
    maxDuration: 1200,
    track,
  });

  if (track && events) {
    for (let i = 0; i < track.times.length; i++) {
      if (track.times[i] >= descentStart && track.frames[i].throttle > 0) {
        events.push({
          t: track.times[i], key: `${input.label}-landingburn`,
          label: `${input.label} 着陆点火`,
          detail: `${(track.frames[i].alt / 1000).toFixed(1)} km · `
            + `${track.frames[i].speed.toFixed(0)} m/s`,
        });
        break;
      }
    }
  }

  return descent;
}

/** 只消除水平速度、不追位置时，箭体自然停住的地固系落点。 */
function naturalLandingSite(input: DescentInput, g: GuidanceConfig): Vec3 {
  const r = runDescent(input, g, { lateral: 'velocity' });
  return surfaceEcef(r.body.pos, r.t, input.omega);
}

/**
 * 分离后的滑行掉头：先保持分离时的顺航向姿态直线滑行拉开距离，
 * 再由冷气推进器把箭体经天顶转到回收姿态（RTLS 转水平逆行，ASDS 转逆行），
 * 转到位反推才点火。姿态因此全程连续 —— 分离瞬间一级的发动机仍朝后下方，
 * 绝不瞬间翻转成尾对尾贴着二级。
 */
function flipCoast(
  start: BodyState, t0: number, stage: Stage, omega: number,
  toHorizontal: boolean, track?: Track,
): PropagateResult {
  const total = SEPARATION_TO_FLIP + FLIP_DURATION;
  /**
   * 掉头起点的箭体轴向，进入翻转窗那一刻冻结。起点若跟着当前速度走，
   * 近垂直弹道在窗内过顶时速度矢量会反向，插值路径跟着一帧翻转。
   */
  let from: Vec3 | null = null;
  return propagate(start, t0, {
    forces: recoveryForces(stage, omega),
    control: (b, t) => {
      const k = Math.min(1, Math.max(0, (t - t0 - SEPARATION_TO_FLIP) / FLIP_DURATION));
      if (k <= 0) return { throttle: 0, dir: normalize(b.vel) };
      from ??= norm(b.vel) > 1 ? normalize(b.vel) : enuFrame(b.pos).up;
      const target = toHorizontal
        ? retrogradeHorizontal(b.pos, b.vel)
        : retrogradeDirection(b.pos, b.vel, omega);
      return { throttle: 0, dir: slerpVia(from, enuFrame(b.pos).up, target, k) };
    },
    // 低空分离时掉头还没做完箭体就到地面了 —— 触地必须立即停机，
    // 否则这 10 秒会积出一段负高度的轨迹，回放里一级穿地再弹回
    stop: (b, t) => {
      if (altitudeOf(b.pos) <= 0) return 'ground';
      return t >= t0 + total ? 'done' : null;
    },
    maxDuration: total,
    track,
  });
}

/**
 * 点火到松开压紧装置之间的时间 [s]。
 * 猎鹰 9 在 T−3 s 点火，推力爬升并完成健康检查后才在 T−0 释放。
 */
const IGNITION_HOLD = 3;
/** 着陆点火后爬升超过这个高度即判定为"被自己推上天"，停止积分 [m]。 */
const RUNAWAY_CLIMB = 3000;
/** 打靶收敛判据：落点偏差落到场坪半径的这个比例即可收手。 */
const SHOOTING_TOLERANCE = 0.2;
/** 打靶迭代上限，防止病态参数下死循环。 */
const SHOOTING_MAX_ITERATIONS = 14;

/**
 * 反推点火时长的打靶求解（仅 RTLS 需要）。
 *
 * 反推推力保持水平，落点沿航程方向对点火时长单调递减，一维二分法既稳定又快。
 * 实时模拟负担不起这十几次重复积分 ——「先解算后回放」的架构让它变得廉价，
 * 这正是一级能真正落回着陆场、而不是以数百 m/s 撞地的关键。
 */
function solveBoostbackDuration(
  base: DescentInput, g: GuidanceConfig, maxBurn: number,
): number {
  const reference = downrangeDirection(base.start.pos, base.start.vel);

  /** 给定反推时长，返回落点相对着陆场沿航程方向的有符号偏差 [m]。 */
  const missFor = (burn: number): number => {
    const r = runDescent({ ...base, boostbackDuration: burn }, g, { lateral: 'velocity' });
    return dot(sub(r.body.pos, ecefToEci(base.padEcef, r.t, base.omega)), reference);
  };

  if (missFor(0) <= 0) return 0;              // 不点火就已经落在着陆场或更近
  if (missFor(maxBurn) > 0) return maxBurn;   // 推进剂耗尽也飞不回来，如实交给着陆判失败

  // 每次迭代都要重跑一整段下降（约 60 ms），所以偏差进入场坪量级就收手 ——
  // 剩下的残差由正式下降的横向制导修掉，继续二分只是白花时间。
  const tolerance = g.padRadius * SHOOTING_TOLERANCE;
  let lo = 0;
  let hi = maxBurn;
  for (let i = 0; i < SHOOTING_MAX_ITERATIONS; i++) {
    const mid = (lo + hi) / 2;
    const miss = missFor(mid);
    if (Math.abs(miss) <= tolerance) return mid;
    if (miss > 0) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** 反推最多能用多少推进剂：留一半给再入与着陆。 */
function boostbackBudget(body: BodyState, stage: Stage): number {
  const usable = body.propellant * 0.55;
  const mdot = thrustAt(stage, altitudeOf(body.pos)) / exhaustVelocity(stage.ispVac);
  return mdot > 0 ? usable / mdot : 0;
}

/** 正式下降：记录轨迹与事件，返回着陆战报。 */
function solveDescent(
  input: DescentInput, g: GuidanceConfig, track: Track, events: MissionEvent[],
): LandingReport {
  const r = runDescent(input, g, { lateral: 'full', rec: { track, events } });
  if (r.reason === 'pushed-up') {
    return noSuccess(
      '着陆点火后推力收不到重量以下，箭体被自己推离地面 —— '
      + '减少着陆点火台数，或降低发动机的最小节流',
      true, r.body.propellant,
    );
  }
  if (r.reason === 'timeout') {
    return noSuccess('下降段超时，未能抵达地面', true, r.body.propellant);
  }
  return finishLanding(r.body, r.t, input, g, events, track);
}

/** 触地判定：落点距离与着地速度两项同时达标才算成功。 */
function finishLanding(
  body: BodyState, t: number, input: DescentInput,
  g: GuidanceConfig, events: MissionEvent[], track: Track,
): LandingReport {
  const padAt = ecefToEci(input.padEcef, t, input.omega);
  const miss = padMissDistance(body.pos, padAt);
  const speed = norm(sub(body.vel, carriedVelocity(padAt, input.omega)));

  const faults: string[] = [];
  if (miss > g.padRadius) faults.push(`偏离着陆场 ${(miss / 1000).toFixed(2)} km`);
  if (speed > g.touchdownSpeed) {
    faults.push(`着地速度 ${speed.toFixed(1)} m/s 超出着陆腿承受上限`);
  }
  const success = faults.length === 0;

  events.push({
    t, key: `${input.label}-touchdown`,
    label: `${input.label} ${success ? '着陆成功' : '着陆失败'}`,
    detail: success ? '精确软着陆' : faults.join('，且'),
  });

  // 触地那一步会略微穿过地表，把最后一帧整体落到静止的地面状态，
  // 免得回放时箭体扎进地心。整帧一起改，不留下半新半旧的混合状态。
  if (track.times.length > 0) {
    const last = track.frames[track.frames.length - 1];
    last.pos = surfaceOf(last.pos);
    last.vel = [0, 0, 0];
    last.throttle = 0;
    last.thrust = 0;
    last.alt = 0;
    last.speed = 0;
    last.q = 0;
    last.accelG = 0;
  }

  return {
    attempted: true, success,
    missDistance: miss,
    touchdownSpeed: speed,
    propellantLeft: body.propellant,
    reason: success ? '精确软着陆' : faults.join('，且'),
  };
}

function solveStage2Recovery(
  vehicle: Vehicle, t0: number, start: BodyState, omega: number,
  track: Track, events: MissionEvent[],
): { report: LandingReport; padEcef: Vec3 } {
  const stage = vehicle.stage2;
  const coastForces = recoveryForces(stage, omega);

  // 在轨滑行拉开与荷载的距离
  let r = propagate(start, t0, {
    forces: coastForces,
    control: coasting,
    stop: (_b, t) => (t >= t0 + DEPLOY_TO_DEORBIT ? 'done' : null),
    maxDuration: DEPLOY_TO_DEORBIT,
    track,
  });

  // 离轨点火：把近地点压到 −80 km，确保捕获再入
  const deorbitStart = r.t;
  r = propagate(r.body, r.t, {
    forces: coastForces,
    control: (b) => ({ throttle: 1, dir: retrogradeHorizontal(b.pos, b.vel) }),
    stop: (b) => {
      if (b.propellant <= 0) return 'dry';
      if (orbitElements(b.pos, b.vel).periapsisAlt <= -80_000) return 'done';
      return null;
    },
    maxDuration: 500,
    track,
  });
  events.push({
    t: deorbitStart, key: 's2-deorbit', label: '二级离轨点火',
    detail: '逆行制动，压低近地点进入大气',
  });

  if (r.reason === 'dry') {
    return {
      report: noSuccess('推进剂不足以完成离轨点火', true),
      padEcef: surfaceEcef(start.pos, t0, omega),
    };
  }

  const base: DescentInput = {
    start: r.body, t0: r.t, stage, padEcef: surfaceEcef(r.body.pos, r.t, omega),
    boostbackDuration: 0, omega, label: '二级',
  };
  base.padEcef = naturalLandingSite(base, vehicle.guidance);
  return { report: solveDescent(base, vehicle.guidance, track, events), padEcef: base.padEcef };
}

/** 处置点火把近地点压到这个高度 [m]，保证一圈之内被大气捕获。 */
const DISPOSAL_PERIGEE = -60_000;
/** 再入界面高度 [m]，穿过它就算回到大气层 */
const REENTRY_INTERFACE = 85_000;

/**
 * 二级离轨处置：部署完就用剩余推进剂逆行制动，受控再入坠入海域 ——
 * 真实任务不会把一枚整箭大小的太空垃圾留在轨道上。
 * 处置只需把近地点压进大气，与「回收」（着陆，暂未开放）是两回事。
 * 返回战报里 stage2 一栏的说明文字。
 */
function disposeStage2(
  vehicle: Vehicle, t0: number, start: BodyState, omega: number,
  track: Track, events: MissionEvent[],
): string {
  const forces = recoveryForces(vehicle.stage2, omega);

  // 在轨滑行拉开与荷载的距离
  let r = propagate(start, t0, {
    forces,
    control: coasting,
    stop: (_b, t) => (t >= t0 + DEPLOY_TO_DEORBIT ? 'go' : null),
    maxDuration: DEPLOY_TO_DEORBIT,
    track,
  });

  const burnStart = r.t;
  r = propagate(r.body, r.t, {
    forces,
    control: (b) => ({ throttle: 1, dir: retrogradeHorizontal(b.pos, b.vel) }),
    stop: (b) => {
      if (b.propellant <= 0) return 'dry';
      if (orbitElements(b.pos, b.vel).periapsisAlt <= DISPOSAL_PERIGEE) return 'done';
      return null;
    },
    maxDuration: 500,
    track,
  });
  events.push({
    t: burnStart, key: 's2-disposal', label: '二级处置点火',
    detail: '部署完成，逆行制动压低近地点 —— 受控再入，不留轨道垃圾',
  });

  if (r.reason === 'dry' && orbitElements(r.body.pos, r.body.vel).periapsisAlt > 0) {
    events.push({
      t: r.t, key: 's2-disposal-dry', label: '处置推进剂耗尽',
      detail: '近地点未能压入大气，二级残留轨道',
    });
    propagate(r.body, r.t, {
      forces,
      control: coasting,
      stop: (b) => (altitudeOf(b.pos) <= 0 ? 'ground' : null),
      maxDuration: 2500,
      track,
    });
    return '处置推进剂不足，残留轨道';
  }

  // 滑行到再入界面，再一路到溅落
  r = propagate(r.body, r.t, {
    forces,
    control: coasting,
    stop: (b) => (altitudeOf(b.pos) <= REENTRY_INTERFACE ? 'entry' : null),
    maxDuration: 4000,
    track,
  });
  events.push({
    t: r.t, key: 's2-entry', label: '二级再入大气',
    detail: '无热防护的箭体在再入中解体烧蚀，残片落向开阔海域',
  });
  r = propagate(r.body, r.t, {
    forces,
    control: coasting,
    stop: (b) => (altitudeOf(b.pos) <= 0 ? 'splash' : null),
    maxDuration: 1200,
    track,
  });
  events.push({
    t: r.t, key: 's2-splash', label: '二级残骸溅落',
    detail: '处置完成，轨道上只留下荷载',
  });
  return '已受控离轨处置，残骸落入开阔海域';
}

// ── 顶层求解 ───────────────────────────────────────────────────────────────

export function solveMission(vehicle: Vehicle): MissionSolution {
  const startedAt = performance.now();
  const g = vehicle.guidance;
  const omega = omegaFor(g.earthRotation);

  const stack = emptyTrack();
  const upper = emptyTrack();
  const booster = emptyTrack();
  const payload = emptyTrack();
  const events: MissionEvent[] = [];

  const launchSiteEcef = ecefFromLatLon(g.launchLatitude, 0);
  const ascent = solveAscent(vehicle, omega, stack, upper, events);

  // —— 一级回收 ——
  let padS1Ecef = launchSiteEcef;
  let stage1Report = noSuccess('未进入回收航段', false);

  if (ascent.separation) {
    const sep = ascent.separation;
    // 滑行掉头只跑一次并直接记进一级轨迹；打靶与正式下降都从掉头后的状态出发
    const flip = flipCoast(sep.body, sep.t, vehicle.stage1, omega, isRTLS(g), booster);
    const base: DescentInput = {
      start: flip.body, t0: flip.t, stage: vehicle.stage1,
      padEcef: launchSiteEcef, boostbackDuration: 0, omega, label: '一级',
    };

    // 返回发射场时着陆区设在发射工位旁不远处
    if (isRTLS(g)) {
      const { east } = enuFrame(launchSiteEcef);
      padS1Ecef = surfaceOf(lincomb(launchSiteEcef, 1, east, RTLS_PAD_OFFSET));
    }

    if (flip.reason === 'ground') {
      // 分离太低，掉头还没做完就触地 —— 没有任何回收余地，如实判着陆失败
      if (!isRTLS(g)) padS1Ecef = surfaceEcef(flip.body.pos, flip.t, omega);
      base.padEcef = padS1Ecef;
      stage1Report = finishLanding(flip.body, flip.t, base, g, events, booster);
    } else {
      if (isRTLS(g)) {
        // 反推时长用打靶法反解
        base.padEcef = padS1Ecef;
        base.boostbackDuration = solveBoostbackDuration(
          base, g, boostbackBudget(flip.body, vehicle.stage1),
        );
      } else {
        // 海上平台：先算出箭体自然会停在哪里，再把驳船开过去
        padS1Ecef = naturalLandingSite(base, g);
      }
      base.padEcef = padS1Ecef;
      stage1Report = solveDescent(base, g, booster, events);
    }
  }

  // —— 二级回收（可选）与荷载在轨滑行 ——
  let padS2Ecef: Vec3 | null = null;
  let stage2Report = noSuccess(
    g.stage2Recovery ? '未能入轨，回收取消' : '本构型不回收二级', false,
  );

  if (ascent.deploy) {
    const deploy = ascent.deploy;
    if (g.stage2Recovery && ascent.orbitAchieved) {
      const result = solveStage2Recovery(vehicle, deploy.t, deploy.body, omega, upper, events);
      stage2Report = result.report;
      padS2Ecef = result.padEcef;
    } else if (ascent.orbitAchieved) {
      // 不回收 ≠ 不管：部署完做处置点火，受控再入
      stage2Report = noSuccess(
        disposeStage2(vehicle, deploy.t, deploy.body, omega, upper, events), false,
      );
    } else {
      // 没入轨：二级本来就在弹道上，让它落完
      propagate(deploy.body, deploy.t, {
        forces: recoveryForces(vehicle.stage2, omega),
        control: coasting,
        stop: (b) => (altitudeOf(b.pos) <= 0 ? 'ground' : null),
        maxDuration: 2500,
        track: upper,
      });
    }
    propagate(deploy.payload, deploy.t, {
      forces: inertForces(omega),
      control: coasting,
      stop: (b) => (altitudeOf(b.pos) <= 0 ? 'ground' : null),
      maxDuration: Math.max(2500, lastTime(upper) - deploy.t + 200),
      track: payload,
    });
  }

  const duration = Math.max(lastTime(stack), lastTime(upper), lastTime(booster), lastTime(payload));
  // 最大动压与峰值过载只统计上升段：回收段再入时动压同样很高，
  // 但那是另一回事，混在一起会让 Max-Q 这个上升段专有指标失去意义。
  const peak = peakTelemetry([stack, upper], ascent.endTime);

  if (peak.maxQ > 0) {
    events.push({
      t: peak.maxQTime, key: 'maxq', label: '最大动压 Max-Q',
      detail: `${(peak.maxQ / 1000).toFixed(1)} kPa @ ${(peak.maxQAlt / 1000).toFixed(1)} km`,
    });
  }
  events.sort((a, b) => a.t - b.t);

  const report: MissionReport = {
    orbitAchieved: ascent.orbitAchieved,
    orbit: ascent.orbit,
    targetOrbitAlt: g.targetOrbitAlt,
    payloadDelivered: ascent.deploy !== null && ascent.orbitAchieved,
    ...peak,
    mecoTime: ascent.meco.t,
    mecoAlt: ascent.meco.alt,
    mecoSpeed: ascent.meco.speed,
    stage1: stage1Report,
    stage2: stage2Report,
    solveMs: performance.now() - startedAt,
  };

  return {
    vehicle, omega, stack, upper, booster, payload, events, report,
    launchSiteEcef, padS1Ecef, padS2Ecef, duration,
    fairingJettisonTime: events.find((e) => e.key === 'fairing')?.t ?? Infinity,
  };
}

const lastTime = (t: Track): number => (t.times.length ? t.times[t.times.length - 1] : 0);

function peakTelemetry(tracks: Track[], until: number) {
  let maxQ = 0;
  let maxQTime = 0;
  let maxQAlt = 0;
  let maxAccelG = 0;
  for (const track of tracks) {
    for (let i = 0; i < track.frames.length; i++) {
      if (track.times[i] > until) break;
      const f = track.frames[i];
      if (f.q > maxQ) {
        maxQ = f.q;
        maxQTime = track.times[i];
        maxQAlt = f.alt;
      }
      if (f.accelG > maxAccelG) maxAccelG = f.accelG;
    }
  }
  return { maxQ, maxQTime, maxQAlt, maxAccelG };
}

