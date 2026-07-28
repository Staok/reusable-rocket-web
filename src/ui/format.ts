/** 面向读者的数值格式化：单位随量级自动切换，小数位随精度需要收敛。 */

export const km = (m: number, digits = 1): string => `${(m / 1000).toFixed(digits)} km`;

/** 距离：一公里以下用米，以上用公里。 */
export const distance = (m: number): string =>
  Math.abs(m) < 1000 ? `${m.toFixed(m < 10 ? 1 : 0)} m` : km(m, Math.abs(m) < 100_000 ? 2 : 1);

/** 速度：一公里每秒以下用 m/s。 */
export const speed = (v: number): string =>
  Math.abs(v) < 1000 ? `${v.toFixed(v < 10 ? 1 : 0)} m/s` : `${(v / 1000).toFixed(2)} km/s`;

/** 质量：一吨以下用千克。 */
export const mass = (kg: number): string =>
  Math.abs(kg) < 1000 ? `${kg.toFixed(0)} kg` : `${(kg / 1000).toFixed(1)} t`;

export const pressure = (pa: number): string => `${(pa / 1000).toFixed(1)} kPa`;

/** 任务时间 T+MM:SS，超过一小时用 H:MM:SS。 */
export function missionTime(s: number): string {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `T+${h}:${mm}:${ss}` : `T+${mm}:${ss}`;
}

/** 时长（不带 T+ 前缀）。 */
export function duration(s: number): string {
  const t = Math.max(0, Math.round(s));
  if (t < 60) return `${t} 秒`;
  const m = Math.floor(t / 60);
  return t % 60 === 0 ? `${m} 分` : `${m} 分 ${t % 60} 秒`;
}

export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K, cls?: string, text?: string,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

export const byId = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少 DOM 节点 #${id}`);
  return node as T;
};

/**
 * "可聚焦控件"的选择器 —— 弹窗的焦点循环与时间轴的键盘让位共用一份。
 * 各写一份的话两处会慢慢分叉：漏掉 <select> 会让 Tab 从对话框里逃出去，
 * 漏掉 <a> 会让空格键在链接上被时间轴抢走。
 */
export const FOCUSABLE = 'button, input, textarea, select, a[href], [tabindex]:not([tabindex="-1"])';
