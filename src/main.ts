/**
 * 应用装配：参数状态 → 准备页 → 解算 → 回放。
 *
 * 状态只有一份（params），所有视图都是它的投影；改参数一律走 setParam，
 * 于是首页滑块、弹窗、只读摘要、地址栏永远一致。
 */

import './styles.css';

import { PARAM_SPECS, defaultParams, type ParamKey, type Params } from './sim/params';
import { buildVehicle } from './sim/vehicle';
import { solveMission, type MissionSolution } from './sim/mission';
import { createPrepView } from './ui/prep';
import { createModal } from './ui/modal';
import { createCharts } from './ui/charts';
import { createTimeline } from './ui/timeline';
import { createHud, report } from './ui/hud';
import type { CameraTarget, SceneView } from './render/scene';
import { copyText, decodeParams, shareUrl, syncHash } from './ui/share';
import { byId, el } from './ui/format';

// ── 状态 ────────────────────────────────────────────────────────────────

let params: Params = decodeParams(location.hash) ?? defaultParams();
let solution: MissionSolution | null = null;
let scene: SceneView | null = null;
let dirty = true;   // 参数已改，需要重新解算

const host = {
  get: (key: ParamKey) => params[key],
  set(key: ParamKey, value: number) {
    if (params[key] === value) return;
    params = { ...params, [key]: value };
    dirty = true;
    refreshAll();
  },
};

function applyAll(next: Params) {
  params = next;
  dirty = true;
  refreshAll();
}

// ── 视图 ────────────────────────────────────────────────────────────────

const prep = createPrepView(host);
const modal = createModal(host, applyAll);
// 打开遥测面板时曲线只画进离屏缓存，贴到可见画布是 update() 干的活；
// 暂停时 update 不跑，于是四张图会一直空着，直到用户去拖一下时间轴。
const charts = createCharts(() => replayCurrentTime());
const timeline = createTimeline();
const hud = createHud();

function refreshAll() {
  prep.refresh(params);
  modal.refresh();
  syncHash(params);
}

// ── 视图切换 ────────────────────────────────────────────────────────────

function showView(name: 'prep' | 'launch') {
  for (const view of ['prep', 'launch'] as const) {
    byId(`view-${view}`).classList.toggle('is-active', view === name);
  }
  for (const tab of Array.from(document.querySelectorAll<HTMLButtonElement>('.tab'))) {
    tab.classList.toggle('is-active', tab.dataset.view === name);
  }
  if (name === 'launch') {
    scene?.resize();
    charts.resize();
    timeline.setPlaying(true);
  }
  window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
}

for (const tab of Array.from(document.querySelectorAll<HTMLButtonElement>('.tab'))) {
  tab.addEventListener('click', () => {
    if (tab.dataset.view === 'launch') void launch();
    else showView('prep');
  });
}

// ── 解算并进入回放 ──────────────────────────────────────────────────────

/** 让浏览器有机会把遮罩画出来。用定时器而非 rAF：页面不可见时 rAF 不触发。 */
const yieldToPaint = () => new Promise<void>((r) => window.setTimeout(r, 30));

/** 正在解算中。三处入口都能触发发射，必须挡住重入。 */
let solving = false;

async function launch() {
  // 没有这道闸的话，在 three.js 下载完成之前连点两次「发射！」会走两遍
  // `if (!scene)` 分支，于是同一张 canvas 上建起两个 WebGLRenderer，
  // 先建的那个成为孤儿却仍占着同一个 GL 上下文；整条解算与加载也会跑两遍。
  if (solving) return;
  if (!dirty && solution) {
    showView('launch');
    timeline.seek(0);
    timeline.setPlaying(true);
    return;
  }

  solving = true;
  const overlay = el('div', 'solving', '正在解算整条弹道…');
  document.body.appendChild(overlay);
  try {
    // three.js 是最大的一块依赖，只在真的要看 3D 时才下载与初始化 ——
    // 只翻准备页的访客不必为它付首屏代价
    if (!scene) {
      const { createScene } = await import('./render/scene');
      scene = createScene(byId<HTMLCanvasElement>('scene'));
    }
    await yieldToPaint();

    const next = solveMission(buildVehicle(params));
    // 先把各视图装载完再认账。提前把 dirty 置 false 的话，一旦装载中途抛异常，
    // 下一次点发射会走"没脏、直接回放"的快路径，落到一个根本没加载的场景上。
    scene.load(next);
    timeline.load(next);
    hud.load(next);
    charts.load(next);
    solution = next;
    dirty = false;
    report.hide();
    lastApplied = NaN;
    showView('launch');
    toast(`解算完成，用时 ${next.report.solveMs.toFixed(0)} ms`);
  } catch (err) {
    console.error(err);
    toast('解算失败，请检查参数');
  } finally {
    solving = false;
    overlay.remove();
  }
}

byId('brand').addEventListener('click', () => showView('prep'));

byId('launch-btn').addEventListener('click', () => void launch());
byId('hero-launch').addEventListener('click', () => void launch());
byId('hero-configure').addEventListener('click', () => {
  document.querySelector('.block')?.scrollIntoView({ behavior: 'smooth' });
});
byId('open-modal').addEventListener('click', () => modal.open());

byId('share-btn').addEventListener('click', async () => {
  const ok = await copyText(shareUrl(params));
  toast(ok ? '链接已复制 —— 打开它的人会看到完全相同的这次飞行' : '复制失败，可直接复制地址栏');
});

// ── 相机 ────────────────────────────────────────────────────────────────

/** 四个视角。每个都是一条完整的故事线，不需要再多。 */
const CAMERAS: Array<[CameraTarget, string]> = [
  ['booster', '一级'],
  ['upper', '二级'],
  ['payload', '荷载'],
  ['globe', '全局'],
];

const camBar = byId('cam-bar');
const camButtons = CAMERAS.map(([key, label], i) => {
  const b = el('button', i === 0 ? 'is-on' : '', label);
  b.type = 'button';
  b.addEventListener('click', () => {
    // 再点一次就是"恢复默认构图"，转乱了随时能归位
    scene?.setTarget(key);
    camButtons.forEach((other) => other.classList.toggle('is-on', other === b));
    // 暂停时任务时刻不再变化，applyTime 会走"时间没变"的快路径而只重绘相机阻尼，
    // 新选的焦点永远得不到应用 —— 而播放结束自动暂停、战报弹出的那一刻，
    // 恰恰是用户最想换个视角看看的时候。这里强制重新投影一次。
    replayCurrentTime();
  });
  camBar.appendChild(b);
  return b;
});

// ── 缩放条 ──────────────────────────────────────────────────────────────
// 触控设备上双指缩放不总是好用，桌面端也未必人人想到滚轮，
// 所以在画面右侧另给一条竖直的缩放条；它与滚轮/双指是双向同步的。
const zoomSlider = byId<HTMLInputElement>('zoom-slider');
let zoomFromUser = false;
zoomSlider.addEventListener('input', () => {
  zoomFromUser = true;
  // 条子往上推是"拉近"，所以取反
  scene?.setZoomFraction(1 - Number(zoomSlider.value) / 100);
  replayCurrentTime();
  zoomFromUser = false;
});

// ── 播放循环 ────────────────────────────────────────────────────────────

let last = performance.now();
/** 上一次真正投影过的任务时刻；用于跳过"时间没变"的帧 */
let lastApplied = NaN;

/** 把某个任务时刻投影到所有视图；播放推进与手动拖动都走这里。 */
function applyTime(t: number) {
  if (!solution) return;
  const unchanged = t === lastApplied;
  lastApplied = t;

  // 暂停或播放结束后时间不再变化。此时相机仍需响应用户拖动，
  // 但 HUD、曲线、飞行体位姿都不必重算 —— 否则会白烧一整帧的 CPU 与一次 WebGL 绘制。
  // 唯一还必须推进的是事件提示的淡出计时：它按墙上时间而非任务时间到期，
  // 少了这一步，最后一条提示会和战报一起永远挂在屏幕上。
  if (unchanged) {
    hud.tick();
    scene?.redraw();
    return;
  }

  scene?.update(t);
  hud.update(t);
  charts.update(t);

  const atEnd = t >= solution.duration - 1e-3;
  if (atEnd && !report.visible()) {
    report.show(
      solution.report,
      () => { timeline.seek(0); timeline.setPlaying(true); },
      () => showView('prep'),
    );
  } else if (!atEnd && report.visible()) {
    report.hide();
  }
}

/** 强制把"当前时刻"重新投影一次 —— 暂停时改变了视图配置就得靠它生效。 */
function replayCurrentTime() {
  if (!Number.isFinite(lastApplied)) return;
  const t = lastApplied;
  lastApplied = NaN;
  applyTime(t);
}

function frame(now: number) {
  const delta = Math.min(0.25, (now - last) / 1000);
  last = now;
  if (byId('view-launch').classList.contains('is-active') && solution) {
    applyTime(timeline.tick(delta));
    // 滚轮或双指缩放之后，把条子拨到对应位置 —— 两个入口说的是同一件事
    if (scene && !zoomFromUser && document.activeElement !== zoomSlider) {
      zoomSlider.value = String(Math.round((1 - scene.zoomFraction()) * 100));
    }
  }
  requestAnimationFrame(frame);
}

timeline.onSeek(applyTime);
window.addEventListener('resize', () => scene?.resize());

// ── 提示条 ──────────────────────────────────────────────────────────────

let toastTimer = 0;
function toast(message: string) {
  const node = byId('toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { node.hidden = true; }, 3200);
}

// ── 启动 ────────────────────────────────────────────────────────────────

// 首屏那句"N 项可调参数"直接数注册表，加参数时不会忘记改文案
byId('param-count').textContent = String(PARAM_SPECS.length);

// ── 滚动进度 ────────────────────────────────────────────────────────────
// 写进一个 CSS 变量，由样式表决定它长什么样 —— JS 只负责"滚到哪儿了"。
// 浏览器本来就把 scroll 事件压到每帧至多一次，再套一层 rAF 只会让它在
// 标签页不合成时彻底不更新，得不偿失；写一个自定义属性本身也极廉价。
function syncScroll() {
  const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
  const p = Math.min(1, Math.max(0, window.scrollY / max));
  document.documentElement.style.setProperty('--scroll', p.toFixed(4));
}
window.addEventListener('scroll', syncScroll, { passive: true });
window.addEventListener('resize', syncScroll);
syncScroll();

// 首页各小节进场时淡入。一次性触发后就撤销观察，滚回去不再闪。
// .reveal 由 JS 添加而非写死在 HTML 里：观察器不可用时内容保持可见，
// 绝不允许"没有 JS 就没有正文"。"减少动态"偏好由样式表统一把关。
if ('IntersectionObserver' in window) {
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) {
        e.target.classList.add('is-seen');
        io.unobserve(e.target);
      }
    }
    // threshold 按目标自身高度算：这些小节高达两三千像素，取比例会让
    // 读者先滚过几百像素的空白。改用"越过视口下缘 10% 线就算进场"。
  }, { threshold: 0, rootMargin: '0px 0px -10% 0px' });
  for (const block of Array.from(document.querySelectorAll('#view-prep .block'))) {
    block.classList.add('reveal');
    io.observe(block);
  }
}

refreshAll();
requestAnimationFrame(frame);

// ── 端到端自测钩子 ──────────────────────────────────────────────────────
// ?e2e 时暴露驱动句柄：无合成器的环境里 rAF 不触发、播放循环不跑，
// 自测脚本用 seek 同步驱动回放（seek → applyTime → 渲染同步完成），
// 并在同一个任务里抓取画面检查全程连续性。正常访问完全不受影响。
if (new URLSearchParams(location.search).has('e2e')) {
  Object.assign(window as object, {
    __e2e: {
      launch: () => void launch(),
      ready: () => solution !== null,
      duration: () => solution?.duration ?? 0,
      events: () => solution?.events.map((e) => ({ t: e.t, label: e.label })) ?? [],
      seek(t: number) {
        timeline.setPlaying(false);
        timeline.seek(t);
      },
      setCamera(i: number) { camButtons[i]?.click(); },
      /** 机位距离在可用区间里的对数比例，用于自检相机是否真的跟到了目标 */
      zoom: () => scene?.zoomFraction() ?? -1,
      /** 当前三维画面的缩略图（PNG dataURL）。必须与 seek 同一任务内调用。 */
      shot(w = 160): string {
        const c = byId<HTMLCanvasElement>('scene');
        const s = document.createElement('canvas');
        s.width = w;
        s.height = Math.max(1, Math.round((w * c.height) / Math.max(1, c.width)));
        s.getContext('2d')!.drawImage(c, 0, 0, s.width, s.height);
        return s.toDataURL('image/png');
      },
    },
  });
}
