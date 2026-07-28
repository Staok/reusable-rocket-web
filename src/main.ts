/**
 * 应用装配：参数状态 → 准备页 → 解算 → 回放。
 *
 * 状态只有一份（params），所有视图都是它的投影；改参数一律走 setParam，
 * 于是首页滑块、弹窗、只读摘要、地址栏永远一致。
 */

import './styles.css';

import { defaultParams, type ParamKey, type Params } from './sim/params';
import { buildVehicle } from './sim/vehicle';
import { solveMission, type MissionSolution } from './sim/mission';
import { createPrepView } from './ui/prep';
import { createModal } from './ui/modal';
import { createCharts } from './ui/charts';
import { createTimeline } from './ui/timeline';
import { createHud, renderReport } from './ui/hud';
import { createScene, type CameraTarget } from './render/scene';
import { copyText, decodeParams, shareUrl, syncHash } from './ui/share';
import { byId, el } from './ui/format';

// ── 状态 ────────────────────────────────────────────────────────────────

let params: Params = decodeParams(location.hash) ?? defaultParams();
let solution: MissionSolution | null = null;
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
const charts = createCharts();
const timeline = createTimeline();
const hud = createHud();
const scene = createScene(byId<HTMLCanvasElement>('scene'));

function refreshAll() {
  prep.refresh(params);
  modal.refresh(params);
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
    scene.resize();
    timeline.setPlaying(true);
  }
  window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
}

for (const tab of Array.from(document.querySelectorAll<HTMLButtonElement>('.tab'))) {
  tab.addEventListener('click', () => {
    if (tab.dataset.view === 'launch') launch();
    else showView('prep');
  });
}

// ── 解算并进入回放 ──────────────────────────────────────────────────────

function showSolving(): HTMLElement {
  const overlay = el('div', 'solving', '正在解算整条弹道…');
  document.body.appendChild(overlay);
  return overlay;
}

function launch() {
  if (!dirty && solution) {
    showView('launch');
    timeline.seek(0);
    timeline.setPlaying(true);
    byId('report').hidden = true;
    return;
  }

  const overlay = showSolving();
  // 先让浏览器把遮罩画出来，再进入这段同步计算。
  // 用定时器而不是 requestAnimationFrame：后者在页面不可见时不触发，
  // 会让遮罩永远停在屏幕上。
  window.setTimeout(() => {
    try {
      solution = solveMission(buildVehicle(params));
      dirty = false;
      scene.load(solution);
      timeline.load(solution);
      hud.load(solution);
      charts.load(solution);
      byId('report').hidden = true;
      reportShown = false;
      showView('launch');
      toast(`解算完成，用时 ${solution.report.solveMs.toFixed(0)} ms`);
    } catch (err) {
      console.error(err);
      toast('解算失败，请检查参数');
    } finally {
      overlay.remove();
    }
  }, 30);
}

byId('launch-btn').addEventListener('click', launch);
byId('hero-launch').addEventListener('click', launch);
byId('hero-configure').addEventListener('click', () => {
  document.querySelector('.block')?.scrollIntoView({ behavior: 'smooth' });
});
byId('open-modal').addEventListener('click', () => modal.open());

byId('share-btn').addEventListener('click', async () => {
  const ok = await copyText(shareUrl(params));
  toast(ok ? '链接已复制 —— 打开它的人会看到完全相同的这次飞行' : '复制失败，可直接复制地址栏');
});

// ── 相机 ────────────────────────────────────────────────────────────────

const CAMERAS: Array<[CameraTarget, string]> = [
  ['auto', '自动'],
  ['stack', '上升箭体'],
  ['booster', '一级'],
  ['payload', '荷载'],
  ['globe', '全局'],
];

const camBar = byId('cam-bar');
const camButtons = CAMERAS.map(([key, label]) => {
  const b = el('button', key === 'auto' ? 'is-on' : '', label);
  b.type = 'button';
  b.addEventListener('click', () => {
    scene.setTarget(key);
    camButtons.forEach((other) => other.classList.toggle('is-on', other === b));
  });
  camBar.appendChild(b);
  return b;
});

// ── 播放循环 ────────────────────────────────────────────────────────────

let reportShown = false;
let last = performance.now();

/** 把某个任务时刻投影到所有视图；播放推进与手动拖动都走这里。 */
function applyTime(t: number) {
  if (!solution) return;
  scene.update(t);
  hud.update(t);
  charts.update(t);

  const atEnd = t >= solution.duration - 1e-3;
  if (atEnd && !reportShown) {
    reportShown = true;
    renderReport(
      solution.report,
      () => { timeline.seek(0); timeline.setPlaying(true); },
      () => { showView('prep'); },
    );
  } else if (!atEnd && reportShown) {
    reportShown = false;
    byId('report').hidden = true;
  }
}

function frame(now: number) {
  const delta = Math.min(0.25, (now - last) / 1000);
  last = now;
  if (byId('view-launch').classList.contains('is-active') && solution) {
    applyTime(timeline.tick(delta));
  }
  requestAnimationFrame(frame);
}

timeline.onSeek(applyTime);

window.addEventListener('resize', () => scene.resize());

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

refreshAll();
requestAnimationFrame(frame);
