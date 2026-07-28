/**
 * 参数 ⇄ URL hash 编解码。
 *
 * 静态站点没有后端，URL 本身就是唯一的持久化载体 ——
 * 把整套构型编进 hash，任何人打开链接都会看到完全相同的那次飞行。
 * 只写入与默认值不同的项，链接因此保持简短，也让"改了什么"一目了然。
 */

import {
  PARAM_SPECS, clampParam, defaultParams, sanitizeParams,
  type ParamKey, type Params,
} from '../sim/params';

const KEYS = new Set<string>(PARAM_SPECS.map((s) => s.key));

export function encodeParams(p: Params): string {
  const base = defaultParams();
  const parts: string[] = [];
  for (const spec of PARAM_SPECS) {
    if (p[spec.key] !== base[spec.key]) {
      parts.push(`${spec.key}=${Number(p[spec.key].toFixed(4))}`);
    }
  }
  return parts.join('&');
}

export function decodeParams(hash: string): Params | null {
  const raw = hash.replace(/^#/, '');
  if (!raw) return null;
  const out: Record<string, number> = {};
  let matched = 0;
  for (const pair of raw.split('&')) {
    const [k, v] = pair.split('=');
    if (!KEYS.has(k)) continue;
    const num = Number(v);
    if (!Number.isFinite(num)) continue;
    out[k] = clampParam(k as ParamKey, num);
    matched++;
  }
  return matched > 0 ? sanitizeParams(out) : null;
}

/** 把当前参数写进地址栏（不产生历史记录）。 */
export function syncHash(p: Params): void {
  const encoded = encodeParams(p);
  const url = `${location.pathname}${location.search}${encoded ? `#${encoded}` : ''}`;
  history.replaceState(null, '', url);
}

export function shareUrl(p: Params): string {
  const encoded = encodeParams(p);
  return `${location.origin}${location.pathname}${location.search}${encoded ? `#${encoded}` : ''}`;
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
