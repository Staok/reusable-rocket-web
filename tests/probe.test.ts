import { describe, expect, it } from 'vitest';
import { defaultParams, RECOVERY_RTLS, type Params } from '../src/sim/params';
import { buildVehicle } from '../src/sim/vehicle';
import { solveMission, type MissionSolution } from '../src/sim/mission';

function fly(name: string, overrides: Partial<Params> = {}): MissionSolution {
  const sol = solveMission(buildVehicle({ ...defaultParams(), ...overrides }));
  const r = sol.report;
  const v = sol.vehicle;
  console.log(
    `\n═══ ${name} ═══\n`
    + `GLOW ${(v.glow / 1000).toFixed(1)} t  TWR ${v.liftoffTWR.toFixed(2)}  `
    + `全长 ${v.totalHeight.toFixed(1)} m  解算 ${r.solveMs.toFixed(0)} ms\n`
    + `MECO  t=${r.mecoTime.toFixed(0)}s  ${(r.mecoAlt / 1000).toFixed(1)} km  `
    + `${(r.mecoSpeed / 1000).toFixed(2)} km/s\n`
    + `MaxQ  ${(r.maxQ / 1000).toFixed(1)} kPa @ ${(r.maxQAlt / 1000).toFixed(1)} km  `
    + `峰值过载 ${r.maxAccelG.toFixed(2)} g\n`
    + `入轨  ${r.orbitAchieved ? '✔' : '✘'}  `
    + `${(r.orbit.periapsisAlt / 1000).toFixed(0)}×${(r.orbit.apoapsisAlt / 1000).toFixed(0)} km  `
    + `e=${r.orbit.eccentricity.toFixed(4)}  倾角 ${((r.orbit.inclination * 180) / Math.PI).toFixed(1)}°\n`
    + `一级  ${r.stage1.success ? '✔' : '✘'} ${r.stage1.reason}  `
    + `（偏差 ${r.stage1.missDistance.toFixed(1)} m，着地 ${r.stage1.touchdownSpeed.toFixed(2)} m/s，`
    + `余料 ${(r.stage1.propellantLeft / 1000).toFixed(1)} t）\n`
    + `二级  ${r.stage2.attempted ? (r.stage2.success ? '✔' : '✘') : '—'} ${r.stage2.reason}\n`
    + `时长  ${sol.duration.toFixed(0)} s`,
  );
  return sol;
}

describe('默认构型必须完成任务', () => {
  it('入轨 + 一级海上平台回收', () => {
    const { report, vehicle } = fly('默认 · ASDS');
    expect(report.orbitAchieved).toBe(true);
    expect(report.payloadDelivered).toBe(true);
    // 轨道要接近目标高度的圆轨道
    expect(report.orbit.eccentricity).toBeLessThan(0.03);
    expect(Math.abs(report.orbit.periapsisAlt - vehicle.guidance.targetOrbitAlt))
      .toBeLessThan(60_000);
    // 一级必须真的落在场坪上并软着陆
    expect(report.stage1.success).toBe(true);
    expect(report.stage1.missDistance).toBeLessThan(vehicle.guidance.padRadius);
    expect(report.stage1.touchdownSpeed).toBeLessThan(vehicle.guidance.touchdownSpeed);
  });

  it('返回发射场回收', () => {
    const { report } = fly('RTLS', { recoveryMode: RECOVERY_RTLS, s1RecoveryPropellant: 19 });
    expect(report.orbitAchieved).toBe(true);
    expect(report.stage1.success).toBe(true);
  });

  it('Max-Q 与 MECO 落在真实运载火箭的量级', () => {
    const { report } = fly('物理量级校核');
    expect(report.maxQ / 1000).toBeGreaterThan(20);
    expect(report.maxQ / 1000).toBeLessThan(60);
    expect(report.maxQAlt / 1000).toBeGreaterThan(8);
    expect(report.maxQAlt / 1000).toBeLessThan(18);
    expect(report.mecoSpeed / 1000).toBeGreaterThan(1.2);
    expect(report.mecoSpeed / 1000).toBeLessThan(3);
    expect(report.maxAccelG).toBeLessThan(8);
  });
});

describe('失败必须被如实判定', () => {
  it('推重比不足时不会假装成功入轨', () => {
    const { report } = fly('3 台发动机', { s1EngineCount: 3 });
    expect(report.orbitAchieved).toBe(false);
    expect(report.payloadDelivered).toBe(false);
  });

  it('荷载过重时入轨失败', () => {
    const { report } = fly('荷载 26 t', { payloadMass: 26000 });
    expect(report.orbitAchieved).toBe(false);
  });

  it('回收推进剂过少时一级回不来', () => {
    const { report } = fly('预留 4%', { s1RecoveryPropellant: 4 });
    expect(report.stage1.success).toBe(false);
  });
});

describe('地球自转是净收益', () => {
  /** 入轨后二级的剩余质量（干重 + 余料）—— 余料越多说明这趟越省。 */
  const massAtInsertion = (sol: MissionSolution) =>
    sol.upper.frames[sol.upper.frames.length - 1].mass;

  it('关掉自转后同一枚火箭入轨更吃力', () => {
    const withSpin = fly('有自转', { earthRotation: 1 });
    const noSpin = fly('无自转', { earthRotation: 0 });
    // 两者都被制导律送进同一条目标轨道，差别体现在推进剂消耗上：
    // 赤道自转白送的东向初速越多，入轨后剩下的推进剂就越多。
    expect(massAtInsertion(noSpin)).toBeLessThan(massAtInsertion(withSpin));
  });
});
