/**
 * 参数扫描：验证关键取舍的**趋势**，而不是某一个数值。
 * 这些趋势是设计上的承诺（"荷载越重余量越小"、"预留有上下两个失败边界"），
 * 一旦被改坏，说明物理模型的定性行为出了问题。
 */

import { describe, expect, it } from 'vitest';
import { computeBudget } from '../src/sim/budget';
import { defaultParams, RECOVERY_RTLS, type Params } from '../src/sim/params';
import { buildVehicle } from '../src/sim/vehicle';
import { solveMission, type MissionReport } from '../src/sim/mission';

function run(label: string, o: Partial<Params>): MissionReport {
  const v = buildVehicle({ ...defaultParams(), ...o });
  const r = solveMission(v).report;
  console.log(
    `${label.padEnd(24)} 入轨 ${r.orbitAchieved ? '✔' : '✘'} `
    + `${(r.orbit.periapsisAlt / 1000).toFixed(0).padStart(5)}×`
    + `${(r.orbit.apoapsisAlt / 1000).toFixed(0).padStart(5)} km | `
    + `一级 ${r.stage1.success ? '✔' : '✘'} `
    + `偏差 ${r.stage1.missDistance.toFixed(0).padStart(6)} m `
    + `着地 ${r.stage1.touchdownSpeed.toFixed(1).padStart(6)} m/s `
    + `余料 ${(r.stage1.propellantLeft / 1000).toFixed(1).padStart(5)} t`,
  );
  return r;
}

describe('参数取舍的趋势', () => {
  it('回收推进剂预留存在上下两个失败边界，中间才成功', () => {
    const results = [6, 11, 15, 18, 24].map((p) => ({
      p, r: run(`ASDS 预留 ${p}%`, { s1RecoveryPropellant: p }),
    }));
    const ok = results.filter((x) => x.r.stage1.success).map((x) => x.p);
    // 中间区间必须成功
    expect(ok).toContain(15);
    // 两端必须失败：预留太少回不来，太多则着陆时箭体过重推不住
    expect(results.find((x) => x.p === 6)!.r.stage1.success).toBe(false);
    expect(results.find((x) => x.p === 24)!.r.stage1.success).toBe(false);
  });

  it('RTLS 比 ASDS 需要更多回收推进剂', () => {
    const asds = run('ASDS 预留 15%', { s1RecoveryPropellant: 15 });
    const rtlsLow = run('RTLS 预留 15%', {
      recoveryMode: RECOVERY_RTLS, s1RecoveryPropellant: 15,
    });
    const rtlsOk = run('RTLS 预留 19%', {
      recoveryMode: RECOVERY_RTLS, s1RecoveryPropellant: 19,
    });
    expect(asds.stage1.success).toBe(true);
    expect(rtlsLow.stage1.success).toBe(false);
    expect(rtlsOk.stage1.success).toBe(true);
  });

  it('荷载越重，入轨余量越小，直到入不了轨', () => {
    const margins = [2000, 10000, 18000].map((m) => {
      run(`荷载 ${m / 1000} t`, { payloadMass: m });
      return computeBudget(buildVehicle({ ...defaultParams(), payloadMass: m })).margin;
    });
    expect(margins[0]).toBeGreaterThan(margins[1]);
    expect(margins[1]).toBeGreaterThan(margins[2]);
    expect(run('荷载 28 t', { payloadMass: 28000 }).orbitAchieved).toBe(false);
  });

  it('着陆点火台数过多会因为节流不下去而被自己推上天', () => {
    const one = run('着陆 1 台', { s1LandingEngines: 1 });
    const three = run('着陆 3 台', { s1LandingEngines: 3 });
    expect(one.stage1.success).toBe(true);
    expect(three.stage1.success).toBe(false);
    // 失败的机制必须是"推不下去"而不是别的什么 —— 这正是这个参数存在的意义。
    // 三台发动机即使收到节流下限，推力仍大于空箭重量，箭体被自己顶回天上。
    expect(three.stage1.reason).toContain('推离地面');
  });
});
