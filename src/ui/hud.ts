/**
 * 飞行遥测 HUD、事件提示、任务战报。
 *
 * HUD 的行在 load() 时一次建好，之后每帧只改文本与进度条宽度。
 * 原先每帧 replaceChildren 重建约四十个节点，实测占掉整条帧管线的一半开销 ——
 * 而这些行的结构从头到尾都没变过，只有数字在变。
 */

import { KARMAN_LINE, machNumber } from '../sim/constants';
import { ecefToEci, orbitElements, padMissDistance } from '../sim/geo';
import {
  currentEvent, primaryTrack, sampleActive, trackActiveAt,
  type MissionEvent, type MissionReport, type MissionSolution,
} from '../sim/mission';
import { byId, distance, duration, el, km, mass, missionTime, pressure, speed } from './format';

export interface Hud {
  load(sol: MissionSolution): void;
  update(t: number): void;
  /** 只推进按墙上时间计的动画（事件提示淡出），暂停时也要调。 */
  tick(): void;
}

/** 一行「标签 — 数值」，返回可直接赋值的数值节点。 */
function makeRow(parent: HTMLElement, label: string): HTMLElement {
  const row = el('div', 'hud-row');
  const value = el('b');
  row.append(el('span', undefined, label), value);
  parent.appendChild(row);
  return value;
}

/** 一条进度条，返回可直接改宽度的填充节点。 */
function makeBar(parent: HTMLElement): HTMLElement {
  const box = el('div', 'hud-bar');
  const fill = el('i');
  box.appendChild(fill);
  parent.appendChild(box);
  return fill;
}

const setBar = (fill: HTMLElement, frac: number) => {
  fill.style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`;
};

/** 左栏：主飞行器。轨道要素只在出大气层后才有意义，用一个可折叠段落承载。 */
function buildVehiclePanel(root: HTMLElement) {
  root.replaceChildren();
  const title = el('div', 'hud-title', '全箭');
  const phase = el('div', 'hud-phase', '待发射');
  // 越过卡门线是全程最有仪式感的一刻，值得单独标出来
  const karman = el('div', 'hud-badge', `已越过卡门线 · ${KARMAN_LINE / 1000} km`);
  karman.hidden = true;
  root.append(title, phase, karman);

  const rows = {
    time: makeRow(root, '任务时间'),
    alt: makeRow(root, '高度'),
    speed: makeRow(root, '速度'),
    mach: makeRow(root, '马赫数'),
    mass: makeRow(root, '质量'),
    q: makeRow(root, '动压'),
    accel: makeRow(root, '过载'),
  };
  root.appendChild(el('div', 'hud-sep'));
  const throttle = makeRow(root, '油门');
  const throttleBar = makeBar(root);

  const orbitBox = el('div');
  orbitBox.appendChild(el('div', 'hud-sep'));
  const orbit = {
    peri: makeRow(orbitBox, '近地点'),
    apo: makeRow(orbitBox, '远地点'),
    ecc: makeRow(orbitBox, '偏心率'),
    period: makeRow(orbitBox, '周期'),
  };
  root.appendChild(orbitBox);

  return { title, phase, karman, rows, throttle, throttleBar, orbitBox, orbit };
}

/** 右栏：正在返场的一级。 */
function buildBoosterPanel(root: HTMLElement) {
  root.replaceChildren(el('div', 'hud-title', '一级 · 回收'));
  const rows = {
    alt: makeRow(root, '高度'),
    speed: makeRow(root, '速度'),
    miss: makeRow(root, '距着陆场'),
  };
  root.appendChild(el('div', 'hud-sep'));
  const throttle = makeRow(root, '油门');
  const throttleBar = makeBar(root);
  const propellant = makeRow(root, '推进剂');
  const propellantBar = makeBar(root);
  return { rows, throttle, throttleBar, propellant, propellantBar };
}

/** 轨道要素只在真正出了大气层之后才值得显示 [m] */
const ORBIT_READOUT_ALT = 90_000;
/** 事件提示的停留时长 [ms] */
const TOAST_MS = 3200;

export function createHud(): Hud {
  const left = buildVehiclePanel(byId('hud-left'));
  const right = buildBoosterPanel(byId('hud-right'));
  const rightRoot = byId('hud-right');
  const toast = byId('event-toast');

  let sol: MissionSolution | null = null;
  let lastEvent: MissionEvent | null = null;
  let toastUntil = 0;

  function update(t: number) {
    if (!sol) return;

    // ── 主飞行器 ────────────────────────────────────────────────────────
    const track = primaryTrack(sol, t);
    const f = sampleActive(track, t);
    left.title.textContent = track === sol.upper ? '上面级' : '全箭';

    const event = currentEvent(sol.events, t);
    left.phase.textContent = event ? event.label : '待发射';
    left.rows.time.textContent = missionTime(t);

    if (f) {
      left.rows.alt.textContent = km(f.alt, f.alt < 10_000 ? 2 : 1);
      left.rows.speed.textContent = speed(f.speed);
      // 大气层外声速无意义，马赫数只在还有空气的时候报
      left.rows.mach.textContent = f.alt < KARMAN_LINE
        ? `M ${machNumber(f.speed, f.alt).toFixed(2)}` : '—';
      left.karman.hidden = f.alt < KARMAN_LINE;
      left.rows.mass.textContent = mass(f.mass);
      left.rows.q.textContent = pressure(f.q);
      left.rows.accel.textContent = `${f.accelG.toFixed(2)} g`;
      left.throttle.textContent = `${(f.throttle * 100).toFixed(0)} %`;
      setBar(left.throttleBar, f.throttle);

      const showOrbit = f.alt > ORBIT_READOUT_ALT;
      left.orbitBox.hidden = !showOrbit;
      if (showOrbit) {
        const orb = orbitElements(f.pos, f.vel);
        left.orbit.peri.textContent = Number.isFinite(orb.periapsisAlt)
          ? km(orb.periapsisAlt, 0) : '—';
        left.orbit.apo.textContent = Number.isFinite(orb.apoapsisAlt)
          ? km(orb.apoapsisAlt, 0) : '—';
        left.orbit.ecc.textContent = orb.eccentricity.toFixed(4);
        left.orbit.period.textContent = Number.isFinite(orb.period)
          ? duration(orb.period) : '不闭合';
      }
    }

    // ── 一级 ────────────────────────────────────────────────────────────
    const booster = sampleActive(sol.booster, t);
    rightRoot.style.display = booster ? '' : 'none';
    if (booster) {
      const pad = ecefToEci(sol.padS1Ecef, t, sol.omega);
      right.rows.alt.textContent = km(Math.max(0, booster.alt), booster.alt < 10_000 ? 2 : 1);
      right.rows.speed.textContent = speed(booster.speed);
      right.rows.miss.textContent = distance(padMissDistance(booster.pos, pad));
      right.throttle.textContent = `${(booster.throttle * 100).toFixed(0)} %`;
      setBar(right.throttleBar, booster.throttle);
      right.propellant.textContent = mass(booster.propellant);
      setBar(right.propellantBar, booster.propellant / sol.vehicle.stage1.propellantRecovery);
    }

    // ── 事件提示 ────────────────────────────────────────────────────────
    if (event && event !== lastEvent) {
      lastEvent = event;
      toastUntil = performance.now() + TOAST_MS;
      toast.replaceChildren(
        el('b', undefined, event.label),
        el('span', undefined, event.detail),
      );
      toast.classList.add('is-on');
    } else {
      tick();
    }
  }

  /** 提示的到期时间按墙上时间算，因此暂停时也必须推进。 */
  function tick() {
    if (toastUntil && performance.now() > toastUntil) {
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
      // 分离前一级还没有独立轨迹，先把右栏藏起来
      rightRoot.style.display = trackActiveAt(next.booster, 0) ? '' : 'none';
    },
    update,
    tick,
  };
}

// ── 任务战报 ───────────────────────────────────────────────────────────────

type Level = 'ok' | 'warn' | 'fail';

/** 战报的显示与关闭都由这里拥有，调用方只管 show / hide。 */
export const report = {
  hide() { byId('report').hidden = true; },

  visible: () => !byId('report').hidden,

  /** 成功与失败都要说清楚，不含糊。 */
  show(r: MissionReport, onReplay: () => void, onBack: () => void) {
    const box = byId('report');
    const win = r.payloadDelivered && r.stage1.success
      && (!r.stage2.attempted || r.stage2.success);

    const lines: Array<[string, string, Level]> = [
      [
        '入轨',
        r.orbitAchieved
          ? `${km(r.orbit.periapsisAlt, 0)} × ${km(r.orbit.apoapsisAlt, 0)}，`
            + `偏心率 ${r.orbit.eccentricity.toFixed(4)}`
            + `（目标 ${km(r.targetOrbitAlt, 0)} 圆轨道）`
          : '未达到闭合轨道，有效载荷没能送达',
        r.orbitAchieved ? 'ok' : 'fail',
      ],
      [
        '一级',
        r.stage1.attempted
          ? `${r.stage1.reason}（落点偏差 ${distance(r.stage1.missDistance)}，`
            + `着地 ${r.stage1.touchdownSpeed.toFixed(1)} m/s，`
            + `余料 ${mass(r.stage1.propellantLeft)}）`
          : r.stage1.reason,
        r.stage1.success ? 'ok' : r.stage1.attempted ? 'fail' : 'warn',
      ],
    ];

    if (r.stage2.attempted) {
      lines.push([
        '二级',
        `${r.stage2.reason}（落点偏差 ${distance(r.stage2.missDistance)}，`
          + `着地 ${r.stage2.touchdownSpeed.toFixed(1)} m/s）`,
        r.stage2.success ? 'ok' : 'fail',
      ]);
    }

    lines.push([
      '飞行',
      `MECO ${missionTime(r.mecoTime)} @ ${km(r.mecoAlt, 1)} / ${speed(r.mecoSpeed)}`
        + ` · 最大动压 ${pressure(r.maxQ)} @ ${km(r.maxQAlt, 1)}（${missionTime(r.maxQTime)}）`
        + ` · 峰值过载 ${r.maxAccelG.toFixed(2)} g`,
      'warn',
    ]);

    const actions = el('div', 'report-actions');
    const button = (cls: string, label: string, onClick: () => void) => {
      const b = el('button', cls, label);
      b.addEventListener('click', () => { report.hide(); onClick(); });
      return b;
    };
    actions.append(
      button('btn btn-ghost', '关闭', () => {}),
      button('btn btn-ghost', '重看一遍', onReplay),
      button('btn btn-primary', '调整参数再飞', onBack),
    );

    const list = el('div', 'report-lines');
    for (const [k, text, level] of lines) {
      const line = el('div', `report-line lv-${level}`);
      line.append(el('b', undefined, k), el('span', undefined, text));
      list.appendChild(line);
    }

    box.replaceChildren(
      el('h3', undefined, win ? '任务完成' : '任务未达成'),
      el('p', 'report-sub', win
        ? '有效载荷进入预定轨道，一级完好回到着陆场。'
        : '下面是它究竟卡在了哪一步。'),
      list,
      actions,
    );
    box.hidden = false;
  },
};
