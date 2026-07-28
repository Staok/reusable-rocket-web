/** 飞行遥测 HUD、事件提示、任务战报。 */

import { orbitElements, ecefToEci, enuFrame } from '../sim/geo';
import { norm, rejectFrom, sub } from '../sim/vec3';
import {
  sampleTrack, trackActiveAt,
  type MissionEvent, type MissionReport, type MissionSolution,
} from '../sim/mission';
import { byId, distance, el, km, mass, missionTime, speed } from './format';

export interface Hud {
  load(sol: MissionSolution): void;
  update(t: number): void;
}

const row = (k: string, v: string): HTMLElement => {
  const node = el('div', 'hud-row');
  node.append(el('span', undefined, k), el('b', undefined, v));
  return node;
};

const bar = (frac: number): HTMLElement => {
  const box = el('div', 'hud-bar');
  const fill = el('i');
  fill.style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`;
  box.appendChild(fill);
  return box;
};

export function createHud(): Hud {
  const left = byId('hud-left');
  const right = byId('hud-right');
  const toast = byId('event-toast');

  let sol: MissionSolution | null = null;
  let lastEvent: MissionEvent | null = null;
  let toastUntil = 0;

  function update(t: number) {
    if (!sol) return;

    // ── 主飞行器 ────────────────────────────────────────────────────────
    const onUpper = trackActiveAt(sol.upper, t);
    const track = onUpper ? sol.upper : sol.stack;
    const f = sampleTrack(track, t);
    const nodes: HTMLElement[] = [];

    let current: MissionEvent | null = null;
    for (const ev of sol.events) {
      if (ev.t <= t + 1e-6) current = ev;
      else break;
    }
    nodes.push(el('div', 'hud-phase', current ? current.label : '待发射'));
    nodes.push(row('任务时间', missionTime(t)));

    if (f) {
      nodes.push(row('高度', km(f.alt, f.alt < 10_000 ? 2 : 1)));
      nodes.push(row('速度', speed(f.speed)));
      nodes.push(row('质量', mass(f.mass)));
      nodes.push(row('动压', `${(f.q / 1000).toFixed(1)} kPa`));
      nodes.push(row('过载', `${f.accelG.toFixed(2)} g`));
      nodes.push(el('div', 'hud-sep'));
      nodes.push(row('油门', `${(f.throttle * 100).toFixed(0)} %`));
      nodes.push(bar(f.throttle));

      if (f.alt > 90_000) {
        const orb = orbitElements(f.pos, f.vel);
        nodes.push(el('div', 'hud-sep'));
        nodes.push(row('近地点', Number.isFinite(orb.periapsisAlt) ? km(orb.periapsisAlt, 0) : '—'));
        nodes.push(row('远地点', Number.isFinite(orb.apoapsisAlt) ? km(orb.apoapsisAlt, 0) : '—'));
        nodes.push(row('偏心率', orb.eccentricity.toFixed(4)));
      }
    }
    left.replaceChildren(el('div', 'hud-title', onUpper ? '上面级' : '全箭'), ...nodes);

    // ── 一级 ────────────────────────────────────────────────────────────
    if (trackActiveAt(sol.booster, t)) {
      const b = sampleTrack(sol.booster, t)!;
      const pad = ecefToEci(sol.padS1Ecef, t, sol.omega);
      const { up } = enuFrame(b.pos);
      const miss = norm(rejectFrom(sub(b.pos, pad), up));
      const propellant = Math.max(0, b.mass - sol.vehicle.stage1.dryMass);
      const reserve = Math.max(1, sol.vehicle.stage1.propellantRecovery);

      right.replaceChildren(
        el('div', 'hud-title', '一级 · 回收'),
        row('高度', km(Math.max(0, b.alt), b.alt < 10_000 ? 2 : 1)),
        row('速度', speed(b.speed)),
        row('距着陆场', distance(miss)),
        el('div', 'hud-sep'),
        row('油门', `${(b.throttle * 100).toFixed(0)} %`),
        bar(b.throttle),
        row('推进剂', mass(propellant)),
        bar(propellant / reserve),
      );
      right.style.display = '';
    } else {
      right.style.display = 'none';
    }

    // ── 事件提示 ────────────────────────────────────────────────────────
    if (current && current !== lastEvent) {
      lastEvent = current;
      toastUntil = performance.now() + 3200;
      toast.replaceChildren(
        el('b', undefined, current.label),
        el('span', undefined, current.detail),
      );
      toast.classList.add('is-on');
    } else if (toastUntil && performance.now() > toastUntil) {
      toast.classList.remove('is-on');
      toastUntil = 0;
    }
  }

  return {
    load(next) {
      sol = next;
      lastEvent = null;
      toastUntil = 0;
      toast.classList.remove('is-on');
    },
    update,
  };
}

/** 任务战报：成功与失败都必须说清楚，不含糊。 */
export function renderReport(
  report: MissionReport,
  onReplay: () => void,
  onBack: () => void,
): void {
  const box = byId('report');
  const win = report.payloadDelivered && report.stage1.success
    && (!report.stage2.attempted || report.stage2.success);

  const lines: Array<[string, string, string]> = [
    [
      '入轨',
      report.orbitAchieved
        ? `${km(report.orbit.periapsisAlt, 0)} × ${km(report.orbit.apoapsisAlt, 0)}，`
          + `偏心率 ${report.orbit.eccentricity.toFixed(4)}`
        : '未达到闭合轨道，有效载荷没能送达',
      report.orbitAchieved ? 'ok' : 'fail',
    ],
    [
      '一级',
      report.stage1.attempted
        ? `${report.stage1.reason}（落点偏差 ${distance(report.stage1.missDistance)}，`
          + `着地 ${report.stage1.touchdownSpeed.toFixed(1)} m/s，`
          + `余料 ${mass(report.stage1.propellantLeft)}）`
        : report.stage1.reason,
      report.stage1.success ? 'ok' : report.stage1.attempted ? 'fail' : 'warn',
    ],
  ];

  if (report.stage2.attempted) {
    lines.push([
      '二级',
      `${report.stage2.reason}（落点偏差 ${distance(report.stage2.missDistance)}，`
        + `着地 ${report.stage2.touchdownSpeed.toFixed(1)} m/s）`,
      report.stage2.success ? 'ok' : 'fail',
    ]);
  }

  lines.push([
    '飞行',
    `MECO ${missionTime(report.mecoTime)} @ ${km(report.mecoAlt, 1)} / ${speed(report.mecoSpeed)}`
      + ` · 最大动压 ${(report.maxQ / 1000).toFixed(1)} kPa @ ${km(report.maxQAlt, 1)}`
      + ` · 峰值过载 ${report.maxAccelG.toFixed(2)} g`,
    'warn',
  ]);

  const actions = el('div', 'report-actions');
  const replay = el('button', 'btn btn-ghost', '重看一遍');
  replay.addEventListener('click', () => { box.hidden = true; onReplay(); });
  const back = el('button', 'btn btn-primary', '调整参数再飞');
  back.addEventListener('click', () => { box.hidden = true; onBack(); });
  const dismiss = el('button', 'btn btn-ghost', '关闭');
  dismiss.addEventListener('click', () => { box.hidden = true; });
  actions.append(dismiss, replay, back);

  box.replaceChildren(
    el('h3', undefined, win ? '任务完成' : '任务未达成'),
    el('p', 'report-sub',
      win
        ? '有效载荷进入预定轨道，一级完好回到着陆场。'
        : '下面是它究竟卡在了哪一步。'),
    (() => {
      const list = el('div', 'report-lines');
      for (const [k, v, lv] of lines) {
        const line = el('div', `report-line lv-${lv}`);
        line.append(el('b', undefined, k), el('span', undefined, v));
        list.appendChild(line);
      }
      return list;
    })(),
    actions,
  );
  box.hidden = false;
}
