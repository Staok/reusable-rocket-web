/**
 * 遥测曲线：高度 / 速度 / 动压 / 过载，与时间轴联动。
 *
 * 因为整条弹道是提前解算好的，曲线可以一次性画完，播放头只是移动一条竖线 ——
 * 这比实时逐点追加既便宜又能让人看到"接下来会发生什么"。
 */

import {
  primaryTrack, sampleActive, type BodyFrame, type MissionSolution,
} from '../sim/mission';
import { byId, el, pressure, speed } from './format';

const SAMPLES = 520;

interface Series {
  values: Float32Array;
  color: string;
}

interface ChartDef {
  title: string;
  pick: (f: BodyFrame | null) => number;
  scale: number;
  format: (v: number) => string;
}

const DEFS: ChartDef[] = [
  {
    title: '高度', scale: 1 / 1000,
    pick: (f) => (f ? f.alt : NaN),
    format: (v) => `${v.toFixed(1)} km`,
  },
  {
    title: '速度', scale: 1,
    pick: (f) => (f ? f.speed : NaN),
    format: speed,
  },
  {
    title: '动压 Q', scale: 1,
    pick: (f) => (f ? f.q : NaN),
    format: pressure,
  },
  {
    title: '过载', scale: 1,
    pick: (f) => (f ? f.accelG : NaN),
    format: (v) => `${v.toFixed(2)} g`,
  },
];

const VEHICLE_COLOR = '#58cdf0';
const BOOSTER_COLOR = '#ff7a2f';

export interface ChartPanel {
  load(solution: MissionSolution): void;
  update(t: number): void;
  /** 重新按当前实际尺寸绘制离屏缓存。 */
  resize(): void;
}

/** onToggle 在面板展开且缓存重建完成后触发，供调用方补一次重绘。 */
export function createCharts(onToggle?: () => void): ChartPanel {
  const root = byId('charts');
  const toggleBtn = byId<HTMLButtonElement>('charts-toggle');

  const boxes = DEFS.map((def) => {
    const box = el('div', 'chart-box');
    const head = el('h4');
    head.append(el('span', undefined, def.title), el('b', undefined, '—'));
    const canvas = el('canvas');
    box.append(head, canvas);
    root.appendChild(box);
    return {
      def,
      canvas,
      ctx: canvas.getContext('2d'),
      // 静态曲线画进离屏画布，每帧只需把它贴回来再画一条播放头竖线
      cache: document.createElement('canvas'),
      valueNode: head.lastElementChild as HTMLElement,
    };
  });
  type Box = (typeof boxes)[number];

  let series: Series[][] = [];
  let ranges: Array<[number, number]> = [];
  let duration = 0;

  // 面板自己拥有这个按钮：重建缓存必须先于外部的重绘发生，
  // 让调用方另挂一个监听器就把这个顺序悄悄押在了注册次序上。
  toggleBtn.addEventListener('click', () => {
    root.classList.toggle('is-on');
    toggleBtn.classList.toggle('is-on');
    if (root.classList.contains('is-on')) {
      rebuildCaches();
      onToggle?.();
    }
  });

  function load(sol: MissionSolution) {
    duration = Math.max(1, sol.duration);

    series = DEFS.map((def) => {
      const vehicle = new Float32Array(SAMPLES);
      const booster = new Float32Array(SAMPLES);
      for (let i = 0; i < SAMPLES; i++) {
        const t = (i / (SAMPLES - 1)) * duration;
        vehicle[i] = def.pick(sampleActive(primaryTrack(sol, t), t)) * def.scale;
        booster[i] = def.pick(sampleActive(sol.booster, t)) * def.scale;
      }
      return [
        { values: vehicle, color: VEHICLE_COLOR },
        { values: booster, color: BOOSTER_COLOR },
      ];
    });

    ranges = series.map((group) => {
      let max = 0;
      for (const s of group) {
        for (const v of s.values) if (Number.isFinite(v) && v > max) max = v;
      }
      return [0, max > 0 ? max * 1.12 : 1];
    });

    rebuildCaches();
  }

  /** 画一次静态内容（网格 + 曲线）到离屏画布。 */
  function buildCache(box: Box, group: Series[], range: [number, number]) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = box.canvas.clientWidth || 300;
    const h = box.canvas.clientHeight || 76;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    // 赋值 width/height 会重建后备缓冲，只在尺寸真的变了时才做
    for (const c of [box.canvas, box.cache]) {
      if (c.width !== pw || c.height !== ph) {
        c.width = pw;
        c.height = ph;
      }
    }
    const ctx = box.cache.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(255,255,255,0.07)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 3; i++) {
      const y = (h * i) / 3;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const [lo, hi] = range;
    const toY = (v: number) => h - ((v - lo) / (hi - lo)) * (h - 3) - 1.5;

    for (const s of group) {
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      let drawing = false;
      for (let i = 0; i < s.values.length; i++) {
        const v = s.values[i];
        if (!Number.isFinite(v)) { drawing = false; continue; }
        const x = (i / (s.values.length - 1)) * w;
        const y = toY(v);
        if (drawing) ctx.lineTo(x, y);
        else { ctx.moveTo(x, y); drawing = true; }
      }
      ctx.stroke();
    }
  }

  function rebuildCaches() {
    if (!root.classList.contains('is-on') || duration === 0) return;
    boxes.forEach((box, i) => buildCache(box, series[i], ranges[i]));
  }

  function update(t: number) {
    if (duration === 0) return;
    const frac = Math.max(0, Math.min(1, t / duration));
    const idx = Math.round(frac * (SAMPLES - 1));

    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i];
      const vehicle = series[i][0].values[idx];
      const booster = series[i][1].values[idx];
      const shown = Number.isFinite(vehicle) ? vehicle : booster;
      box.valueNode.textContent = Number.isFinite(shown) ? box.def.format(shown) : '—';
    }

    if (!root.classList.contains('is-on')) return;
    for (const box of boxes) {
      const ctx = box.ctx;
      if (!ctx) continue;
      const w = box.canvas.clientWidth || 300;
      const h = box.canvas.clientHeight || 76;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, box.canvas.width, box.canvas.height);
      ctx.drawImage(box.cache, 0, 0);
      const dpr = box.canvas.width / Math.max(1, w);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(frac * w, 0);
      ctx.lineTo(frac * w, h);
      ctx.stroke();
    }
  }

  window.addEventListener('resize', rebuildCaches);

  return {
    load,
    update,
    // 面板藏着的时候 clientWidth 是 0，buildCache 会退回到 300 px 的兜底尺寸；
    // 若窗口是在准备页上改的，回到发射页时缓存仍是按 300 px 画的，被拉伸到真实宽度。
    // 所以切回发射页时要重新量一次。
    resize: rebuildCaches,
  };
}
