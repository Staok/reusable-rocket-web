/**
 * 遥测曲线：高度 / 速度 / 动压 / 过载，与时间轴联动。
 *
 * 因为整条弹道是提前解算好的，曲线可以一次性画完，播放头只是移动一条竖线 ——
 * 这比实时逐点追加既便宜又能让人看到"接下来会发生什么"。
 */

import { sampleTrack, trackActiveAt, type MissionSolution } from '../sim/mission';
import { byId, el } from './format';

const SAMPLES = 520;

interface Series {
  values: Float32Array;
  color: string;
}

interface ChartDef {
  title: string;
  unit: string;
  pick: (f: ReturnType<typeof sampleTrack>) => number;
  scale: number;
  format: (v: number) => string;
}

const DEFS: ChartDef[] = [
  {
    title: '高度', unit: 'km', scale: 1 / 1000,
    pick: (f) => (f ? f.alt : NaN),
    format: (v) => `${v.toFixed(1)} km`,
  },
  {
    title: '速度', unit: 'm/s', scale: 1,
    pick: (f) => (f ? f.speed : NaN),
    format: (v) => (v >= 1000 ? `${(v / 1000).toFixed(2)} km/s` : `${v.toFixed(0)} m/s`),
  },
  {
    title: '动压 Q', unit: 'kPa', scale: 1 / 1000,
    pick: (f) => (f ? f.q : NaN),
    format: (v) => `${v.toFixed(1)} kPa`,
  },
  {
    title: '过载', unit: 'g', scale: 1,
    pick: (f) => (f ? f.accelG : NaN),
    format: (v) => `${v.toFixed(2)} g`,
  },
];

const VEHICLE_COLOR = '#58cdf0';
const BOOSTER_COLOR = '#ff7a2f';

export interface ChartPanel {
  load(solution: MissionSolution): void;
  update(t: number): void;
  toggle(): void;
}

export function createCharts(): ChartPanel {
  const root = byId('charts');
  const toggleBtn = byId<HTMLButtonElement>('charts-toggle');

  const boxes = DEFS.map((def) => {
    const box = el('div', 'chart-box');
    const head = el('h4');
    head.append(el('span', undefined, `${def.title}`), el('b', undefined, '—'));
    const canvas = el('canvas');
    box.append(head, canvas);
    root.appendChild(box);
    return { def, canvas, valueNode: head.lastElementChild as HTMLElement };
  });

  let times: Float32Array = new Float32Array(0);
  let series: Series[][] = [];
  let ranges: Array<[number, number]> = [];
  let duration = 1;

  toggleBtn.addEventListener('click', () => {
    root.classList.toggle('is-on');
    toggleBtn.classList.toggle('is-on');
    if (root.classList.contains('is-on')) redrawAll();
  });

  /** 主飞行器：分离前看整箭，分离后看上面级。 */
  const sampleVehicle = (sol: MissionSolution, t: number) =>
    trackActiveAt(sol.upper, t) ? sampleTrack(sol.upper, t)
      : trackActiveAt(sol.stack, t) ? sampleTrack(sol.stack, t)
        : null;

  function load(sol: MissionSolution) {
    duration = Math.max(1, sol.duration);
    times = new Float32Array(SAMPLES);
    for (let i = 0; i < SAMPLES; i++) times[i] = (i / (SAMPLES - 1)) * duration;

    const boosterAt = (t: number): ReturnType<typeof sampleTrack> =>
      trackActiveAt(sol.booster, t) ? sampleTrack(sol.booster, t) : null;

    series = DEFS.map((def) => {
      const vehicle = new Float32Array(SAMPLES);
      const booster = new Float32Array(SAMPLES);
      for (let i = 0; i < SAMPLES; i++) {
        vehicle[i] = def.pick(sampleVehicle(sol, times[i])) * def.scale;
        booster[i] = def.pick(boosterAt(times[i])) * def.scale;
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

    redrawAll();
  }

  function redrawAll() {
    if (!root.classList.contains('is-on') || times.length === 0) return;
    boxes.forEach((box, i) => drawChart(box.canvas, series[i], ranges[i]));
  }

  function drawChart(canvas: HTMLCanvasElement, group: Series[], range: [number, number]) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth || 300;
    const h = canvas.clientHeight || 76;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    // 只在尺寸真的变了时才改 width/height —— 赋值会重建整个后备缓冲，
    // 每帧四张图都重建足以吃掉一帧的预算。
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // 网格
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

  function update(t: number) {
    if (times.length === 0) return;
    const frac = Math.max(0, Math.min(1, t / duration));
    const idx = Math.round(frac * (SAMPLES - 1));

    boxes.forEach((box, i) => {
      const vehicle = series[i][0].values[idx];
      const booster = series[i][1].values[idx];
      const shown = Number.isFinite(vehicle) ? vehicle : booster;
      box.valueNode.textContent = Number.isFinite(shown) ? box.def.format(shown) : '—';
    });

    if (!root.classList.contains('is-on')) return;
    boxes.forEach((box, i) => {
      drawChart(box.canvas, series[i], ranges[i]);
      const ctx = box.canvas.getContext('2d');
      if (!ctx) return;
      const w = box.canvas.clientWidth || 300;
      const h = box.canvas.clientHeight || 76;
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(frac * w, 0);
      ctx.lineTo(frac * w, h);
      ctx.stroke();
    });
  }

  window.addEventListener('resize', redrawAll);

  return {
    load,
    update,
    toggle() { toggleBtn.click(); },
  };
}
