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

  const close = () => { backdrop.hidden = true; };

  byId('modal-confirm').addEventListener('click', close);
  byId('reset-all').addEventListener('click', () => onApplyAll(defaultParams()));
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !backdrop.hidden) close();
  });

  const refresh = () => {
    if (backdrop.hidden) return;
    for (const row of rows) row.sync();
    const changed = PARAM_SPECS.filter((s) => host.get(s.key) !== s.def).length;
    status.textContent = changed === 0 ? '当前全部为默认值' : `已修改 ${changed} 项参数`;
  };

  return {
    open() {
      backdrop.hidden = false;
      body.scrollTop = 0;
      refresh();
    },
    refresh,
  };
}
