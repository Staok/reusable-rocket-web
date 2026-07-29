/**
 * 时间轴：播放 / 暂停、拖动定位、变速、按事件跳转。
 *
 * 这是「先解算后回放」最直接的红利 —— 整条弹道已经在内存里，
 * 拖到任意时刻都是 O(log n) 的二分查找，倒带和快进一样便宜。
 *
 * 布局仿照火箭发射直播：左下角是一级、右下角是二级，各画一圈发动机 ——
 * 每台一个小圆，亮度就是它此刻的推力；圆盘下面一条剩余推进剂。
 * 中间一道向下弯的弧串起全部节点。
 *
 * 配色一律走冷灰：大块的橙与蓝会压过画面本身，也不够严肃。
 * 状态靠**亮度**区分，不靠色相。
 */

import {
  currentEvent, sampleHeld,
  type MissionEvent, type MissionSolution, type Track,
} from '../sim/mission';
import { engineOffsets, thrustAt, type Stage } from '../sim/vehicle';
import { byId, distance, el, missionTime, speed as fmtSpeed } from './format';

/** 0 表示「自动」：按距最近事件的远近动态变速。 */
const SPEEDS = [0, 1, 5, 20, 100];
const SPEED_LABELS = ['自动', '1×', '5×', '20×', '100×'];
/** 自动变速时，希望事件在多少秒挂钟时间前后到来 */
const AUTO_LEAD_SECONDS = 9;
const AUTO_MAX = 260;

const SVG_NS = 'http://www.w3.org/2000/svg';
/**
 * 弧线形状：两端在 y 处、中点拱到 y − rise ——
 * 两边向下弯的一道地平线弧，发射直播的时间轴就是这样。
 */
const ARC = { x0: 26, x1: 974, y: 74, rise: 44 };
/**
 * 每个「事件之间的区段」至少占弧长的这个比例。
 * 纯按时间比例排布的话，起飞到着陆的十来个节点会全挤在最左边几个像素里，
 * 而后面几十分钟的在轨滑行独占九成弧长 —— 恰好把最值得看的部分压没了。
 */
const MIN_SEGMENT_SHARE = 0.045;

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

/**
 * 一个级的状态盘：一圈发动机 + 一条剩余推进剂。
 * 发动机按真实台数排布（中央一台 + 外圈其余），每台的亮度就是它此刻的推力。
 */
function makeStagePanel(label: string, side: 'left' | 'right') {
  const box = el('div', `tl-stage tl-stage-${side}`);
  const svg = svgEl('svg', { viewBox: '0 0 100 100', class: 'tl-engines' });
  const hull = svgEl('circle', { cx: 50, cy: 50, r: 44, class: 'tl-hull' });
  svg.append(hull);
  const engines: SVGCircleElement[] = [];
  box.append(svg);

  const meter = el('div', 'tl-meter');
  const fill = el('i');
  meter.append(fill);
  // 燃料条（就是燃料的全部表达，不再另配数字）下面是两行小遥测：高度与速度
  const stats = el('div', 'tl-stats');
  const altRow = el('span', 'tl-stat');
  const altVal = el('b', undefined, '—');
  altRow.append(el('span', undefined, '高度'), altVal);
  const spdRow = el('span', 'tl-stat');
  const spdVal = el('b', undefined, '—');
  spdRow.append(el('span', undefined, '速度'), spdVal);
  stats.append(altRow, spdRow);
  const cap = el('div', 'tl-stage-cap');
  cap.append(el('span', undefined, label));
  box.append(meter, stats, cap);

  return {
    node: box,
    /** 按台数重建发动机圆点。布局与三维喷管群共用 engineOffsets。 */
    build(n: number) {
      for (const e of engines) e.remove();
      engines.length = 0;
      // 单台就是居中的一个大圆。多台时小圆半径以"外圈相邻两台不相碰"
      // 为上限（半径 27 的圆周上留两成缝隙）；外圈只有一两台时放不满，不设限。
      const ring = n - 1;
      const fit = ring > 1 ? 27 * Math.sin(Math.PI / ring) * 0.82 : Infinity;
      const r = n <= 1 ? 15 : Math.min(11, fit);
      for (const [ox, oy] of engineOffsets(n)) {
        const dot = svgEl('circle', {
          cx: 50 + ox * 27, cy: 50 + oy * 27, r, class: 'tl-engine',
        });
        svg.append(dot);
        engines.push(dot);
      }
    },
    /**
     * lit：正在工作的台数（可含小数）；thr：油门 0..1；frac：剩余推进剂比例；
     * alt / spd：这一级此刻的高度 [m] 与相对大气速度 [m/s]，null 表示尚无数据。
     */
    set(lit: number, thr: number, frac: number, alt: number | null, spd: number | null) {
      engines.forEach((dot, i) => {
        const on = Math.max(0, Math.min(1, lit - i));
        dot.setAttribute('opacity', String(0.14 + on * thr * 0.86));
      });
      const f = Math.max(0, Math.min(1, frac));
      fill.style.width = `${f * 100}%`;
      altVal.textContent = alt === null ? '—' : distance(Math.max(0, alt));
      spdVal.textContent = spd === null ? '—' : fmtSpeed(Math.max(0, spd));
    },
  };
}

export function createTimeline(): Timeline {
  const root = byId('timeline');

  const row = el('div', 'tl-row');
  const panelS1 = makeStagePanel('一级', 'left');
  const panelS2 = makeStagePanel('二级', 'right');

  // —— 弧形进度条 ——
  const svg = svgEl('svg', {
    class: 'tl-svg', viewBox: '0 0 1000 96', preserveAspectRatio: 'none',
    role: 'slider', 'aria-label': '任务时间轴', 'aria-valuemin': '0', tabindex: '0',
  });
  // 二次贝塞尔的顶点在控制点一半处：控制点抬 2·rise，中点正好拱起 rise
  const d = `M ${ARC.x0} ${ARC.y} Q 500 ${ARC.y - 2 * ARC.rise} ${ARC.x1} ${ARC.y}`;
  svg.append(svgEl('path', { d, class: 'tl-arc-bg' }));
  const arcFill = svgEl('path', { d, class: 'tl-arc-fill', pathLength: 1 });
  arcFill.setAttribute('stroke-dasharray', '0 1');
  const arcPath = svgEl('path', { d, fill: 'none', stroke: 'none' });
  const markerLayer = svgEl('g');
  // 播放头：工字梁（文本光标那种形状）—— 一根竖线读得出精确位置，
  // 外面罩一个透明大圆把可拖的命中区放大到手指尺寸
  const head = svgEl('g', { class: 'tl-arc-head' });
  head.append(
    svgEl('circle', { r: 17, class: 'tl-head-hit' }),
    svgEl('line', { x1: 0, y1: -11, x2: 0, y2: 11 }),
    svgEl('line', { x1: -4.5, y1: -11, x2: 4.5, y2: -11 }),
    svgEl('line', { x1: -4.5, y1: 11, x2: 4.5, y2: 11 }),
  );
  svg.append(arcFill, arcPath, markerLayer, head);

  row.append(panelS1.node, svg, panelS2.node);
  root.append(row);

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
      ? '关键节点按接近实时播放，中间的长时间滑行自动加速'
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
  /** 时间轴的分段：每段的起止时刻与它在弧上占的起止比例 */
  let segments: Array<{ t0: number; t1: number; f0: number; f1: number }> = [];

  function setSpeed(s: number) {
    speed = s;
    speedButtons.forEach((b, i) => b.classList.toggle('is-on', SPEEDS[i] === s));
  }

  /**
   * 建立"任务时刻 ↔ 弧上位置"的分段线性映射。
   * 每段先分到一份保底份额，剩下的再按时长比例分配 ——
   * 于是起飞到着陆那十来个密集节点能摊开，而在轨滑行不会独吞整条弧。
   */
  function buildSegments() {
    const bounds = [0, ...events.map((e) => e.t).filter((t) => t > 0 && t < duration), duration];
    const n = bounds.length - 1;
    const share = Math.min(MIN_SEGMENT_SHARE, 0.8 / n);
    const spans = [];
    for (let i = 0; i < n; i++) spans.push(Math.max(0, bounds[i + 1] - bounds[i]));
    const total = spans.reduce((a, b) => a + b, 0) || 1;
    segments = [];
    let f = 0;
    for (let i = 0; i < n; i++) {
      const w = share + (1 - share * n) * (spans[i] / total);
      segments.push({ t0: bounds[i], t1: bounds[i + 1], f0: f, f1: f + w });
      f += w;
    }
  }

  const timeToFrac = (t: number): number => {
    for (const s of segments) {
      if (t <= s.t1 || s === segments[segments.length - 1]) {
        const k = s.t1 > s.t0 ? (Math.min(t, s.t1) - s.t0) / (s.t1 - s.t0) : 0;
        return Math.max(0, Math.min(1, s.f0 + k * (s.f1 - s.f0)));
      }
    }
    return 0;
  };

  const fracToTime = (f: number): number => {
    for (const s of segments) {
      if (f <= s.f1 || s === segments[segments.length - 1]) {
        const k = s.f1 > s.f0 ? (Math.min(f, s.f1) - s.f0) / (s.f1 - s.f0) : 0;
        return s.t0 + k * (s.t1 - s.t0);
      }
    }
    return 0;
  };

  /**
   * 自动变速：事件**前后**都放慢到接近实时，中间的空档才加速。
   *
   * 只看"离下一个事件还有多远"是不够的 —— 起飞之后到最大动压有一分多钟，
   * 于是 T+0 那一瞬间就直接按 7 倍速播放，火箭像被弹射出去，
   * 和任何一次真实发射直播都不像。同时看"距上一个事件过去了多久"，
   * 速度就会在每个节点前后各有一段平缓的收放。
   */
  function effectiveSpeed(): number {
    if (speed > 0) return speed;
    let next = duration;
    let prev = 0;
    for (const ev of events) {
      if (ev.t <= time + 0.5) prev = ev.t;
      else { next = ev.t; break; }
    }
    const ahead = Math.max(0, next - time) / AUTO_LEAD_SECONDS;
    const behind = Math.max(0, time - prev) / AUTO_LEAD_SECONDS;
    return Math.max(1, Math.min(AUTO_MAX, Math.min(ahead, behind)));
  }

  function setPlaying(on: boolean) {
    playing = on;
    playBtn.textContent = on ? '⏸' : '▶';
  }

  /**
   * 取某一级此刻的「点火台数 + 油门 + 剩余推进剂」。
   * 一级在分离前藏在全箭轨迹里、分离后才有自己的轨迹；二级点火前还没有轨迹。
   * 轨迹结束后停在最后一帧（sampleHeld）—— 圆盘不该在着陆那一刻突然清零，
   * 但发动机是关了的。
   */
  function stageState(tracks: Track[], stage: Stage) {
    const total = stage.propellantTotal;
    const from = (
      f: { propellant: number; throttle: number; thrust: number; alt: number; speed: number },
    ) => {
      const perEngine = thrustAt(stage, f.alt, 1);
      const lit = f.throttle > 0.01 && perEngine > 0
        ? Math.min(stage.engineCount, f.thrust / (perEngine * f.throttle))
        : 0;
      return {
        lit, thr: f.throttle,
        frac: total > 0 ? f.propellant / total : 0,
        alt: f.alt as number | null, spd: f.speed as number | null,
      };
    };
    // 活跃的轨迹优先；全结束了才用停帧（后面的轨迹覆盖前面的 —— 一级的
    // 故事是 stack → booster，最终状态在 booster 那条上）
    let ended: { f: Parameters<typeof from>[0] } | null = null;
    for (const tr of tracks) {
      const s = sampleHeld(tr, time);
      if (!s) continue;
      if (!s.held) return from(s.f);
      ended = s;
    }
    return ended
      ? { ...from(ended.f), lit: 0, thr: 0 }
      : { lit: 0, thr: 0, frac: 1, alt: null, spd: null };
  }

  function render() {
    const frac = timeToFrac(time);
    arcFill.setAttribute('stroke-dasharray', `${frac} 1`);
    const p = arcPath.getPointAtLength(frac * arcLength);
    head.setAttribute('transform', `translate(${p.x} ${p.y})`);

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
      const s1 = stageState([sol.stack, sol.booster], sol.vehicle.stage1);
      panelS1.set(s1.lit, s1.thr, s1.frac, s1.alt, s1.spd);
      const s2 = stageState([sol.upper], sol.vehicle.stage2);
      // 分离前二级还坐在整箭上，高度与速度就是整箭的（推进剂仍按自己的算）
      panelS2.set(s2.lit, s2.thr, s2.frac, s2.alt ?? s1.alt, s2.spd ?? s1.spd);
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
    return fracToTime((vx - ARC.x0) / (ARC.x1 - ARC.x0));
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
      buildSegments();
      panelS1.build(next.vehicle.stage1.engineCount);
      panelS2.build(next.vehicle.stage2.engineCount);

      markers.length = 0;
      markerLayer.replaceChildren();
      for (const ev of events) {
        const at = arcPath.getPointAtLength(timeToFrac(ev.t) * arcLength);
        const dot = svgEl('circle', { cx: at.x, cy: at.y, r: 4, class: 'tl-ev' });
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
