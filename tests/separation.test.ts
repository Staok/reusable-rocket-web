/**
 * 分离与部署的视觉连续性。
 *
 * 轨迹锚点约定：每条轨迹的 pos 是该飞行体自己的尾部（渲染网格的原点）。
 * 这组用例钉住三件事，防止"分离瞬间一级翻 180°/二级瞬移进一级/荷载从
 * 尾部冒出来"这类回归：
 *   · 一级姿态在分离前后连续，掉头是在滑行段里转过去的；
 *   · 二级从一级头顶出现（偏移恰为一级身长，沿箭体轴向）；
 *   · 荷载从二级头部沿轴向弹出。
 */
import { describe, expect, it } from 'vitest';
import { defaultParams, RECOVERY_RTLS } from '../src/sim/params';
import { buildVehicle, PAYLOAD_DRAG_AREA } from '../src/sim/vehicle';
import { sampleTrack, solveMission, type Track } from '../src/sim/mission';
import { angleBetween, dot, norm, normalize, sub, type Vec3 } from '../src/sim/vec3';

const deg = (rad: number) => (rad * 180) / Math.PI;
const dirAt = (track: Track, t: number): Vec3 => normalize(sampleTrack(track, t)!.dir);

describe('分离与部署的视觉连续性', () => {
  const sol = solveMission(buildVehicle(defaultParams()));
  const sepT = sol.events.find((e) => e.key === 'separation')!.t;
  const deployT = sol.events.find((e) => e.key === 'deploy')!.t;
  const stackLast = sol.stack.frames[sol.stack.frames.length - 1];

  it('一级姿态在分离瞬间连续，掉头在滑行段内完成', () => {
    expect(sol.booster.times[0]).toBeCloseTo(sepT, 3);
    // 分离首帧与整箭末帧同姿态（发动机仍朝后下方，绝不瞬间翻转）
    expect(deg(angleBetween(stackLast.dir, sol.booster.frames[0].dir))).toBeLessThan(2);
    // 姿态扫描：分离后 12 s 内每 0.5 s 的帧间转角有界 —— 是"转过去"的
    let maxStep = 0;
    for (let t = sepT; t < sepT + 12; t += 0.5) {
      maxStep = Math.max(maxStep, angleBetween(dirAt(sol.booster, t), dirAt(sol.booster, t + 0.5)));
    }
    expect(deg(maxStep)).toBeLessThan(18);
    // 掉头结束时已接近逆行（与分离姿态的夹角超过 140°）
    expect(deg(angleBetween(sol.booster.frames[0].dir, dirAt(sol.booster, sepT + 10.5))))
      .toBeGreaterThan(140);
  });

  it('二级从一级头顶出现：偏移恰为一级身长，沿分离时的箭体轴向', () => {
    const v = sol.vehicle;
    expect(sol.upper.times[0]).toBeCloseTo(sepT, 3);
    const offset = sub(sol.upper.frames[0].pos, stackLast.pos);
    expect(norm(offset)).toBeCloseTo(v.stage1.height, 0);
    expect(dot(normalize(offset), normalize(stackLast.vel))).toBeGreaterThan(0.999);
  });

  it('荷载从二级头部沿轴向弹出', () => {
    const v = sol.vehicle;
    const upperAtDeploy = sampleTrack(sol.upper, deployT)!;
    const p0 = sol.payload.frames[0];
    const offset = sub(p0.pos, upperAtDeploy.pos);
    expect(norm(offset)).toBeCloseTo(v.stage2.height + Math.sqrt(PAYLOAD_DRAG_AREA) / 2, 0);
    expect(dot(normalize(offset), normalize(upperAtDeploy.vel))).toBeGreaterThan(0.999);
    // 弹簧沿轴向向前：荷载相对二级的分离速度与轴向同向
    const rel = sub(p0.vel, upperAtDeploy.vel);
    expect(dot(normalize(rel), normalize(offset))).toBeGreaterThan(0.99);
  });

  it('极低空分离：掉头段触地立即停机，轨迹无负高度帧', () => {
    // 弱推力 + 重荷载 + 激进转弯把分离压到数百米：掉头做不完就会触地
    const low = solveMission(buildVehicle({
      ...defaultParams(), turnStartAlt: 100, turnEndAlt: 40, turnExponent: 0.3,
      s1RecoveryPropellant: 40, s1ThrustPerEngine: 405, payloadMass: 25_000,
    }));
    for (const f of low.booster.frames) expect(f.alt).toBeGreaterThanOrEqual(-1);
    expect(low.report.stage1.success).toBe(false);
  });

  it('RTLS：反推点火前掉头已到位，推力方向已是水平逆行', () => {
    const rtls = solveMission(buildVehicle({
      ...defaultParams(), recoveryMode: RECOVERY_RTLS, s1RecoveryPropellant: 19,
    }));
    const sep = rtls.events.find((e) => e.key === 'separation')!.t;
    const burn = rtls.events.find((e) => e.key === '一级-boostback');
    if (!burn) throw new Error('RTLS 任务应有一级反推点火事件');
    expect(burn.t).toBeGreaterThan(sep + 9);
    // 点火首帧姿态与点火指令（水平逆行）一致 —— 点火不再引起姿态阶跃
    const i = rtls.booster.times.findIndex((t) => t >= burn.t - 1e-6);
    const before = normalize(rtls.booster.frames[Math.max(0, i - 1)].dir);
    const after = normalize(rtls.booster.frames[i].dir);
    expect(deg(angleBetween(before, after))).toBeLessThan(10);
  });
});
