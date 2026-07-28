/**
 * 时间轴：播放 / 暂停、拖动定位、变速、按事件跳转。
 *
 * 这是「先解算后回放」最直接的红利 —— 整条弹道已经在内存里，
 * 拖到任意时刻都是 O(log n) 的二分查找，倒带和快进一样便宜。
 */

import { currentEvent, type MissionEvent, type MissionSolution } from '../sim/mission';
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
  seek(t: number): void;
  setPlaying(on: boolean): void;
  onSeek(cb: (t: number) => void): void;
}

export function createTimeline(): Timeline {
  const root = byId('timeline');

  // 时间轴是个真正的滑块，就该让辅助技术和键盘都能操作它
  const track = el('div', 'tl-track');
  track.tabIndex = 0;
  track.setAttribute('role', 'slider');
  track.setAttribute('aria-label', '任务时间轴');
  track.setAttribute('aria-valuemin', '0');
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

    const current = currentEvent(events, time);
    const rate = effectiveSpeed();
    // "快进中"只在真的在播的时候才成立 —— 暂停时钟停着还说快进，会让人以为卡住了
    phaseLabel.textContent = current
      ? `${current.label}${playing && speed === 0 && rate > 2 ? `　·　${rate.toFixed(0)}× 快进中` : ''}`
      : '待发射';
    track.setAttribute('aria-valuenow', time.toFixed(0));
    track.setAttribute('aria-valuetext', `${missionTime(time)} ${current?.label ?? '待发射'}`);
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
    // 焦点落在任何可交互控件上时都不要抢键 —— 否则在相机按钮、速度按钮、
    // 战报按钮上按空格会"既切换播放、又（在部分浏览器里）吞掉按钮自身的激活"，
    // 用户永远得不到他按下去的那个动作。方向键同理。
    const el0 = e.target as HTMLElement | null;
    if (el0?.closest('input, textarea, select, button, a[href], [tabindex]:not([tabindex="-1"])')
      && el0 !== track) return;
    if (e.code === 'Space') { e.preventDefault(); setPlaying(!playing); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); seek(time - duration * 0.02); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); seek(time + duration * 0.02); }
    else if (e.key === 'Home') { e.preventDefault(); seek(0); }
    else if (e.key === 'End') { e.preventDefault(); seek(duration); }
  });

  return {
    load(sol) {
      duration = Math.max(1, sol.duration);
      track.setAttribute('aria-valuemax', duration.toFixed(0));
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

    seek,
    setPlaying,
    onSeek(cb) { seekCb = cb; },
  };
}
