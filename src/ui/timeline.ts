/**
 * 时间轴：播放 / 暂停、拖动定位、变速、按事件跳转。
 *
 * 这是「先解算后回放」最直接的红利 —— 整条弹道已经在内存里，
 * 拖到任意时刻都是 O(log n) 的二分查找，倒带和快进一样便宜。
 *
 * 外观仿照火箭发射直播：中间一道弧形进度条串起全部节点，
 * 两端各一个圆环表示一二级的工作状态 —— 环的充实程度是剩余推进剂，
 * 环心那团光是当前推力。一眼就能看出"谁在烧、还剩多少"。
 */

import {
  currentEvent, sampleActive,
  type MissionEvent, type MissionSolution, type Track,
} from '../sim/mission';
import { byId, el, missionTime } from './format';

/** 0 表示「自动」：按距下一个事件的远近动态变速。 */
const SPEEDS = [0, 1, 5, 20, 100];
const SPEED_LABELS = ['自动', '1×', '5×', '20×', '100×'];
/** 自动变速时，希望"下一个事件"在多少秒挂钟时间后到来 */
const AUTO_LEAD_SECONDS = 9;
const AUTO_MAX = 260;

const SVG_NS = 'http://www.w3.org/2000/svg';
/** 弧线在 viewBox 里的横向起止与两端圆环的圆心，改这几个数就能重新排版 */
const ARC = { x0: 168, x1: 832, y: 30, sag: 62 };
const GAUGE = { r: 30, ring: 5, left: 84, right: 916, cy: 52 };

const svgEl = <K extends keyof SVGElementTagNameMap>(
  tag: K, attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] => {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
};

export interface Timeline {
  load(sol: MissionSolution): void;
  /** 每帧推进；返回当前任务时刻 [s] */
  tick(realDeltaSeconds: number): number;
  seek(t: number): void;
  setPlaying(on: boolean): void;
  onSeek(cb: (t: number) => void): void;
}

/** 一个级的圆环仪表：外环=剩余推进剂，内芯=当前推力。 */
function makeGauge(cx: number, label: string, color: string) {
  const g = svgEl('g');
  const circumference = 2 * Math.PI * GAUGE.r;
  g.append(
    svgEl('circle', {
      cx, cy: GAUGE.cy, r: GAUGE.r, fill: 'none',
      stroke: 'rgba(255,255,255,0.13)', 'stroke-width': GAUGE.ring,
    }),
  );
  // 从正上方开始顺时针填充 —— 和油表、燃料表的读法一致
  const arc = svgEl('circle', {
    cx, cy: GAUGE.cy, r: GAUGE.r, fill: 'none',
    stroke: color, 'stroke-width': GAUGE.ring, 'stroke-linecap': 'round',
    'stroke-dasharray': `${circumference} ${circumference}`,
    transform: `rotate(-90 ${cx} ${GAUGE.cy})`,
  });
  const core = svgEl('circle', { cx, cy: GAUGE.cy, r: 0, fill: color, opacity: 0.9 });
  const value = svgEl('text', {
    x: cx, y: GAUGE.cy + 4, 'text-anchor': 'middle', class: 'tl-gauge-value',
  });
  const name = svgEl('text', {
    x: cx, y: GAUGE.cy + GAUGE.r + 20, 'text-anchor': 'middle', class: 'tl-gauge-name',
  });
  name.textContent = label;
  g.append(arc, core, value, name);

  return {
    node: g,
    /** frac：剩余推进剂比例；thr：当前油门 0..1 */
    set(frac: number, thr: number) {
      const f = Math.max(0, Math.min(1, frac));
      arc.setAttribute('stroke-dashoffset', String(circumference * (1 - f)));
      arc.setAttribute('opacity', thr > 0.01 ? '1' : '0.42');
      core.setAttribute('r', String((GAUGE.r - GAUGE.ring * 1.6) * Math.min(1, thr)));
      value.textContent = `${Math.round(f * 100)}%`;
    },
  };
}

export function createTimeline(): Timeline {
  const root = byId('timeline');

  // —— 弧形进度条 ——
  const svg = svgEl('svg', {
    class: 'tl-svg', viewBox: '0 0 1000 108', preserveAspectRatio: 'none',
    role: 'slider', 'aria-label': '任务时间轴', 'aria-valuemin': '0', tabindex: '0',
  });
  const d = `M ${ARC.x0} ${ARC.y} Q 500 ${ARC.y + ARC.sag} ${ARC.x1} ${ARC.y}`;
  svg.append(svgEl('path', { d, class: 'tl-arc-bg', 'pathLength': 1 }));
  const arcFill = svgEl('path', { d, class: 'tl-arc-fill', 'pathLength': 1 });
  arcFill.setAttribute('stroke-dasharray', '0 1');
  const arcPath = svgEl('path', { d, fill: 'none', stroke: 'none' });
  const markerLayer = svgEl('g');
  const head = svgEl('circle', { r: 7, class: 'tl-arc-head', cx: ARC.x0, cy: ARC.y });
  svg.append(arcFill, arcPath, markerLayer, head);

  const gaugeS1 = makeGauge(GAUGE.left, '一级', '#ff7a2f');
  const gaugeS2 = makeGauge(GAUGE.right, '二级', '#58cdf0');
  svg.append(gaugeS1.node, gaugeS2.node);
  root.appendChild(svg);

  // —— 控制条 ——
  const bar = el('div', 'tl-bar');
  const playBtn = el('button', 'tl-btn', '⏸');
  playBtn.type = 'button';
  playBtn.title = '播放 / 暂停（空格）';
  const timeLabel = el('div', 'tl-time');
  const phaseLabel = el('div', 'tl-phase', '');
  const speedBox = el('div', 'tl-speeds');
  bar.append(playBtn, timeLabel, phaseLabel, speedBox);
  root.appendChild(bar);

  const speedButtons = SPEEDS.map((s, i) => {
    const b = el('button', s === 0 ? 'is-on' : '', SPEED_LABELS[i]);
    b.type = 'button';
    b.title = s === 0
      ? '关键节点按实时播放，中间的长时间滑行自动加速'
      : `${SPEED_LABELS[i]} 倍速`;
    b.addEventListener('click', () => setSpeed(s));
    speedBox.appendChild(b);
    return b;
  });

  let duration = 1;
  let time = 0;
  let speed = 0;
  let playing = true;
  let events: MissionEvent[] = [];
  let sol: MissionSolution | null = null;
  let seekCb: (t: number) => void = () => {};
  let arcLength = 1;
  const markers: SVGElement[] = [];

  function setSpeed(s: number) {
    speed = s;
    speedButtons.forEach((b, i) => b.classList.toggle('is-on', SPEEDS[i] === s));
  }

  /**
   * 自动变速：让"下一个事件"始终大约在十秒挂钟时间之后到来。
   * 于是点火、分离、着陆这些密集节点按接近实时播放，
   * 而滑行到远地点那种几十分钟的空档会被自动压缩过去。
   */
  function effectiveSpeed(): number {
    if (speed > 0) return speed;
    let next = duration;
    for (const ev of events) {
      if (ev.t > time + 0.5) { next = ev.t; break; }
    }
    const gap = Math.max(0, next - time);
    return Math.max(1, Math.min(AUTO_MAX, gap / AUTO_LEAD_SECONDS));
  }

  function setPlaying(on: boolean) {
    playing = on;
    playBtn.textContent = on ? '⏸' : '▶';
  }

  /**
   * 取某一级此刻的「剩余推进剂比例 + 油门」。
   * 一级在分离前藏在全箭轨迹里、分离后才有自己的轨迹；二级在点火前还没有轨迹。
   * 轨迹结束后保持最后一帧 —— 圆环不该在着陆那一刻突然清零。
   */
  function stageState(tracks: Track[], total: number, beforeStart: number) {
    for (const tr of tracks) {
      const f = sampleActive(tr, time);
      if (f) return { frac: total > 0 ? f.propellant / total : 0, thr: f.throttle };
    }
    let last: { frac: number; thr: number } | null = null;
    for (const tr of tracks) {
      const n = tr.times.length;
      if (n > 0 && time >= tr.times[n - 1]) {
        last = { frac: total > 0 ? tr.frames[n - 1].propellant / total : 0, thr: 0 };
      }
    }
    return last ?? { frac: beforeStart, thr: 0 };
  }

  function render() {
    const frac = Math.max(0, Math.min(1, time / duration));
    arcFill.setAttribute('stroke-dasharray', `${frac} 1`);
    const p = arcPath.getPointAtLength(frac * arcLength);
    head.setAttribute('cx', String(p.x));
    head.setAttribute('cy', String(p.y));

    timeLabel.replaceChildren(
      el('b', undefined, missionTime(time)),
      el('span', undefined, ` / ${missionTime(duration)}`),
    );

    const current = currentEvent(events, time);
    const rate = effectiveSpeed();
    // "快进中"只在真的在播的时候才成立 —— 暂停时钟停着还说快进，会让人以为卡住了
    phaseLabel.textContent = current
      ? `${current.label}${playing && speed === 0 && rate > 2 ? `　·　${rate.toFixed(0)}× 快进中` : ''}`
      : '待发射';
    svg.setAttribute('aria-valuenow', time.toFixed(0));
    svg.setAttribute('aria-valuetext', `${missionTime(time)} ${current?.label ?? '待发射'}`);
    markers.forEach((m, i) => m.classList.toggle('is-near', events[i] === current));

    if (sol) {
      const s1 = stageState([sol.stack, sol.booster], sol.vehicle.stage1.propellantTotal, 1);
      gaugeS1.set(s1.frac, s1.thr);
      const s2 = stageState([sol.upper], sol.vehicle.stage2.propellantTotal, 1);
      gaugeS2.set(s2.frac, s2.thr);
    }
  }

  function seek(t: number) {
    time = Math.max(0, Math.min(duration, t));
    render();
    seekCb(time);
  }

  // —— 拖动 ——
  // 弧线整体是横向的，因此按 x 坐标定位既准确又直觉；换成沿弧长找最近点
  // 会让指针在弧顶附近的一点点竖直抖动引起时间跳变。
  let dragging = false;
  const posToTime = (clientX: number) => {
    const rect = svg.getBoundingClientRect();
    const vx = ((clientX - rect.left) / Math.max(1, rect.width)) * 1000;
    return ((vx - ARC.x0) / (ARC.x1 - ARC.x0)) * duration;
  };
  svg.addEventListener('pointerdown', (e) => {
    dragging = true;
    try { svg.setPointerCapture(e.pointerId); } catch { /* 指针捕获失败不该影响定位 */ }
    seek(posToTime(e.clientX));
  });
  svg.addEventListener('pointermove', (e) => { if (dragging) seek(posToTime(e.clientX)); });
  const endDrag = () => { dragging = false; };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);

  playBtn.addEventListener('click', () => setPlaying(!playing));

  document.addEventListener('keydown', (e) => {
    if (byId('view-launch').classList.contains('is-active') === false) return;
    // 焦点落在任何可交互控件上时都不要抢键 —— 否则在相机按钮、速度按钮、
    // 战报按钮上按空格会"既切换播放、又（在部分浏览器里）吞掉按钮自身的激活"，
    // 用户永远得不到他按下去的那个动作。方向键同理。
    const el0 = e.target as HTMLElement | null;
    if (el0?.closest('input, textarea, select, button, a[href], [tabindex]:not([tabindex="-1"])')
      && el0 !== (svg as unknown as HTMLElement)) return;
    if (e.code === 'Space') { e.preventDefault(); setPlaying(!playing); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); seek(time - duration * 0.02); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); seek(time + duration * 0.02); }
    else if (e.key === 'Home') { e.preventDefault(); seek(0); }
    else if (e.key === 'End') { e.preventDefault(); seek(duration); }
  });

  return {
    load(next) {
      sol = next;
      duration = Math.max(1, next.duration);
      svg.setAttribute('aria-valuemax', duration.toFixed(0));
      events = next.events;
      time = 0;
      setSpeed(0);
      setPlaying(true);
      arcLength = arcPath.getTotalLength() || 1;

      markers.length = 0;
      markerLayer.replaceChildren();
      for (const ev of events) {
        const at = arcPath.getPointAtLength((ev.t / duration) * arcLength);
        const dot = svgEl('circle', { cx: at.x, cy: at.y, r: 4.5, class: 'tl-ev' });
        const tip = svgEl('title');
        tip.textContent = `${missionTime(ev.t)} ${ev.label}`;
        dot.appendChild(tip);
        dot.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
          seek(ev.t);
        });
        markerLayer.appendChild(dot);
        markers.push(dot);
      }
      render();
    },

    tick(realDelta) {
      if (playing) {
        time += realDelta * effectiveSpeed();
        if (time >= duration) {
          time = duration;
          setPlaying(false);
        }
        render();
      }
      return time;
    },

    seek,
    setPlaying,
    onSeek(cb) { seekCb = cb; },
  };
}
