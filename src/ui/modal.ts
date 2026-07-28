/** 全参数弹窗：分组列出每一个可调参数，滑块与数字输入并存，逐项可恢复默认。 */

import {
  GROUP_LABELS, PARAM_SPECS, defaultParams, type ParamGroup, type Params,
} from '../sim/params';
import { modalRow, type Control, type ControlHost } from './controls';
import { byId, el } from './format';

export interface ParamModal {
  open(): void;
  /** 参数变化后调用；弹窗关闭时是空操作 —— 没人看得见那三十多行 */
  refresh(): void;
}

export function createModal(host: ControlHost, onApplyAll: (p: Params) => void): ParamModal {
  const backdrop = byId('modal');
  const body = byId('modal-body');
  const status = byId('modal-status');
  const rows: Control[] = [];

  for (const group of Object.keys(GROUP_LABELS) as ParamGroup[]) {
    const section = el('section', 'mgroup');
    section.appendChild(el('h3', undefined, GROUP_LABELS[group]));
    for (const spec of PARAM_SPECS.filter((s) => s.group === group)) {
      const row = modalRow(spec.key, host);
      section.appendChild(row.node);
      rows.push(row);
    }
    body.appendChild(section);
  }

  /** 打开弹窗前的焦点，关闭后要还回去。 */
  let restoreFocus: HTMLElement | null = null;
  const close = () => {
    backdrop.hidden = true;
    restoreFocus?.focus();
    restoreFocus = null;
  };

  const confirmBtn = byId('modal-confirm');
  confirmBtn.addEventListener('click', close);
  byId('reset-all').addEventListener('click', () => onApplyAll(defaultParams()));
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });

  document.addEventListener('keydown', (e) => {
    if (backdrop.hidden) return;
    if (e.key === 'Escape') { close(); return; }
    // 焦点圈在对话框内。弹窗的标记写在 </main> 之后，不拦的话 Tab 会先走到
    // 「复制分享链接」和「发射！」上 —— 用户在对话框里连按两下 Tab 再回车，
    // 就会在旧解算结果上启动回放，而弹窗还盖在上面。
    if (e.key !== 'Tab') return;
    const focusable = Array.from(backdrop.querySelectorAll<HTMLElement>(
      'button, input, [tabindex]:not([tabindex="-1"])',
    )).filter((n) => n.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (!e.shiftKey && (active === last || !backdrop.contains(active))) {
      e.preventDefault();
      first.focus();
    } else if (e.shiftKey && (active === first || !backdrop.contains(active))) {
      e.preventDefault();
      last.focus();
    }
  });

  const refresh = () => {
    if (backdrop.hidden) return;
    for (const row of rows) row.sync();
    const changed = PARAM_SPECS.filter((s) => host.get(s.key) !== s.def).length;
    status.textContent = changed === 0 ? '当前全部为默认值' : `已修改 ${changed} 项参数`;
  };

  return {
    open() {
      restoreFocus = document.activeElement as HTMLElement | null;
      backdrop.hidden = false;
      body.scrollTop = 0;
      refresh();
      confirmBtn.focus();
    },
    refresh,
  };
}
