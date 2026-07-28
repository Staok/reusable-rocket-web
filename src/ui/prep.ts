/**
 * 准备页：主要参数、发射前预检、Δv 瀑布、全参数只读摘要。
 * 任何一个参数变化都会让这一整页重算 —— 解析式预算是微秒级的，可以随手拖。
 */

import {
  GROUP_LABELS, PARAM_BY_KEY, PARAM_SPECS, PRIMARY_PARAMS, formatParam,
  type ParamGroup, type Params,
} from '../sim/params';
import { buildVehicle } from '../sim/vehicle';
import { computeBudget, type Budget } from '../sim/budget';
import { circularVelocity } from '../sim/geo';
import { primaryField, type Control, type ControlHost } from './controls';
import { byId, el, mass, speed } from './format';

export interface PrepView {
  refresh(params: Params): void;
}

export function createPrepView(host: ControlHost): PrepView {
  // ── 主要参数 ────────────────────────────────────────────────────────
  const grid = byId('primary-params');
  const fields: Control[] = PRIMARY_PARAMS.map((spec) => {
    const control = primaryField(spec.key, host);
    grid.appendChild(control.node);
    return control;
  });

  const verdictBox = byId('verdict');
  const checkGrid = byId('checks');
  const waterfall = byId('waterfall');
  const derived = byId('derived');
  const readout = byId('readout');
  const ctaNote = byId('cta-note');

  // 只读摘要的行是固定的，建一次、之后只改值
  const readoutRows = new Map<string, HTMLElement>();
  for (const group of Object.keys(GROUP_LABELS) as ParamGroup[]) {
    const box = el('div', 'readout-group');
    box.appendChild(el('h3', undefined, GROUP_LABELS[group]));
    for (const spec of PARAM_SPECS.filter((s) => s.group === group)) {
      const row = el('div', 'readout-row');
      row.append(el('span', undefined, spec.label), el('span'));
      row.title = spec.hint;
      box.appendChild(row);
      readoutRows.set(spec.key, row);
    }
    readout.appendChild(box);
  }

  function renderVerdict(b: Budget) {
    verdictBox.className = `verdict lv-${b.level}`;
    verdictBox.replaceChildren(
      el('span', 'verdict-dot'),
      el('span', 'verdict-text', b.headline),
    );

    checkGrid.replaceChildren(...b.checks.map((c) => {
      const box = el('div', `check lv-${c.level}`);
      const top = el('div', 'check-top');
      top.append(el('span', 'check-label', c.label), el('span', 'check-value', c.value));
      box.append(top, el('p', 'check-msg', c.message));
      return box;
    }));
  }

  function renderWaterfall(b: Budget) {
    // 所有条形共用同一个刻度，读者才能一眼比出相对大小
    const scale = Math.max(b.required, b.available, 1);
    const rows: HTMLElement[] = [];

    const bar = (label: string, value: number, cls: string, hint?: string, total = false) => {
      const row = el('div', `wf-row${total ? ' is-total' : ''}`);
      row.append(el('span', 'wf-label', label));
      const track = el('div', 'wf-bar');
      const fill = el('div', `wf-fill ${cls}`);
      fill.style.width = `${Math.min(100, (value / scale) * 100)}%`;
      track.appendChild(fill);
      row.append(track, el('span', 'wf-num', `${(value / 1000).toFixed(2)} km/s`));
      rows.push(row);
      if (hint) rows.push(el('p', 'wf-hint', hint));
    };

    for (const item of b.items) {
      bar(item.label, item.value, item.kind === 'gain' ? 'gain' : 'need', item.hint);
    }
    bar('入轨总需求', b.required, 'need', undefined, true);
    bar('一级提供', b.stage1DeltaV, 'have');
    bar('二级提供', b.stage2DeltaV, 'have');
    bar(
      b.margin >= 0 ? '余量' : '缺口',
      Math.abs(b.margin),
      b.margin >= 0 ? 'gain' : 'need',
      b.margin >= 0
        ? '入轨之后还剩下的速度能力。它就是这枚火箭还能多带多少荷载的空间。'
        : '差这么多才能入轨。减荷载、降轨道高度，或者给二级加推进剂。',
      true,
    );
    waterfall.replaceChildren(...rows);
  }

  function renderDerived(p: Params, b: Budget) {
    const v = buildVehicle(p);
    const stats: Array<[string, string, string]> = [
      ['起飞总重 GLOW', (v.glow / 1000).toFixed(1), 't'],
      ['起飞推重比', v.liftoffTWR.toFixed(2), ''],
      ['全箭长度', v.totalHeight.toFixed(1), 'm'],
      ['一级长度', v.stage1.height.toFixed(1), 'm'],
      ['二级长度', v.stage2.height.toFixed(1), 'm'],
      ['上升段推进剂', (v.stage1.propellantAscent / 1000).toFixed(0), 't'],
      ['回收锁定推进剂', (v.stage1.propellantRecovery / 1000).toFixed(1), 't'],
      ['目标环绕速度', (circularVelocity(v.guidance.targetOrbitAlt) / 1000).toFixed(2), 'km/s'],
      ['总 Δv 能力', (b.available / 1000).toFixed(2), 'km/s'],
      ['起飞推力', (v.stage1.thrustSL / 1e6).toFixed(2), 'MN'],
    ];
    derived.replaceChildren(...stats.map(([k, val, unit]) => {
      const box = el('div', 'stat');
      box.appendChild(el('div', 'stat-k', k));
      const line = el('div', 'stat-v', val);
      if (unit) line.appendChild(el('span', 'stat-u', unit));
      box.appendChild(line);
      return box;
    }));
  }

  function renderReadout(p: Params) {
    for (const spec of PARAM_SPECS) {
      const row = readoutRows.get(spec.key);
      if (!row) continue;
      row.lastElementChild!.textContent = formatParam(spec.key, p[spec.key]);
      row.classList.toggle('is-changed', p[spec.key] !== spec.def);
    }
  }

  function renderCta(p: Params, b: Budget) {
    const v = buildVehicle(p);
    const orbit = `${p.targetOrbitAlt.toFixed(0)} km 圆轨道`;
    const recovery = PARAM_BY_KEY.recoveryMode.options
      ?.find((o) => o.value === p.recoveryMode)?.label ?? '';
    ctaNote.textContent = b.level === 'fail'
      ? '预检没通过 —— 你仍然可以发射，亲眼看看它是怎么失败的。'
      : `把 ${mass(p.payloadMass)} 荷载送上 ${orbit}，一级${recovery}；`
        + `全箭 ${v.totalHeight.toFixed(0)} m、起飞 ${(v.glow / 1000).toFixed(0)} t，`
        + `需要 ${speed(b.required)} 的速度增量。`;
  }

  return {
    refresh(params: Params) {
      const budget = computeBudget(buildVehicle(params));
      for (const f of fields) f.sync();
      renderVerdict(budget);
      renderWaterfall(budget);
      renderDerived(params, budget);
      renderReadout(params);
      renderCta(params, budget);
    },
  };
}
