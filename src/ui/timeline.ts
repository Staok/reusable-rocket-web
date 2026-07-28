/**
 * 时间轴：播放 / 暂停、拖动定位、变速、按事件跳转。
 *
 * 这是「先解算后回放」最直接的红利 —— 整条弹道已经在内存里，
 * 拖到任意时刻都是 O(log n) 的二分查找，倒带和快进一样便宜。
 */

import type { MissionEvent, MissionSolution } from '../sim/mission';
import { byId, el, missionTime } from './format';

/** 0 表示「自动」：按距下一个事件的远近动态变速。 */
const SPEEDS = [0, 1, 5, 20, 100];
const SPEED_LABELS = ['自动', '1×', '5×', '20×', '100×'];
/** 自动变速时，希望"下一个事件"在多少秒挂钟时间后到来 */
const AUTO_LEAD_SECONDS = 9;
const AUTO_MAX = 260;

export interface Timeline {
  load(sol: MissionSolution): void;
  /** 每帧推进；返回当前任务时刻 [s] */
  tick(realDeltaSeconds: number): number;
  time(): number;
  seek(t: number): void;
  setPlaying(on: boolean): void;
  onSeek(cb: (t: number) => void): void;
}

export function createTimeline(): Timeline {
  const root = byId('timeline');

  const track = el('div', 'tl-track');
  const rail = el('div', 'tl-rail');
  const prog = el('div', 'tl-prog');
  const head = el('div', 'tl-head');
  track.append(rail, prog, head);

  const bar = el('div', 'tl-bar');
  const playBtn = el('button', 'tl-btn', '⏸');
  playBtn.type = 'button';
  playBtn.title = '播放 / 暂停（空格）';
  const timeLabel = el('div', 'tl-time');
  const phaseLabel = el('div', 'tl-phase', '');
  const speedBox = el('div', 'tl-speeds');
  bar.append(playBtn, timeLabel, phaseLabel, speedBox);
  root.append(track, bar);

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
  let seekCb: (t: number) => void = () => {};
  const markers: HTMLElement[] = [];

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

  function render() {
    const frac = Math.max(0, Math.min(1, time / duration));
    prog.style.width = `${frac * 100}%`;
    head.style.left = `${frac * 100}%`;
    timeLabel.replaceChildren(
      el('b', undefined, missionTime(time)),
      el('span', undefined, ` / ${missionTime(duration)}`),
    );

    // 当前阶段 = 最近一个已发生的事件
    let current: MissionEvent | null = null;
    for (const ev of events) {
      if (ev.t <= time + 1e-6) current = ev;
      else break;
    }
    const rate = effectiveSpeed();
    phaseLabel.textContent = current
      ? `${current.label}${speed === 0 && rate > 2 ? `　·　${rate.toFixed(0)}× 快进中` : ''}`
      : '待发射';
    markers.forEach((m, i) => m.classList.toggle('is-near', events[i] === current));
  }

  function seek(t: number) {
    time = Math.max(0, Math.min(duration, t));
    render();
    seekCb(time);
  }

  // —— 拖动 ——
  let dragging = false;
  const posToTime = (clientX: number) => {
    const rect = track.getBoundingClientRect();
    return ((clientX - rect.left) / Math.max(1, rect.width)) * duration;
  };
  track.addEventListener('pointerdown', (e) => {
    dragging = true;
    // 指针捕获失败不该影响定位本身
    try { track.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
    seek(posToTime(e.clientX));
  });
  track.addEventListener('pointermove', (e) => { if (dragging) seek(posToTime(e.clientX)); });
  const endDrag = () => { dragging = false; };
  track.addEventListener('pointerup', endDrag);
  track.addEventListener('pointercancel', endDrag);

  playBtn.addEventListener('click', () => setPlaying(!playing));

  document.addEventListener('keydown', (e) => {
    if (byId('view-launch').classList.contains('is-active') === false) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (e.code === 'Space') { e.preventDefault(); setPlaying(!playing); }
    else if (e.key === 'ArrowLeft') seek(time - duration * 0.02);
    else if (e.key === 'ArrowRight') seek(time + duration * 0.02);
  });

  return {
    load(sol) {
      duration = Math.max(1, sol.duration);
      events = sol.events;
      time = 0;
      setSpeed(0);
      setPlaying(true);

      markers.length = 0;
      for (const m of Array.from(track.querySelectorAll('.tl-ev'))) m.remove();
      for (const ev of events) {
        const marker = el('div', 'tl-ev');
        marker.style.left = `${(ev.t / duration) * 100}%`;
        marker.dataset.label = `${missionTime(ev.t)} ${ev.label}`;
        marker.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
          seek(ev.t);
        });
        track.appendChild(marker);
        markers.push(marker);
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

    time: () => time,
    seek,
    setPlaying,
    onSeek(cb) { seekCb = cb; },
  };
}
