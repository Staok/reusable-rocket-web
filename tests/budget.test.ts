import { describe, expect, it } from 'vitest';
import {
  clampParam, defaultParams, sanitizeParams, RECOVERY_RTLS, type Params,
} from '../src/sim/params';
import { buildVehicle } from '../src/sim/vehicle';
import { solveMission } from '../src/sim/mission';
import { computeBudget } from '../src/sim/budget';

/** 预检的判定应当与真实解算结果方向一致。 */
function compare(label: string, o: Partial<Params>) {
  const v = buildVehicle({ ...defaultParams(), ...o });
  const b = computeBudget(v);
  const r = solveMission(v).report;
  console.log(
    `${label.padEnd(22)} 预检 ${b.level.padEnd(4)} `
    + `入轨余量 ${(b.margin / 1000).toFixed(2).padStart(6)} km/s  `
    + `回收余量 ${(b.recoveryMargin / 1000).toFixed(2).padStart(6)} km/s  ‖  `
    + `实测 入轨 ${r.orbitAchieved ? '✔' : '✘'}  一级 ${r.stage1.success ? '✔' : '✘'}`,
  );
  return { budget: b, report: r };
}

describe('发射前预检', () => {
  it('默认构型应判为可行，且实测确实可行', () => {
    const { budget, report } = compare('默认', {});
    expect(budget.level).not.toBe('fail');
    expect(budget.margin).toBeGreaterThan(0);
    expect(report.orbitAchieved).toBe(true);
    expect(report.stage1.success).toBe(true);
  });

  it('推重比不足会被拦下', () => {
    const { budget } = compare('3 台发动机', { s1EngineCount: 3 });
    expect(budget.level).toBe('fail');
    expect(budget.checks.find((c) => c.label === '起飞推重比')?.level).toBe('fail');
  });

  it('荷载过重时入轨余量为负', () => {
    const { budget, report } = compare('荷载 28 t', { payloadMass: 28000 });
    expect(budget.margin).toBeLessThan(0);
    expect(report.orbitAchieved).toBe(false);
  });

  it('回收预留过少时回收余量为负', () => {
    const { budget, report } = compare('预留 3%', { s1RecoveryPropellant: 3 });
    expect(budget.recoveryMargin).toBeLessThan(0);
    expect(report.stage1.success).toBe(false);
  });

  it('回收预留处在边界时至少给出警告', () => {
    // 预检是解析估算，临界附近不保证与数值解算同号，但绝不该判成"充足"
    const { budget, report } = compare('预留 5%', { s1RecoveryPropellant: 5 });
    expect(budget.checks.find((c) => c.label === '回收 Δv 余量')?.level).not.toBe('ok');
    expect(report.stage1.success).toBe(false);
  });

  it('着陆点火台数过多会被判为无法悬停', () => {
    const { budget } = compare('着陆点 3 台', { s1LandingEngines: 3 });
    expect(budget.checks.find((c) => c.label === '着陆推重比')?.level).toBe('fail');
  });

  it('RTLS 在低预留下会被判回收余量不足', () => {
    const low = compare('RTLS 预留 10%', { recoveryMode: RECOVERY_RTLS, s1RecoveryPropellant: 10 });
    expect(low.budget.recoveryMargin).toBeLessThan(0);
    expect(low.report.stage1.success).toBe(false);

    const ok = compare('RTLS 预留 19%', { recoveryMode: RECOVERY_RTLS, s1RecoveryPropellant: 19 });
    expect(ok.budget.recoveryMargin).toBeGreaterThan(0);
    expect(ok.report.stage1.success).toBe(true);
  });

  it('预检判"绿"的回收构型必须真的能落回来', () => {
    // 解析 Δv 账算不出真实的失败机制（预留不足时制导会低权限长烧、把推进剂
    // 耗在半空），所以它天然偏乐观。判"充足"的门槛必须留足这段差价 ——
    // 实测 ASDS 的成功下界在 8%（摔）与 9%（成）之间。
    for (const pct of [3, 5, 8]) {
      const { budget, report } = compare(`预留 ${pct}%`, { s1RecoveryPropellant: pct });
      expect(report.stage1.success).toBe(false);
      expect(budget.checks.find((c) => c.label === '回收 Δv 余量')?.level).not.toBe('ok');
    }
    for (const pct of [12, 15]) {
      const { budget, report } = compare(`预留 ${pct}%`, { s1RecoveryPropellant: pct });
      expect(report.stage1.success).toBe(true);
      expect(budget.checks.find((c) => c.label === '回收 Δv 余量')?.level).toBe('ok');
    }
  });

  it('Δv 瀑布各项之和等于总需求', () => {
    const b = computeBudget(buildVehicle(defaultParams()));
    const sum = b.items.reduce((acc, i) => acc + (i.kind === 'need' ? i.value : -i.value), 0);
    expect(sum).toBeCloseTo(b.required, 6);
  });

  it('锁定的参数在任何写入路径下都钉在默认值', () => {
    // 二级回收暂未开放：滑块 / 弹窗 / URL 都改不动它
    expect(clampParam('stage2Recovery', 1)).toBe(0);
    const fromUrl = sanitizeParams({ stage2Recovery: 1, s2ThrottleMin: 20 });
    expect(fromUrl.stage2Recovery).toBe(0);
    expect(fromUrl.s2ThrottleMin).toBe(40);
    expect(buildVehicle(fromUrl).guidance.stage2Recovery).toBe(false);
  });
});
