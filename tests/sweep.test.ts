import { describe, it } from 'vitest';
import { defaultParams, RECOVERY_RTLS, type Params } from '../src/sim/params';
import { buildVehicle } from '../src/sim/vehicle';
import { solveMission } from '../src/sim/mission';

function row(label: string, o: Partial<Params>) {
  const v = buildVehicle({ ...defaultParams(), ...o });
  const r = solveMission(v).report;
  return `${label.padEnd(26)} 入轨 ${r.orbitAchieved ? '✔' : '✘'} ` +
    `${(r.orbit.periapsisAlt / 1000).toFixed(0).padStart(5)}×${(r.orbit.apoapsisAlt / 1000).toFixed(0).padStart(5)} km | ` +
    `一级 ${r.stage1.success ? '✔' : '✘'} 偏差 ${r.stage1.missDistance.toFixed(0).padStart(6)} m ` +
    `着地 ${r.stage1.touchdownSpeed.toFixed(1).padStart(6)} m/s 余料 ${(r.stage1.propellantLeft / 1000).toFixed(1).padStart(5)} t`;
}

describe('parameter sweeps', () => {
  it('ASDS 回收推进剂预留', () => {
    const out = [13, 14, 15, 16, 17, 18, 20, 22].map((p) =>
      row(`ASDS 预留 ${p}%`, { s1RecoveryPropellant: p }));
    console.log('\n' + out.join('\n'));
  });

  it('RTLS 回收推进剂预留', () => {
    const out = [12, 14, 16, 18, 20, 24, 28].map((p) =>
      row(`RTLS 预留 ${p}%`, { recoveryMode: RECOVERY_RTLS, s1RecoveryPropellant: p }));
    console.log('\n' + out.join('\n'));
  });

  it('荷载扫描（ASDS 预留 10%）', () => {
    const out = [2000, 5000, 10000, 13000, 16000, 20000].map((m) =>
      row(`荷载 ${m / 1000} t`, { payloadMass: m, s1RecoveryPropellant: 10 }));
    console.log('\n' + out.join('\n'));
  });

  it('着陆点火台数', () => {
    const out = [1, 2, 3].map((n) =>
      row(`RTLS 预留20% 着陆${n}台`, {
        recoveryMode: RECOVERY_RTLS, s1RecoveryPropellant: 20, s1LandingEngines: n,
      }));
    console.log('\n' + out.join('\n'));
  });
});
