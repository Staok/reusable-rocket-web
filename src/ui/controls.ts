/**
 * 参数控件工厂。
 *
 * 所有控件都由 ParamSpec 直接生成 —— 加一个参数只需要在注册表里加一行，
 * 首页滑块、弹窗、只读摘要、分享链接会同时长出来。
 */

import { PARAM_BY_KEY, formatParam, clampParam, type ParamKey, type ParamSpec } from '../sim/params';
import { el } from './format';

export interface ControlHost {
  get(key: ParamKey): number;
  set(key: ParamKey, value: number): void;
}

/** 把滑块的已填充比例写进 CSS 变量，让轨道左半段染色。 */
function paintRange(input: HTMLInputElement): void {
  const min = Number(input.min);
  const max = Number(input.max);
  const pct = max > min ? ((Number(input.value) - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--fill', `${pct}%`);
}

function makeRange(spec: ParamSpec, value: number): HTMLInputElement {
  const input = el('input');
  input.type = 'range';
  input.min = String(spec.min);
  input.max = String(spec.max);
  input.step = String(spec.step);
  input.value = String(value);
  input.setAttribute('aria-label', spec.label);
  paintRange(input);
  return input;
}

function makeSwitch(spec: ParamSpec, value: number, onChange: (v: number) => void) {
  const wrap = el('label', `switch${value >= 0.5 ? ' is-on' : ''}`);
  wrap.append(el('span', 'switch-track'), el('span', 'switch-text', formatParam(spec.key, value)));
  wrap.addEventListener('click', (e) => {
    e.preventDefault();
    onChange(wrap.classList.contains('is-on') ? 0 : 1);
  });
  return {
    node: wrap,
    sync(v: number) {
      wrap.classList.toggle('is-on', v >= 0.5);
      wrap.lastElementChild!.textContent = formatParam(spec.key, v);
    },
  };
}

function makeSegment(spec: ParamSpec, value: number, onChange: (v: number) => void) {
  const wrap = el('div', 'segment');
  const buttons = (spec.options ?? []).map((opt) => {
    const b = el('button', opt.value === value ? 'is-on' : '', opt.label);
    b.type = 'button';
    b.title = opt.hint;
    b.addEventListener('click', () => onChange(opt.value));
    wrap.appendChild(b);
    return { b, value: opt.value };
  });
  return {
    node: wrap,
    sync(v: number) {
      for (const { b, value: bv } of buttons) b.classList.toggle('is-on', bv === v);
    },
  };
}

export interface Control {
  node: HTMLElement;
  sync(): void;
}

/**
 * 首页「主要参数」卡片：标题 + 当前值 + 控件 + 说明。
 */
export function primaryField(key: ParamKey, host: ControlHost): Control {
  const spec = PARAM_BY_KEY[key];
  const card = el('div', 'field');
  const head = el('div', 'field-head');
  head.append(el('span', 'field-label', spec.label));
  const valueNode = el('span', 'field-value', formatParam(key, host.get(key)));
  head.appendChild(valueNode);
  card.appendChild(head);

  let sync: () => void;

  if (spec.kind === 'toggle') {
    const sw = makeSwitch(spec, host.get(key), (v) => host.set(key, v));
    card.appendChild(sw.node);
    valueNode.remove();
    sync = () => sw.sync(host.get(key));
  } else if (spec.kind === 'choice') {
    const seg = makeSegment(spec, host.get(key), (v) => host.set(key, v));
    card.appendChild(seg.node);
    valueNode.remove();
    sync = () => seg.sync(host.get(key));
  } else {
    const range = makeRange(spec, host.get(key));
    range.addEventListener('input', () => host.set(key, clampParam(key, Number(range.value))));
    card.appendChild(range);
    sync = () => {
      const v = host.get(key);
      range.value = String(v);
      paintRange(range);
      valueNode.textContent = formatParam(key, v);
    };
  }

  card.appendChild(el('p', 'field-hint', spec.hint));
  return { node: card, sync };
}

/**
 * 弹窗行：标签 + 滑块 + 数字输入 + 单项恢复默认。
 * 开关与单选类参数用对应控件替代滑块，但同样带恢复默认按钮。
 */
export function modalRow(key: ParamKey, host: ControlHost): Control {
  const spec = PARAM_BY_KEY[key];
  const row = el('div', 'mrow');
  const head = el('div', 'mrow-head');
  head.appendChild(el('span', 'mrow-label', spec.label + (spec.unit ? `（${spec.unit}）` : '')));

  const reset = el('button', 'reset-btn', '↺');
  reset.type = 'button';
  reset.title = `恢复默认值 ${formatParam(key, spec.def)}`;
  reset.addEventListener('click', () => host.set(key, spec.def));
  head.appendChild(reset);
  row.appendChild(head);

  const ctl = el('div', 'mrow-ctl');
  let sync: () => void;

  if (spec.kind === 'toggle') {
    const sw = makeSwitch(spec, host.get(key), (v) => host.set(key, v));
    ctl.appendChild(sw.node);
    sync = () => sw.sync(host.get(key));
  } else if (spec.kind === 'choice') {
    const seg = makeSegment(spec, host.get(key), (v) => host.set(key, v));
    ctl.appendChild(seg.node);
    sync = () => seg.sync(host.get(key));
  } else {
    const range = makeRange(spec, host.get(key));
    const num = el('input');
    num.type = 'number';
    num.min = String(spec.min);
    num.max = String(spec.max);
    num.step = String(spec.step);
    num.value = host.get(key).toFixed(spec.digits);
    num.setAttribute('aria-label', `${spec.label} 数值输入`);

    range.addEventListener('input', () => host.set(key, clampParam(key, Number(range.value))));
    // 输入过程中不打断用户，只在提交或失焦时校正到合法值
    const commit = () => host.set(key, clampParam(key, Number(num.value)));
    num.addEventListener('change', commit);
    num.addEventListener('blur', commit);
    num.addEventListener('keydown', (e) => { if (e.key === 'Enter') commit(); });

    ctl.append(range, num);
    sync = () => {
      const v = host.get(key);
      range.value = String(v);
      paintRange(range);
      if (document.activeElement !== num) num.value = v.toFixed(spec.digits);
    };
  }

  row.appendChild(ctl);
  row.appendChild(el('p', 'mrow-hint', spec.hint));

  const syncAll = () => {
    sync();
    reset.hidden = host.get(key) === spec.def;
  };
  return { node: row, sync: syncAll };
}
