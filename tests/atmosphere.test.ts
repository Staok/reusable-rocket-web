/**
 * 大气模型必须复现《U.S. Standard Atmosphere, 1976》官方表 I。
 *
 * 这里不是"跑通就行"的冒烟测试，而是**对着公开的权威数值逐点核对**：
 * 大气密度以指数量级影响气动损失、最大动压与再入减速，
 * 一旦这张表被改坏，整个模拟给出的数字就不再有说服力。
 */

import { describe, expect, it } from 'vitest';
import {
  ATMOSPHERE_TOP, density, machNumber, pressure, pressureRatio,
  speedOfSound, temperature, dragCoefficientFactor,
} from '../src/sim/constants';

/** [US1976] 表 I：高度 [m] → 温度 [K]、压强 [Pa]、密度 [kg/m³]。 */
const TABLE: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 288.15, 101_325, 1.2250],
  [5_000, 255.65, 54_019.9, 0.73643],
  [10_000, 223.15, 26_436.3, 0.41271],
  [11_000, 216.65, 22_632.1, 0.36391],
  [15_000, 216.65, 12_044.6, 0.19367],
  [20_000, 216.65, 5_474.89, 0.088035],
  [25_000, 221.65, 2_511.02, 0.039466],
  [32_000, 228.65, 868.019, 0.013225],
  [47_000, 270.65, 110.906, 0.0014275],
  [51_000, 270.65, 66.9389, 0.00086160],
  [71_000, 214.65, 3.95642, 0.000064211],
  [84_852, 186.946, 0.37338, 0.000006958],
];

/** 相对误差。 */
const rel = (got: number, want: number) => Math.abs(got - want) / want;

describe('US1976 标准大气', () => {
  it.each(TABLE)('%i m 处的温度/压强/密度与官方表一致', (h, T, p, rho) => {
    expect(temperature(h)).toBeCloseTo(T, 2);
    expect(rel(pressure(h), p)).toBeLessThan(1e-3);
    expect(rel(density(h), rho)).toBeLessThan(1e-3);
  });

  it('层界处压强与密度连续', () => {
    // 每层内部用闭式解、层界用官方基准压强起算；两者必须在层界重合，
    // 否则说明公式或基准值抄错了。
    for (const h of [11_000, 20_000, 32_000, 47_000, 51_000, 71_000, 84_852]) {
      expect(rel(pressure(h - 0.001), pressure(h + 0.001))).toBeLessThan(2e-3);
      expect(rel(density(h - 0.001), density(h + 0.001))).toBeLessThan(2e-3);
    }
  });

  it('压强与密度处处单调下降', () => {
    let lastP = Infinity;
    let lastRho = Infinity;
    for (let h = 0; h < ATMOSPHERE_TOP; h += 250) {
      const p = pressure(h);
      const rho = density(h);
      expect(p).toBeLessThan(lastP);
      expect(rho).toBeLessThan(lastRho);
      lastP = p;
      lastRho = rho;
    }
  });

  it('理想气体状态方程处处成立：ρ = p/(R·T)', () => {
    for (let h = 0; h < 120_000; h += 1_000) {
      expect(rel(density(h) * 287.0528 * temperature(h), pressure(h))).toBeLessThan(1e-9);
    }
  });

  it('大气上界之上一律为零，且此处动压已可忽略', () => {
    expect(density(ATMOSPHERE_TOP)).toBe(0);
    expect(pressure(ATMOSPHERE_TOP + 1)).toBe(0);
    // 以 8 km/s 掠过上界，动压不足 0.01 Pa —— 截断不会造成可观的物理误差
    const qAtCut = 0.5 * density(ATMOSPHERE_TOP - 1) * 8000 ** 2;
    expect(qAtCut).toBeLessThan(0.01);
  });

  it('海平面以下按海平面处理，不产生非有限值', () => {
    expect(density(-100)).toBeCloseTo(1.225, 3);
    expect(pressureRatio(-100)).toBeCloseTo(1, 6);
    expect(pressureRatio(0)).toBe(1);
  });

  it('声速与马赫数量级正确', () => {
    expect(speedOfSound(0)).toBeCloseTo(340.29, 1);     // 15 °C 干空气
    expect(speedOfSound(11_000)).toBeCloseTo(295.07, 1); // 对流层顶
    expect(machNumber(340.29, 0)).toBeCloseTo(1, 3);
  });

  it('阻力系数在 Mach 0 归一，跨声速处出现阻力峰', () => {
    expect(dragCoefficientFactor(0)).toBeCloseTo(1, 9);
    expect(dragCoefficientFactor(-5)).toBeCloseTo(1, 9);      // 钳制到下界
    expect(dragCoefficientFactor(1)).toBeCloseTo(0.72 / 0.3, 9);
    // 峰值确实在 Mach 1 附近，而不是在亚声速或高超声速端
    let peak = 0;
    let peakMach = 0;
    for (let m = 0; m <= 12; m += 0.01) {
      const c = dragCoefficientFactor(m);
      if (c > peak) { peak = c; peakMach = m; }
    }
    expect(peakMach).toBeGreaterThan(0.9);
    expect(peakMach).toBeLessThan(1.1);
    expect(dragCoefficientFactor(50)).toBeCloseTo(dragCoefficientFactor(10), 9); // 上界外钳制
  });
});
