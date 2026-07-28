/**
 * 准备页：主要参数、发射前预检、Δv 瀑布、全参数只读摘要。
 *
 * 所有面板的骨架只建一次，参数变化时只改文本与条形宽度 ——
 * 滑块的 input 事件按指针移动频率触发，若每次都 replaceChildren 重建约一百个节点，
 * 拖动时每个事件要花掉十几毫秒，整条拖拽过程都在掉帧。
 */

import {
  GROUP_LABELS, PARAM_SPECS, PRIMARY_PARAMS, formatParam,
  type ParamGroup, type ParamKey, type Params,
} from '../sim/params';
import { buildVehicle, thrustAt, type Vehicle } from '../sim/vehicle';
import { BUDGET_ITEM_KEYS, computeBudget, type Budget, type Check } from '../sim/budget';
import { circularVelocity } from '../sim/geo';
import { primaryField, type Control, type ControlHost } from './controls';
import { byId, el, mass, speed } from './format';

export interface PrepView {
  refresh(params: Params): void;
}

/** 只读摘要与派生指标的行：一次建好，之后只改右侧数值。 */
interface ValueRow {
  root: HTMLElement;
  value: HTMLElement;
}

/** 瀑布图的一行。 */
interface BarRow {
  root: HTMLElement;
  fill: HTMLElement;
  num: HTMLElement;
  hint: HTMLElement | null;
}

/** 派生指标卡片。 */
const DERIVED: Array<{ label: string; unit: string; pick: (v: Vehicle, b: Budget) => string }> = [
  { label: '起飞总重 GLOW', unit: 't', pick: (v) => (v.glow / 1000).toFixed(1) },
  { label: '起飞推重比', unit: '', pick: (v) => v.liftoffTWR.toFixed(2) },
  { label: '全箭长度', unit: 'm', pick: (v) => v.totalHeight.toFixed(1) },
  { label: '一级长度', unit: 'm', pick: (v) => v.stage1.height.toFixed(1) },
  { label: '二级长度', unit: 'm', pick: (v) => v.stage2.height.toFixed(1) },
  { label: '上升段推进剂', unit: 't', pick: (v) => (v.stage1.propellantAscent / 1000).toFixed(0) },
  { label: '回收锁定推进剂', unit: 't', pick: (v) => (v.stage1.propellantRecovery / 1000).toFixed(1) },
  {
    label: '目标环绕速度', unit: 'km/s',
    pick: (v) => (circularVelocity(v.guidance.targetOrbitAlt) / 1000).toFixed(2),
  },
  { label: '总 Δv 能力', unit: 'km/s', pick: (_v, b) => (b.available / 1000).toFixed(2) },
  { label: '起飞推力', unit: 'MN', pick: (v) => (thrustAt(v.stage1, 0) / 1e6).toFixed(2) },
];

export function createPrepView(host: ControlHost): PrepView {
  // ── 主要参数 ────────────────────────────────────────────────────────
  const grid = byId('primary-params');
  const fields: Control[] = PRIMARY_PARAMS.map((spec) => {
    const control = primaryField(spec.key, host);
    grid.appendChild(control.node);
    return control;
  });

  // ── 预检结论 ────────────────────────────────────────────────────────
  const verdictBox = byId('verdict');
  verdictBox.replaceChildren(el('span', 'verdict-dot'), el('span', 'verdict-text'));
  const verdictText = verdictBox.lastElementChild as HTMLElement;

  // 检查项的数量会随「是否回收二级」变化，预留一个池子，多余的隐藏
  const checkGrid = byId('checks');
  const checkPool = Array.from({ length: 6 }, () => {
    const box = el('div', 'check');
    const top = el('div', 'check-top');
    top.append(el('span', 'check-label'), el('span', 'check-value'));
    const msg = el('p', 'check-msg');
    box.append(top, msg);
    checkGrid.appendChild(box);
    return {
      box,
      label: top.firstElementChild as HTMLElement,
      value: top.lastElementChild as HTMLElement,
      msg,
    };
  });

  // ── Δv 瀑布 ─────────────────────────────────────────────────────────
  const waterfall = byId('waterfall');
  const bars = new Map<string, BarRow>();
  const addBar = (key: string, label: string, withHint: boolean, total = false): BarRow => {
    const root = el('div', `wf-row${total ? ' is-total' : ''}`);
    root.append(el('span', 'wf-label', label));
    const track = el('div', 'wf-bar');
    const fill = el('div', 'wf-fill');
    track.appendChild(fill);
    const num = el('span', 'wf-num');
    root.append(track, num);
    waterfall.appendChild(root);
    const hint = withHint ? el('p', 'wf-hint') : null;
    if (hint) waterfall.appendChild(hint);
    const row: BarRow = { root, fill, num, hint };
    bars.set(key, row);
    return row;
  };

  for (const key of BUDGET_ITEM_KEYS) addBar(key, '', true);
  addBar('required', '入轨总需求', false, true);
  addBar('stage1', '一级提供', false);
  addBar('stage2', '二级提供', false);
  addBar('margin', '', true, true);

  // ── 派生指标 ────────────────────────────────────────────────────────
  const derivedBox = byId('derived');
  const derivedRows = DERIVED.map((d) => {
    const box = el('div', 'stat');
    box.appendChild(el('div', 'stat-k', d.label));
    const line = el('div', 'stat-v');
    const value = el('span');
    line.appendChild(value);
    if (d.unit) line.appendChild(el('span', 'stat-u', d.unit));
    box.appendChild(line);
    derivedBox.appendChild(box);
    return { def: d, value };
  });

  // ── 只读摘要 ────────────────────────────────────────────────────────
  const readout = byId('readout');
  const readoutRows = new Map<ParamKey, ValueRow>();
  for (const group of Object.keys(GROUP_LABELS) as ParamGroup[]) {
    const box = el('div', 'readout-group');
    box.appendChild(el('h3', undefined, GROUP_LABELS[group]));
    for (const spec of PARAM_SPECS.filter((s) => s.group === group)) {
      const root = el('div', 'readout-row');
      const value = el('span');
      root.append(el('span', undefined, spec.label), value);
      root.title = spec.hint;
      box.appendChild(root);
      readoutRows.set(spec.key, { root, value });
    }
    readout.appendChild(box);
  }

  const ctaNote = byId('cta-note');

  // ── 每次刷新只写值 ──────────────────────────────────────────────────

  function renderVerdict(b: Budget) {
    verdictBox.className = `verdict lv-${b.level}`;
    verdictText.textContent = b.headline;

    checkPool.forEach((slot, i) => {
      const c: Check | undefined = b.checks[i];
      slot.box.hidden = !c;
      if (!c) return;
      slot.box.className = `check lv-${c.level}`;
      slot.label.textContent = c.label;
      slot.value.textContent = c.value;
      slot.msg.textContent = c.message;
    });
  }

  function renderWaterfall(b: Budget) {
    // 所有条形共用同一个刻度，读者才能一眼比出相对大小
    const scale = Math.max(b.required, b.available, 1);
    const setBar = (
      key: string, label: string | null, value: number, cls: string, hint?: string,
    ) => {
      const row = bars.get(key);
      if (!row) return;
      if (label !== null) row.root.firstElementChild!.textContent = label;
      row.fill.className = `wf-fill ${cls}`;
      row.fill.style.width = `${Math.min(100, (value / scale) * 100)}%`;
      row.num.textContent = `${(value / 1000).toFixed(2)} km/s`;
      if (row.hint && hint !== undefined) row.hint.textContent = hint;
    };

    for (const item of b.items) {
      setBar(item.key, item.label, item.value, item.kind === 'gain' ? 'gain' : 'need', item.hint);
    }
    setBar('required', null, b.required, 'need');
    setBar('stage1', null, b.stage1DeltaV, 'have');
    setBar('stage2', null, b.stage2DeltaV, 'have');
    setBar(
      'margin',
      b.margin >= 0 ? '余量' : '缺口',
      Math.abs(b.margin),
      b.margin >= 0 ? 'gain' : 'need',
      b.margin >= 0
        ? '入轨之后还剩下的速度能力。它就是这枚火箭还能多带多少荷载的空间。'
        : '差这么多才能入轨。减荷载、降轨道高度，或者给二级加推进剂。',
    );
  }

  function renderDerived(v: Vehicle, b: Budget) {
    for (const row of derivedRows) row.value.textContent = row.def.pick(v, b);
  }

  function renderReadout(p: Params) {
    for (const spec of PARAM_SPECS) {
      const row = readoutRows.get(spec.key);
      if (!row) continue;
      row.value.textContent = formatParam(spec.key, p[spec.key]);
      row.root.classList.toggle('is-changed', p[spec.key] !== spec.def);
    }
  }

  function renderCta(p: Params, v: Vehicle, b: Budget) {
    ctaNote.textContent = b.level === 'fail'
      ? '预检没通过 —— 你仍然可以发射，亲眼看看它是怎么失败的。'
      : `把 ${mass(p.payloadMass)} 荷载送上 ${formatParam('targetOrbitAlt', p.targetOrbitAlt)} 圆轨道，`
        + `一级${formatParam('recoveryMode', p.recoveryMode)}；`
        + `全箭 ${v.totalHeight.toFixed(0)} m、起飞 ${(v.glow / 1000).toFixed(0)} t，`
        + `需要 ${speed(b.required)} 的速度增量。`;
  }

  return {
    refresh(params: Params) {
      // 一次派生，四处复用 —— 之前每次刷新都要 buildVehicle 三遍
      const vehicle = buildVehicle(params);
      const budget = computeBudget(vehicle);
      for (const f of fields) f.sync();
      renderVerdict(budget);
      renderWaterfall(budget);
      renderDerived(vehicle, budget);
      renderReadout(params);
      renderCta(params, vehicle, budget);
    },
  };
}
