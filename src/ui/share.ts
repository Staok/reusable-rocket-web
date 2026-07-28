/**
 * 参数 ⇄ URL hash 编解码。
 *
 * 静态站点没有后端，URL 本身就是唯一的持久化载体 ——
 * 把整套构型编进 hash，任何人打开链接都会看到完全相同的那次飞行。
 * 只写入与默认值不同的项，链接因此保持简短，也让"改了什么"一目了然。
 */

import {
  PARAM_SPECS, clampParam, sanitizeParams, type ParamKey, type Params,
} from '../sim/params';

const KEYS = new Set<string>(PARAM_SPECS.map((s) => s.key));

export function encodeParams(p: Params): string {
  return PARAM_SPECS
    .filter((spec) => p[spec.key] !== spec.def)
    .map((spec) => `${spec.key}=${Number(p[spec.key].toFixed(4))}`)
    .join('&');
}

export function decodeParams(hash: string): Params | null {
  const raw = hash.replace(/^#/, '');
  if (!raw) return null;
  const out: Record<string, number> = {};
  let matched = 0;
  for (const pair of raw.split('&')) {
    const [k, v] = pair.split('=');
    if (!KEYS.has(k)) continue;
    // 空值要当作"没给"，不能落到 Number('') === 0 上 ——
    // 那会让 `#payloadMass=` 悄悄把荷载钉死在最小值
    if (v === undefined || v.trim() === '') continue;
    const num = Number(v);
    if (!Number.isFinite(num)) continue;
    out[k] = clampParam(k as ParamKey, num);
    matched++;
  }
  return matched > 0 ? sanitizeParams(out) : null;
}

const urlFor = (p: Params, origin: string): string => {
  const encoded = encodeParams(p);
  return `${origin}${location.pathname}${location.search}${encoded ? `#${encoded}` : ''}`;
};

export const shareUrl = (p: Params): string => urlFor(p, location.origin);

/**
 * 把当前参数写进地址栏（不产生历史记录）。
 *
 * 用 rAF 合并：滑块拖动时 input 事件按指针移动频率触发，
 * 每次都调 replaceState 既浪费（实测每次约 0.18 ms），也会撞上 Safari
 * 对 replaceState 的频率限制（30 秒内约百次）。一帧一次足够。
 */
let pendingHash: Params | null = null;
export function syncHash(p: Params): void {
  const first = pendingHash === null;
  pendingHash = p;
  if (!first) return;
  requestAnimationFrame(() => {
    if (pendingHash) history.replaceState(null, '', urlFor(pendingHash, ''));
    pendingHash = null;
  });
}

/** 复制到剪贴板；在不支持 Clipboard API 的环境下回退到临时输入框。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const input = document.createElement('input');
    input.value = text;
    input.style.position = 'fixed';
    input.style.opacity = '0';
    document.body.appendChild(input);
    input.select();
    const ok = document.execCommand('copy');
    input.remove();
    return ok;
  }
}
