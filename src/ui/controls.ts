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
  // 用带 role="switch" 的按钮而不是纯 <label>：后者不可聚焦、不响应键盘，
  // 「回收二级」「地球自转」这两个参数会对只用键盘的人完全不可达。
  const wrap = el('button', 'switch');
  wrap.type = 'button';
  wrap.setAttribute('role', 'switch');
  wrap.setAttribute('aria-label', spec.label);
  wrap.append(el('span', 'switch-track'), el('span', 'switch-text'));
  wrap.addEventListener('click', () => {
    onChange(wrap.classList.contains('is-on') ? 0 : 1);
  });
  // 初始状态也走 sync：样式类、aria-checked、文字三者只有一个写入点，永远不会互相矛盾
  const sync = (v: number) => {
    const on = v >= 0.5;
    wrap.classList.toggle('is-on', on);
    wrap.setAttribute('aria-checked', String(on));
    wrap.lastElementChild!.textContent = formatParam(spec.key, v);
  };
  sync(value);
  return { node: wrap, sync };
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

/** 与数字输入框配套的滑块 —— 只有 number 类参数才需要 */
interface NumberInputs {
  numberBox?: HTMLElement;
}

/**
 * 按参数种类生成输入控件。三种形态（滑块 / 开关 / 单选）的分派只写在这里，
 * 首页卡片与弹窗行都复用它，各自只负责外层容器与标签排布。
 */
function makeInput(
  spec: ParamSpec, host: ControlHost, opts: { withNumberBox: boolean },
): { nodes: HTMLElement[]; sync: () => void } & NumberInputs {
  const key = spec.key;

  // 锁定的参数只展示不可改。clampParam 已把写入路径全拦下，
  // 这里再把控件本身禁掉，鼠标悬停能看到锁定原因。
  const lock = (nodes: HTMLElement[]) => {
    if (!spec.locked) return;
    for (const node of nodes) {
      if (node instanceof HTMLInputElement || node instanceof HTMLButtonElement) {
        node.disabled = true;
      }
      node.classList.add('is-locked');
      node.title = spec.locked;
      for (const b of Array.from(node.querySelectorAll('button, input'))) {
        (b as HTMLButtonElement).disabled = true;
      }
    }
  };

  if (spec.kind === 'toggle') {
    const sw = makeSwitch(spec, host.get(key), (v) => host.set(key, v));
    lock([sw.node]);
    return { nodes: [sw.node], sync: () => sw.sync(host.get(key)) };
  }
  if (spec.kind === 'choice') {
    const seg = makeSegment(spec, host.get(key), (v) => host.set(key, v));
    lock([seg.node]);
    return { nodes: [seg.node], sync: () => seg.sync(host.get(key)) };
  }

  const range = makeRange(spec, host.get(key));
  range.addEventListener('input', () => host.set(key, clampParam(key, Number(range.value))));
  if (!opts.withNumberBox) {
    lock([range]);
    return {
      nodes: [range],
      sync: () => {
        range.value = String(host.get(key));
        paintRange(range);
      },
    };
  }

  const num = el('input');
  num.type = 'number';
  num.min = String(spec.min);
  num.max = String(spec.max);
  num.step = String(spec.step);
  num.value = host.get(key).toFixed(spec.digits);
  num.setAttribute('aria-label', `${spec.label} 数值输入`);
  // 输入过程中不打断用户，只在提交或失焦时校正到合法值。
  // 校正后必须**主动写回输入框**：host.set 在值没变时会提前返回（例如输入 10049
  // 被步长对齐回 10000），刷新链条整条不跑，输入框就会一直显示一个不存在的参数值。
  const commit = () => {
    const v = clampParam(key, Number(num.value));
    host.set(key, v);
    num.value = v.toFixed(spec.digits);
  };
  num.addEventListener('change', commit);
  num.addEventListener('blur', commit);
  num.addEventListener('keydown', (e) => { if (e.key === 'Enter') commit(); });

  lock([range, num]);
  return {
    nodes: [range, num],
    numberBox: num,
    sync: () => {
      const v = host.get(key);
      range.value = String(v);
      paintRange(range);
      // 正在输入时不要把用户敲的字改掉
      if (document.activeElement !== num) num.value = v.toFixed(spec.digits);
    },
  };
}

/** 首页「主要参数」卡片：标题 + 当前值 + 控件 + 说明。 */
export function primaryField(key: ParamKey, host: ControlHost): Control {
  const spec = PARAM_BY_KEY[key];
  const card = el('div', 'field');
  const head = el('div', 'field-head');
  head.append(el('span', 'field-label', spec.label));
  // 开关与单选自身就显示当前值，不需要右上角的数值
  const valueNode = spec.kind === 'toggle' || spec.kind === 'choice'
    ? null
    : head.appendChild(el('span', 'field-value'));
  card.appendChild(head);

  const input = makeInput(spec, host, { withNumberBox: false });
  card.append(...input.nodes, el('p', 'field-hint', spec.hint));

  return {
    node: card,
    sync() {
      input.sync();
      if (valueNode) valueNode.textContent = formatParam(key, host.get(key));
    },
  };
}

/** 弹窗行：标签 + 滑块 + 数字输入 + 单项恢复默认。 */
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

  const input = makeInput(spec, host, { withNumberBox: true });
  const ctl = el('div', 'mrow-ctl');
  ctl.append(...input.nodes);
  // 默认值从哪来 —— 直接摆在参数旁边，而不是藏在文档里
  row.append(
    head, ctl,
    el('p', 'mrow-hint', spec.hint),
    el('p', 'mrow-source', spec.source),
  );

  return {
    node: row,
    sync() {
      input.sync();
      reset.hidden = host.get(key) === spec.def;
    },
  };
}
