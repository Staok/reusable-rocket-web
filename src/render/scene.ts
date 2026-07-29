/**
 * three.js 渲染层。
 *
 * 尺度是这里最棘手的问题：地球半径 6371 km，火箭全长 66 m，相差十万倍。
 * 全部按真实尺度建模，用两个手段解决可见性：
 *   · 对数深度缓冲，让近处的米级细节和远处的千公里同框而不 z-fighting；
 *   · 每个飞行体额外挂一个屏幕尺寸恒定的标记点，远景下仍然看得见它在哪。
 * 于是"火箭落在 45 m 的场坪里"这件事，凑近看是真的。
 *
 * **渲染在地固系（ECEF）里做，不是惯性系。**
 * 物理是在 ECI 里积分的，但如果照搬到画面上：地面设施随地球转，而轨迹是惯性系
 * 的一串定点，于是上升尾迹会从发射台上"脱开"往西飘 —— 一百二十秒就是五十公里，
 * 看起来完全不对。改到地固系后，地面不动、星空按 −ω·t 转（这正是站在地面上
 * 看到的样子），尾迹钉在发射台上、回收弹道明显连到着陆场，
 * 轨道段则自然显示成一条向西进动的螺旋 —— 也就是星下点轨迹本来的样子。
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

import { EARTH_RADIUS } from '../sim/constants';
import { altitudeOf, ecefFromLatLon, enuFrame } from '../sim/geo';
import { normalize, rotateZ, type Vec3 } from '../sim/vec3';
import {
  sampleActive, sampleHeld, type BodyFrame, type MissionSolution, type Track,
} from '../sim/mission';
import {
  PAYLOAD_DRAG_AREA, engineOffsets, isRTLS, thrustAt, type Vehicle,
} from '../sim/vehicle';

// 冷灰的科技感配色。大块的橙与蓝会压过画面本身，也不够严肃 ——
// 标记点与场坪只用不同明度的灰白，靠亮度而不是色相区分。
const COLOR_VEHICLE = 0xdfe4ec;
const COLOR_BOOSTER = 0xa8b0bd;
const COLOR_PAYLOAD = 0xc7cdd8;

/** 场坪补片的颜色 —— 与地形里"平原"那一档一致，接缝才不明显。 */
const GROUND_COLOR = 0x212d21;
/**
 * 地球球面的经向分段数（纬向取其一半）。多边形近似的弦中点会低于真实半径，
 * 塌陷量约为 R·(1−cos(π/N))：96 段时是 3.4 km，256 段降到 0.48 km。
 * 再高就不划算了，剩下的近场误差交给场坪补片。
 */
const EARTH_SEGMENTS = 256;
/**
 * 场坪周围地面补片的半径 [m]。取值要盖过近景机位的地平线（眼高 10 m 时约
 * 11.3 km），否则补片边缘之外正对着多边形球面的塌陷带，看起来是一圈悬崖 ——
 * "地面只有发射场那一小块"。切平面在 12 km 处高出球面约 11 m，近景不可见。
 */
const GROUND_APRON_RADIUS = 12_000;

/** 发射工位的场坪半径 [m] —— 纯装饰，与物理判定用的着陆场半径无关。 */
const LAUNCH_COMPLEX_RADIUS = 40;

// ── 构图参数 ────────────────────────────────────────────────────────────────
/**
 * 相机竖直视场角的一半的正切 × 2 —— 即"距离 D 处画面能装下多高"。
 * FOV 48° 时约为 0.89·D，用来把"目标要占多少画面"换算成距离。
 */
const FRAME_HEIGHT_PER_DISTANCE = 2 * Math.tan((48 * Math.PI) / 180 / 2);
/** 最近能拉到"目标占半个画面" */
const NEAREST_SCREEN_FRACTION = 0.5;
/** 默认构图让目标占画面的这个比例 —— 看得清，又留得住周围的环境 */
const DEFAULT_SCREEN_FRACTION = 0.3;
/** 机位离地的最低高度 [m]，免得钻到地底下 */
const MIN_EYE_ALT = 10;
/** 跟随视角能拉多远：至少这么远，实际取"一级回收全程"的包围尺度 [m] */
const FOLLOW_MIN_MAX_DISTANCE = 60_000;
const FOLLOW_MAX_DISTANCE_CAP = 3_000_000;
/** 全局视角偏离发射场天顶的角度 [rad]，正值表示朝南偏 */
const GLOBE_TILT = (38 * Math.PI) / 180;
/** 全局视角的距离，以地球半径为单位 */
const GLOBE_DISTANCE = 3.2;

/**
 * 箭体姿态的低通时间常数 [s]（任务时间）。制导指令在相位切换处是阶跃的 ——
 * 分离后从顺航向瞬间变成逆航向（180°）、着陆点火时从大倾角瞬间指回竖直。
 * 真实箭体靠冷气推进器转过去，要花十来秒；按 e^(-t/τ) 收敛，
 * τ=3 s 时掉头动画约 9 秒转完 95%，与真实翻转同量级。快进时步长大、一步到位。
 */
const ATTITUDE_TAU = 3;
/** 拖动时间轴跳过这么多秒以上就不演姿态过渡，直接摆到目标姿态 */
const ATTITUDE_SNAP_SECONDS = 15;
/** 切换跟随目标时镜头滑过去的时长 [ms]（墙钟）—— 部署瞬间不再瞬移拉近 */
const CAM_GLIDE_MS = 1100;

/**
 * 四个视角。前三个都在分离/部署之前跟随它当时所属的那个飞行体，
 * 于是每一个都是一条连续的故事线，而不是从半路凭空出现。
 */
export type CameraTarget = 'booster' | 'upper' | 'payload' | 'globe';

export interface SceneView {
  load(sol: MissionSolution): void;
  update(t: number): void;
  /** 时间没变时只重绘一帧，用于让相机拖动仍然顺滑 */
  redraw(): void;
  setTarget(target: CameraTarget): void;
  /** 机位距离在可用区间里的比例，0 最近、1 最远 */
  zoomFraction(): number;
  setZoomFraction(f: number): void;
  resize(): void;
  dispose(): void;
}

const toVec = (v: Vec3) => new THREE.Vector3(v[0], v[1], v[2]);

/** 箭体涂装：冷灰白的壳体、近黑的结构件、发动机的暗铜色。 */
const MAT = {
  shell: () => new THREE.MeshStandardMaterial({
    color: 0xdadee6, metalness: 0.28, roughness: 0.42,
  }),
  shell2: () => new THREE.MeshStandardMaterial({
    color: 0xc3cad6, metalness: 0.34, roughness: 0.38,
  }),
  dark: () => new THREE.MeshStandardMaterial({
    color: 0x23272e, metalness: 0.55, roughness: 0.55,
  }),
  soot: () => new THREE.MeshStandardMaterial({
    color: 0x14161a, metalness: 0.35, roughness: 0.85,
  }),
  nozzle: () => new THREE.MeshStandardMaterial({
    color: 0x4a4038, metalness: 0.78, roughness: 0.4,
  }),
};

/**
 * 一级：贮箱 + 级间段 + 发动机舱 + 按真实台数排布的喷管 + 栅格舵 + 着陆腿。
 * 尺寸全部由参数派生 —— 改直径、改推进剂量，模型会跟着变。
 */
function buildStage1(v: Vehicle): THREE.Group {
  const g = new THREE.Group();
  const r = v.stage1.diameter / 2;
  const h = v.stage1.height;
  const n = v.stage1.engineCount;

  const body = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h * 0.93, 32, 1), MAT.shell());
  body.position.y = h * 0.535;
  g.add(body);

  // 级间段：颜色略深一档，和贮箱区分开
  const inter = new THREE.Mesh(
    new THREE.CylinderGeometry(r * 0.995, r * 0.995, h * 0.09, 32, 1), MAT.shell2(),
  );
  inter.position.y = h * 0.955;
  g.add(inter);

  // 发动机舱：被羽流熏黑的那一段
  const bay = new THREE.Mesh(
    new THREE.CylinderGeometry(r * 0.99, r * 1.03, h * 0.065, 32, 1), MAT.soot(),
  );
  bay.position.y = h * 0.032;
  g.add(bay);

  // 喷管：布局与仪表盘的发动机圆点共用 engineOffsets（中央一台 + 外圈其余）。
  // 台数少推力就集中，喷管按 1/√n 放大；单台时就是一只居中的大喷管。
  const bell = r * Math.min(0.36, 0.7 / Math.sqrt(n));
  const nozzleGeom = new THREE.CylinderGeometry(bell * 0.58, bell, h * 0.052, 12, 1, true);
  const nozzleMat = MAT.nozzle();
  for (const [ox, oz] of engineOffsets(n)) {
    const nz = new THREE.Mesh(nozzleGeom, nozzleMat);
    nz.position.set(ox * r * 0.62, -h * 0.012, oz * r * 0.62);
    g.add(nz);
  }

  // 电缆罩：贴着贮箱纵贯全箭的那条细棱，真箭上一眼就能认出来
  const raceway = new THREE.Mesh(
    new THREE.BoxGeometry(r * 0.07, h * 0.86, r * 0.045), MAT.dark(),
  );
  raceway.position.set(r * 1.0, h * 0.5, 0);
  g.add(raceway);

  // 栅格舵：四片，收在级间段外侧
  const finGeom = new THREE.BoxGeometry(r * 0.1, r * 0.95, r * 0.62);
  const finMat = MAT.dark();
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    const fin = new THREE.Mesh(finGeom, finMat);
    fin.position.set(Math.cos(a) * r * 1.22, h * 0.925, Math.sin(a) * r * 1.22);
    fin.rotation.y = -a;
    g.add(fin);
  }

  // 着陆腿：四条，收拢贴在箭体下部
  const legGeom = new THREE.CylinderGeometry(r * 0.055, r * 0.075, h * 0.2, 8);
  const legMat = MAT.dark();
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2 + Math.PI / 4;
    const leg = new THREE.Mesh(legGeom, legMat);
    leg.position.set(Math.cos(a) * r * 1.03, h * 0.105, Math.sin(a) * r * 1.03);
    leg.rotation.z = -Math.cos(a) * 0.05;
    leg.rotation.x = Math.sin(a) * 0.05;
    g.add(leg);
  }
  return g;
}

function buildStage2(v: Vehicle, withFairing: boolean): THREE.Group {
  const g = new THREE.Group();
  const r = v.stage2.diameter / 2;
  const h = v.stage2.height;
  const body = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, 28, 1), MAT.shell2());
  body.position.y = h / 2;
  g.add(body);

  // 推力结构：从贮箱底收进去一截，喷管才不是凭空长出来的
  const skirt = new THREE.Mesh(
    new THREE.CylinderGeometry(r * 0.55, r * 0.42, h * 0.07, 20, 1, true), MAT.soot(),
  );
  skirt.position.y = -h * 0.02;
  g.add(skirt);

  // 真空版发动机的大喷管：面积比 165:1，外形上就是又长又张开的那一个
  const nozzle = new THREE.Mesh(
    new THREE.CylinderGeometry(r * 0.16, r * 0.46, h * 0.2, 20, 1, true), MAT.nozzle(),
  );
  nozzle.position.y = -h * 0.145;
  g.add(nozzle);

  // 电缆罩与四组姿控喷嘴 —— 上面级在轨要靠它们调姿
  const raceway = new THREE.Mesh(
    new THREE.BoxGeometry(r * 0.08, h * 0.9, r * 0.05), MAT.dark(),
  );
  raceway.position.set(r * 1.0, h * 0.48, 0);
  g.add(raceway);
  const rcsGeom = new THREE.BoxGeometry(r * 0.14, r * 0.1, r * 0.14);
  const rcsMat = MAT.soot();
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2 + Math.PI / 4;
    const rcs = new THREE.Mesh(rcsGeom, rcsMat);
    rcs.position.set(Math.cos(a) * r * 1.02, h * 0.9, Math.sin(a) * r * 1.02);
    g.add(rcs);
  }

  if (withFairing) {
    const fr = v.fairingDiameter / 2;
    const fh = v.fairingHeight;
    // 整流罩：下半段是等直径的圆柱，上半段收成卵形头锥 —— 真实整流罩就是这个轮廓
    const fairing = new THREE.Group();
    const skinMat = new THREE.MeshStandardMaterial({
      color: 0xeceff4, metalness: 0.16, roughness: 0.52, side: THREE.DoubleSide,
    });
    const barrel = new THREE.Mesh(
      new THREE.CylinderGeometry(fr, fr, fh * 0.42, 32, 1, true), skinMat,
    );
    barrel.position.y = fh * 0.21;
    fairing.add(barrel);
    const ogive = new THREE.Mesh(
      new THREE.SphereGeometry(fr, 32, 20, 0, Math.PI * 2, 0, Math.PI / 2), skinMat,
    );
    ogive.scale.y = (fh * 0.58) / fr;
    ogive.position.y = fh * 0.42;
    fairing.add(ogive);
    // 两瓣之间的分离缝
    const seam = new THREE.Mesh(
      new THREE.BoxGeometry(fr * 2.02, fh * 0.96, fr * 0.016),
      new THREE.MeshBasicMaterial({ color: 0x9aa3b0 }),
    );
    seam.position.y = fh * 0.48;
    fairing.add(seam);
    fairing.position.y = h;
    fairing.name = 'fairing';
    g.add(fairing);
  }
  return g;
}

/** 荷载：一颗带太阳翼的卫星，比一个方块更像"送上去的东西"。 */
function buildPayload(): THREE.Group {
  const g = new THREE.Group();
  const side = Math.sqrt(PAYLOAD_DRAG_AREA);
  const bus = new THREE.Mesh(
    new THREE.BoxGeometry(side * 0.8, side * 0.8, side * 1.1),
    new THREE.MeshStandardMaterial({ color: 0x8f9099, metalness: 0.62, roughness: 0.34 }),
  );
  g.add(bus);
  const panelMat = new THREE.MeshStandardMaterial({
    color: 0x1d2536, metalness: 0.5, roughness: 0.3, side: THREE.DoubleSide,
  });
  for (const s of [-1, 1]) {
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(side * 2.1, side * 0.72), panelMat);
    panel.position.x = s * side * 1.5;
    panel.rotation.y = Math.PI / 2;
    panel.rotation.x = Math.PI / 2;
    g.add(panel);
  }
  const dish = new THREE.Mesh(
    new THREE.SphereGeometry(side * 0.28, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2),
    new THREE.MeshStandardMaterial({
      color: 0xc8ccd4, metalness: 0.4, roughness: 0.45, side: THREE.DoubleSide,
    }),
  );
  dish.position.y = -side * 0.4;
  dish.rotation.x = Math.PI;
  g.add(dish);
  return g;
}

/** 屏幕尺寸恒定的标记点，保证远景下也能看见飞行体在哪。 */
function marker(color: number): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d')!;
  const grd = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  const hex = `#${color.toString(16).padStart(6, '0')}`;
  grd.addColorStop(0, hex);
  grd.addColorStop(0.35, hex);
  grd.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grd;
  ctx.fillRect(0, 0, 64, 64);
  // depthTest 必须开着：关掉的话地球背面的荷载与二级会被画在地球正面上，
  // 用户根本分不清东西在星球的哪一侧。屏幕尺寸恒定已经足以保证远景可见性。
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: new THREE.CanvasTexture(canvas),
    sizeAttenuation: false,
    transparent: true,
  }));
  sprite.scale.setScalar(0.022);
  sprite.renderOrder = 5;
  return sprite;
}

/**
 * 程序化地形高度场，取值 −1（深海）到 +1（高山）。
 *
 * 用几层不同频率的正弦叠加而成 —— 不下载任何贴图，也不引入噪声库，
 * 但足以生成大陆、海岸线与山脉的走向。同一个方向永远得到同一个值，
 * 因此地形是确定的，不会每次发射都换一张脸。
 */
function terrainHeight(x: number, y: number, z: number): number {
  const octave = (fx: number, fy: number, fz: number, phase: number) =>
    Math.sin(x * fx + phase) * Math.cos(y * fy + phase * 1.7)
    + Math.sin(z * fz + phase * 0.6) * Math.cos(x * fy - phase);
  return (
    octave(2.1, 1.7, 2.4, 0.0) * 0.5
    + octave(4.3, 5.1, 3.7, 1.3) * 0.28
    + octave(9.7, 8.3, 11.1, 2.6) * 0.14
    + octave(19.3, 21.7, 17.9, 4.1) * 0.06
  ) * 0.62;
}

/** 雪的颜色 —— 高山雪线与极地冰盖共用，两处不会各自漂移。 */
const SNOW = new THREE.Color(0.72, 0.74, 0.76);

/** 地形配色：深海 → 浅海 → 海滩 → 平原 → 高地 → 雪线。 */
function terrainColor(h: number, out: THREE.Color): THREE.Color {
  if (h < -0.18) return out.setRGB(0.031, 0.086, 0.169);   // 深海
  if (h < 0) return out.setRGB(0.055, 0.145, 0.243);       // 浅海
  if (h < 0.03) return out.setRGB(0.216, 0.216, 0.184);    // 海岸
  if (h < 0.22) return out.setRGB(0.129, 0.176, 0.129);    // 平原
  if (h < 0.42) return out.setRGB(0.196, 0.188, 0.153);    // 丘陵
  if (h < 0.58) return out.setRGB(0.259, 0.243, 0.224);    // 高地
  return out.copy(SNOW);                                   // 雪线
}

/** 某个地固位置脚下的地形高度。h < 0 是海 —— 着色、抬升、场坪材质共用这一约定。 */
function terrainHeightAt(ecef: Vec3): number {
  const [x, y, z] = normalize(ecef);
  return terrainHeight(x, y, z);
}
const isOceanAt = (ecef: Vec3): boolean => terrainHeightAt(ecef) < 0;

/** 陆地相对海平面的视觉抬升 [m]。真实起伏只有几公里，放大后才在轨道高度看得出来。 */
const TERRAIN_RELIEF = 26_000;

/** 固定种子的伪随机序列 —— 地面颗粒与云不该每次发射都换一张脸。 */
function seededRandom(seed: number): () => number {
  let s = seed || 1;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

/**
 * 地面补片的颗粒纹理：平铺的灰度噪点，打破十几公里纯色圆盘的塑料感。
 * 内容是确定性的（固定种子），全模块共用一份，clearScene 会跳过它不释放。
 */
let groundTex: THREE.Texture | null = null;
function groundTexture(): THREE.Texture {
  if (groundTex) return groundTex;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(64, 64);
  const rnd = seededRandom(7);
  for (let i = 0; i < 64 * 64; i++) {
    const v = 225 + rnd() * 30;
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  groundTex = new THREE.CanvasTexture(canvas);
  groundTex.wrapS = groundTex.wrapT = THREE.RepeatWrapping;
  groundTex.repeat.set(180, 180);
  return groundTex;
}

/** 云层：程序化的稀疏云斑贴在半透明球壳上，给地球一眼可辨的"行星感"。 */
function buildClouds(): THREE.Mesh {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, 512, 256);
  const rnd = seededRandom(3);
  for (let i = 0; i < 88; i++) {
    // 中纬度多云、两极少云的粗略分布；每团云由一串软圆斑连成
    const y = 128 + (rnd() + rnd() - 1) * 92;
    let x = rnd() * 512;
    const blobs = 3 + Math.floor(rnd() * 5);
    for (let j = 0; j < blobs; j++) {
      const r = 4 + rnd() * 11;
      const grd = ctx.createRadialGradient(x, y, 0, x, y, r);
      grd.addColorStop(0, 'rgba(255,255,255,0.5)');
      grd.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      x += r * (0.6 + rnd());
    }
  }
  // Lambert 而非 Standard：整个地球盘面每帧要为这层壳多混合一遍，
  // 平白的白云用不上 PBR；分段 64×32 —— 云只在远景可见，轮廓全靠贴图。
  // 单面即可：着陆下降穿过云层时由 update() 按相机高度把它淡出，
  // 不淡出的话穿越那一帧整片云会瞬间消失（双面更糟 —— 云底背光是黑的）。
  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(EARTH_RADIUS * 1.005, 64, 32),
    new THREE.MeshLambertMaterial({
      color: 0xffffff, alphaMap: new THREE.CanvasTexture(canvas),
      transparent: true, depthWrite: false,
    }),
  );
  mesh.renderOrder = 1;
  return mesh;
}

/** 云层高度 [m]（半径 1.005·R）与淡出区间：机位降到云下前云已平滑隐去。 */
const CLOUD_ALT = EARTH_RADIUS * 0.005;
const CLOUD_FADE_TOP = CLOUD_ALT * 2.2;
const CLOUD_FADE_BOTTOM = CLOUD_ALT * 1.15;

/** 任务设施（发射场 / 着陆场）周围把地形压成海的角半径 [rad]，外侧再渐变恢复。 */
const FLATTEN_INNER = 0.05;
const FLATTEN_OUTER = 0.11;

/** 设施附近平滑压海后的地形高度。输入是单位方向，几何位移与贴图烘焙共用。 */
function flattenedHeight(nx: number, ny: number, nz: number, flatDirs: Vec3[]): number {
  let h = terrainHeight(nx, ny, nz);
  for (const d of flatDirs) {
    const angle = Math.acos(Math.min(1, Math.max(-1, nx * d[0] + ny * d[1] + nz * d[2])));
    if (angle >= FLATTEN_OUTER) continue;
    const w = angle <= FLATTEN_INNER ? 1
      : 1 - (angle - FLATTEN_INNER) / (FLATTEN_OUTER - FLATTEN_INNER);
    h = h * (1 - w) + Math.min(h, -0.06) * w;
  }
  return h;
}

/**
 * 地表贴图的分辨率：赤道约 26 km/像素，比顶点着色（256 段 ≈ 156 km/顶点）
 * 细一个量级，海岸线不再是模糊色块；每像素再叠一点亮度颗粒去掉塑料感。
 */
const TEX_W = 1536;
const TEX_H = 768;

/** 一个贴图像素：等距柱状 (u,v) → 球面方向（与 SphereGeometry 参数化一致）。 */
function bakeTerrainPixel(u: number, v: number, flatDirs: Vec3[], out: THREE.Color): void {
  const phi = u * Math.PI * 2;
  const theta = v * Math.PI;
  const st = Math.sin(theta);
  const nx = -Math.cos(phi) * st;
  const ny = Math.cos(theta);
  const nz = Math.sin(phi) * st;
  const h = flattenedHeight(nx, ny, nz, flatDirs);
  terrainColor(h, out);
  // 极地冰盖：纬度 55° 往上向雪色过渡（自转轴是世界 Z），深海留蓝
  const sinLat = Math.abs(nz);
  if (sinLat > 0.82 && h > -0.18) {
    out.lerp(SNOW, Math.min(1, (sinLat - 0.82) / 0.14) * 0.85);
  }
}

/** 无压平的基础地表图。内容确定，烘一次全程共用。 */
let baseTerrain: HTMLCanvasElement | null = null;
function bakeBaseTerrain(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = TEX_W;
  canvas.height = TEX_H;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(TEX_W, TEX_H);
  const c = new THREE.Color();
  const rnd = seededRandom(11);
  for (let py = 0; py < TEX_H; py++) {
    const v = (py + 0.5) / TEX_H;
    for (let px = 0; px < TEX_W; px++) {
      bakeTerrainPixel((px + 0.5) / TEX_W, v, [], c);
      const grain = 0.93 + rnd() * 0.14;
      const i = (py * TEX_W + px) * 4;
      img.data[i] = Math.min(255, c.r * grain * 255);
      img.data[i + 1] = Math.min(255, c.g * grain * 255);
      img.data[i + 2] = Math.min(255, c.b * grain * 255);
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/** 本次构型的地表贴图：基础图 + 设施周围的压平区域局部重烘。 */
function terrainTexture(flatDirs: Vec3[]): THREE.CanvasTexture {
  baseTerrain ??= bakeBaseTerrain();
  const canvas = document.createElement('canvas');
  canvas.width = TEX_W;
  canvas.height = TEX_H;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(baseTerrain, 0, 0);
  const c = new THREE.Color();
  const rnd = seededRandom(12);
  for (const d of flatDirs) {
    // 方向 → 贴图坐标（SphereGeometry 参数化的反解），圈出重烘的包围盒
    const theta = Math.acos(Math.min(1, Math.max(-1, d[1])));
    let phi = Math.atan2(d[2], -d[0]);
    if (phi < 0) phi += Math.PI * 2;
    const cx = (phi / (Math.PI * 2)) * TEX_W;
    const cy = (theta / Math.PI) * TEX_H;
    const rv = (FLATTEN_OUTER / Math.PI) * TEX_H * 1.2;
    const ru = rv / Math.max(0.2, Math.sin(theta));
    const y0 = Math.max(0, Math.floor(cy - rv));
    const y1 = Math.min(TEX_H - 1, Math.ceil(cy + rv));
    const box = ctx.getImageData(0, y0, TEX_W, y1 - y0 + 1);
    for (let py = y0; py <= y1; py++) {
      const v = (py + 0.5) / TEX_H;
      for (let dx = -ru; dx <= ru; dx++) {
        const px = ((Math.round(cx + dx) % TEX_W) + TEX_W) % TEX_W;
        bakeTerrainPixel((px + 0.5) / TEX_W, v, flatDirs, c);
        const grain = 0.93 + rnd() * 0.14;
        const i = ((py - y0) * TEX_W + px) * 4;
        box.data[i] = Math.min(255, c.r * grain * 255);
        box.data[i + 1] = Math.min(255, c.g * grain * 255);
        box.data[i + 2] = Math.min(255, c.b * grain * 255);
      }
    }
    ctx.putImageData(box, 0, y0);
  }
  return new THREE.CanvasTexture(canvas);
}

/**
 * 地形球体：贴图上色（见 terrainTexture），几何只负责把陆地抬起来。
 * flattenAt：这些地固点周围数百公里的地形被平滑压成海面 —— 视觉抬升高达
 * 二十多公里，程序化地形若恰好在着陆场长了一座山，下降的一级会穿山而过。
 * 位置随构型变化，因此地形每次发射重建（33k 顶点一次循环，几十毫秒）。
 */
function buildTerrain(flattenAt: Vec3[]): THREE.Mesh {
  const flatDirs = flattenAt.map((p) => normalize(p));
  const globe = new THREE.SphereGeometry(EARTH_RADIUS, EARTH_SEGMENTS, EARTH_SEGMENTS / 2);
  const pos = globe.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const len = Math.hypot(x, y, z) || 1;
    const h = flattenedHeight(x / len, y / len, z / len, flatDirs);
    if (h > 0) {
      const lift = 1 + (h * TERRAIN_RELIEF) / EARTH_RADIUS;
      pos.setXYZ(i, x * lift, y * lift, z * lift);
    }
  }
  globe.computeVertexNormals();
  return new THREE.Mesh(
    globe,
    new THREE.MeshStandardMaterial({
      map: terrainTexture(flatDirs), roughness: 0.95, metalness: 0.04,
    }),
  );
}

function buildEarth(): THREE.Group {
  const group = new THREE.Group();

  // 经纬网：程序化生成，零下载量，也比贴图更有工程图的味道。
  // 纬线与经线的差别只是"参数 u 怎么映射到经纬度"，用一个折线生成器统一。
  const pts: number[] = [];
  const lift = 1.0012;
  const polyline = (steps: number, at: (u: number) => [number, number]) => {
    let prev = ecefFromLatLon(...at(0), EARTH_RADIUS * (lift - 1));
    for (let i = 1; i <= steps; i++) {
      const next = ecefFromLatLon(...at(i / steps), EARTH_RADIUS * (lift - 1));
      pts.push(prev[0], prev[1], prev[2], next[0], next[1], next[2]);
      prev = next;
    }
  };

  const rad = (deg: number) => (deg * Math.PI) / 180;
  for (let lat = -75; lat <= 75; lat += 15) {
    polyline(180, (u) => [rad(lat), u * Math.PI * 2]);
  }
  for (let lon = 0; lon < 360; lon += 15) {
    polyline(90, (u) => [(u - 0.5) * Math.PI, rad(lon)]);
  }

  const grid = new THREE.LineSegments(
    new THREE.BufferGeometry().setAttribute(
      'position', new THREE.Float32BufferAttribute(pts, 3),
    ),
    new THREE.LineBasicMaterial({ color: 0x4b7fb5, transparent: true, opacity: 0.28 }),
  );
  group.add(grid);

  const clouds = buildClouds();
  clouds.name = 'clouds';
  group.add(clouds);

  // 大气辉光：菲涅耳边缘发光，背面渲染
  const glow = new THREE.Mesh(
    new THREE.SphereGeometry(EARTH_RADIUS * 1.028, 64, 48),
    new THREE.ShaderMaterial({
      transparent: true,
      side: THREE.BackSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      uniforms: {},
      vertexShader: `
        varying vec3 vN; varying vec3 vP;
        void main() {
          vN = normalize(normalMatrix * normal);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vP = mv.xyz;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        varying vec3 vN; varying vec3 vP;
        void main() {
          float rim = pow(1.0 - abs(dot(normalize(vN), normalize(-vP))), 2.2);
          gl_FragColor = vec4(vec3(0.28, 0.6, 1.0) * rim, rim * 0.85);
        }`,
    }),
  );
  glow.renderOrder = -1;
  group.add(glow);

  return group;
}

function buildStars(): THREE.Points {
  const n = 2600;
  const pos = new Float32Array(n * 3);
  const R = EARTH_RADIUS * 260;
  for (let i = 0; i < n; i++) {
    const u = Math.random() * 2 - 1;
    const a = Math.random() * Math.PI * 2;
    const s = Math.sqrt(1 - u * u);
    pos[i * 3] = R * s * Math.cos(a);
    pos[i * 3 + 1] = R * s * Math.sin(a);
    pos[i * 3 + 2] = R * u;
  }
  return new THREE.Points(
    new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(pos, 3)),
    new THREE.PointsMaterial({
      color: 0xffffff, size: 1.4, sizeAttenuation: false, transparent: true, opacity: 0.8,
    }),
  );
}

/**
 * 场坪：地面补片 + 圆盘 + 外圈标线，按真实半径建模。
 * apron：'land' 草地补片、'ocean' 海面补片（ASDS）、'none' 不建 ——
 * 返场构型里发射场与着陆场只隔几百米，两块 12 km 的补片会整屏叠着画两遍。
 */
function buildPad(
  radius: number, color: number, apron: 'land' | 'ocean' | 'none',
): THREE.Group {
  const g = new THREE.Group();

  // 地球是多边形近似的球：EARTH_SEGMENTS 分段下，弦中点比真实半径低数百米。
  // 而场坪和飞行体都按**精确**半径摆放，于是它们会悬在"地面"上方 ——
  // 分段 96 时实测火箭在着陆那一刻离渲染出的地面 3~5 km，镜头里只剩黑色虚空。
  // 在场坪周围铺一块切平面补片，半径盖过近景地平线（见 GROUND_APRON_RADIUS）。
  if (apron !== 'none') {
    const patch = new THREE.Mesh(
      new THREE.CircleGeometry(GROUND_APRON_RADIUS, 64),
      apron === 'ocean'
        ? new THREE.MeshStandardMaterial({
          color: 0x0e253e, roughness: 0.55, metalness: 0.25, side: THREE.DoubleSide,
        })
        : new THREE.MeshStandardMaterial({
          color: GROUND_COLOR, roughness: 1, side: THREE.DoubleSide, map: groundTexture(),
        }),
    );
    patch.rotation.x = -Math.PI / 2;
    patch.position.y = -0.5;
    g.add(patch);
  }

  const disc = new THREE.Mesh(
    new THREE.CircleGeometry(radius, 48),
    new THREE.MeshStandardMaterial({ color: 0x23262b, roughness: 0.92, side: THREE.DoubleSide }),
  );
  disc.rotation.x = -Math.PI / 2;
  g.add(disc);

  const ring = new THREE.Mesh(
    new THREE.RingGeometry(radius * 0.9, radius, 48),
    new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, transparent: true, opacity: 0.55 }),
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.6;
  g.add(ring);

  // 场坪边上的四个角标 —— 近景时给箭体一个尺度参照，比一根冲天光柱克制得多
  const markMat = new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: 0.45, side: THREE.DoubleSide,
  });
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2 + Math.PI / 4;
    const mark = new THREE.Mesh(new THREE.PlaneGeometry(radius * 0.26, radius * 0.04), markMat);
    mark.rotation.x = -Math.PI / 2;
    mark.rotation.z = -a;
    mark.position.set(Math.cos(a) * radius * 1.16, 0.4, Math.sin(a) * radius * 1.16);
    g.add(mark);
  }
  return g;
}

/** 把一个 ECEF 位置上的物体摆正：+Y 朝天。 */
function placeOnSurface(obj: THREE.Object3D, ecef: Vec3): void {
  obj.position.set(ecef[0], ecef[1], ecef[2]);
  const { up } = enuFrame(ecef);
  obj.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), toVec(up).normalize());
}

/** 单调时间序列里 ≤ t 的元素个数（下界二分）。 */
function countUpTo(times: Float32Array, t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * 预生成整条轨迹的顶点，播放时只调整 drawRange —— 拖时间轴因此是 O(log n)。
 * 每个采样点都按**它自己的时刻**转到地固系，尾迹才会钉在发射台与着陆场上。
 */
function buildTrail(
  track: Track, color: number, omega: number,
): { line: THREE.Line; times: Float32Array } {
  const maxPoints = 4000;
  const stride = Math.max(1, Math.ceil(track.times.length / maxPoints));
  const count = Math.ceil(track.times.length / stride);
  const pos = new Float32Array(count * 3);
  const times = new Float32Array(count);
  for (let i = 0, j = 0; i < track.times.length; i += stride, j++) {
    const p = rotateZ(track.frames[i].pos, -omega * track.times[i]);
    pos[j * 3] = p[0];
    pos[j * 3 + 1] = p[1];
    pos[j * 3 + 2] = p[2];
    times[j] = track.times[i];
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.setDrawRange(0, 0);
  const line = new THREE.Line(
    geom,
    new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.75 }),
  );
  line.frustumCulled = false;
  return { line, times };
}

export function createScene(canvas: HTMLCanvasElement): SceneView {
  const renderer = new THREE.WebGLRenderer({
    canvas, antialias: true, logarithmicDepthBuffer: true,
    // ?e2e 自测要在渲染后读回画面自检；正常访问不保留缓冲，不付这份代价
    preserveDrawingBuffer: new URLSearchParams(location.search).has('e2e'),
  });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.setClearColor(0x010206, 1);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(48, 1, 1, EARTH_RADIUS * 400);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  // 正速度 = 拖动"抓住场景"：往左拖画面往左转，往上拖视线往上抬。
  // （早先为补偿极轴错位取过负号，syncOrbitAxis 修正轴之后负号就是纯反向。）
  controls.rotateSpeed = 0.55;
  controls.zoomSpeed = 1.1;
  controls.enablePan = false;

  // 环境光压低到刚好让夜面不是纯黑；层次感交给半球光（天光冷、地光暖黑）。
  // 半球光的冷暖分界轴就是它的 position 方向，load() 时对准发射场天顶 ——
  // 默认的 +Y 在这里指向当地正东，冷暖会错成东西分界。
  scene.add(new THREE.AmbientLight(0xffffff, 0.16));
  const hemi = new THREE.HemisphereLight(0x8fa3c2, 0x11141a, 0.5);
  scene.add(hemi);

  /**
   * 惯性系里静止的东西（恒星、太阳）挂在这里，整组按 −ω·t 转 ——
   * 站在地面上看到的正是这个：地不动，天在转。
   */
  const skyGroup = new THREE.Group();
  const sun = new THREE.DirectionalLight(0xfff3e0, 2.6);
  skyGroup.add(sun);
  skyGroup.add(buildStars());
  scene.add(skyGroup);

  /** 地固系：地球、场坪、飞行体、轨迹全在这里，彼此的相对位置就是眼睛看到的。 */
  const world = new THREE.Group();
  const earth = buildEarth();
  world.add(earth);
  scene.add(world);
  const cloudMesh = earth.getObjectByName('clouds') as THREE.Mesh;

  /** 地形随构型重建（设施周围压平），自己管理生命周期，不进 clearScene */
  let terrainMesh: THREE.Mesh | null = null;
  function rebuildTerrain(sites: Vec3[]) {
    if (terrainMesh) {
      world.remove(terrainMesh);
      terrainMesh.geometry.dispose();
      const mat = terrainMesh.material as THREE.MeshStandardMaterial;
      mat.map?.dispose();
      mat.dispose();
    }
    terrainMesh = buildTerrain(sites);
    world.add(terrainMesh);
  }

  let sol: MissionSolution | null = null;
  let target: CameraTarget = 'booster';
  let lastFocusKey = '';
  /** 需要重新构图（切换视角、重新解算）—— 之后就把镜头交给用户 */
  let needsReframe = true;
  /** 跟随视角能拉多远：取一级回收弹道的包围尺度，正好装得下整条回收航段 */
  let recoveryExtent = FOLLOW_MIN_MAX_DISTANCE;
  /** 上一帧的注视点，用于跟随时保持用户选定的相对方位 */
  const prevLook = new THREE.Vector3();

  // 复用的可变对象
  const disposables: THREE.Object3D[] = [];
  let stackMesh: THREE.Group | null = null;
  let boosterMesh: THREE.Group | null = null;
  let upperMesh: THREE.Group | null = null;
  let payloadMesh: THREE.Object3D | null = null;
  let plume: THREE.Mesh | null = null;
  let boosterPlume: THREE.Mesh | null = null;
  let upperPlume: THREE.Mesh | null = null;
  let fairingMesh: THREE.Object3D | null = null;
  let fairingJettisonTime = Infinity;
  const markers = new Map<string, THREE.Sprite>();
  const trails: Array<{ line: THREE.Line; times: Float32Array }> = [];

  /**
   * 卸下上一次任务的全部对象并释放显存。
   * 每次改参数重新发射都会走这里；只从场景图里摘掉而不 dispose，
   * 几何体与材质会一直留在 GPU 上，反复试参数十几次之后就能明显看出泄漏。
   */
  function clearScene() {
    for (const root of disposables) {
      root.parent?.remove(root);
      root.traverse((obj) => {
        const mesh = obj as Partial<THREE.Mesh> & Partial<THREE.Sprite>;
        // three.js 的所有 Sprite 共用一个模块级几何体，dispose 它会波及场景之外的精灵
        if (!(obj as THREE.Sprite).isSprite) mesh.geometry?.dispose();
        const material = mesh.material;
        for (const m of Array.isArray(material) ? material : material ? [material] : []) {
          // 地面颗粒纹理是模块级共享的，放过它 —— 释放后下一次发射会引用死纹理
          const map = (m as THREE.MeshBasicMaterial).map;
          if (map && map !== groundTex) map.dispose();
          m.dispose();
        }
      });
    }
    disposables.length = 0;
    trails.length = 0;
    markers.clear();
    stackMesh = boosterMesh = upperMesh = null;
    payloadMesh = plume = boosterPlume = upperPlume = null;
    fairingMesh = null;
    fairingJettisonTime = Infinity;
  }

  const track = <T extends THREE.Object3D>(obj: T, parent: THREE.Object3D): T => {
    parent.add(obj);
    disposables.push(obj);
    return obj;
  };

  function makePlume(radius: number, maxThrust: number): THREE.Mesh {
    const mesh = new THREE.Mesh(
      new THREE.ConeGeometry(radius * 0.9, radius * 8, 16, 1, true),
      new THREE.MeshBasicMaterial({
        color: 0xffb066, transparent: true, opacity: 0.65,
        blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      }),
    );
    mesh.rotation.x = Math.PI; // 锥尖朝下（沿箭体 −Y）
    // 画在云层（renderOrder 1）之后：两者都不写深度，按序混合 ——
    // 否则再入点火的尾焰会被几十公里外的云斑"盖住"
    mesh.renderOrder = 2;
    mesh.userData.radius = radius;
    mesh.userData.maxThrust = maxThrust;
    return mesh;
  }

  function load(next: MissionSolution) {
    clearScene();
    sol = next;
    needsReframe = true;
    lastFocusKey = '';
    camGlide = null;
    lastMissionT = NaN;
    const v = next.vehicle;

    rebuildTerrain([
      next.launchSiteEcef, next.padS1Ecef,
      ...(next.padS2Ecef ? [next.padS2Ecef] : []),
    ]);

    // 太阳按发射场摆成"当地上午"：偏东、仰角约 40°。
    // 拍脑袋的固定方向会让发射场落在夜面 —— 整颗地球在画面里就是一团黑，
    // 拉远后看起来像"地面消失了"。放在上午是因为天空随任务推进往西转
    //（77 分钟约 19°），从上午出发只会转向正午，发射场全程都在昼面。
    {
      const { east, north, up } = enuFrame(next.launchSiteEcef);
      const dir = toVec(up).multiplyScalar(0.64)
        .addScaledVector(toVec(east), 0.68)
        .addScaledVector(toVec(north), -0.35)
        .normalize();
      sun.position.copy(dir.multiplyScalar(EARTH_RADIUS * 12));
      hemi.position.copy(toVec(up));
    }

    // 地面设施。补片是海是陆由**任务语义**定：发射场建在陆地上，
    // 海上平台（ASDS）的着陆场当然在海上 —— 程序化地形只是背景，不裁决属地。
    // 落在已有补片覆盖范围内的场坪不再重复铺 —— 返场时两场只隔几百米。
    const apronCenters: Vec3[] = [];
    const padAt = (site: Vec3, radius: number, color: number, ground: 'land' | 'ocean') => {
      const covered = apronCenters.some((c) =>
        Math.hypot(c[0] - site[0], c[1] - site[1], c[2] - site[2]) < GROUND_APRON_RADIUS * 0.6);
      if (!covered) apronCenters.push(site);
      const pad = track(buildPad(radius, color, covered ? 'none' : ground), world);
      placeOnSurface(pad, site);
    };
    padAt(next.launchSiteEcef, LAUNCH_COMPLEX_RADIUS, 0x9aa6b8, 'land');
    padAt(next.padS1Ecef, v.guidance.padRadius, COLOR_BOOSTER,
      isRTLS(v.guidance) ? 'land' : 'ocean');
    if (next.padS2Ecef) {
      padAt(next.padS2Ecef, v.guidance.padRadius, COLOR_VEHICLE,
        isOceanAt(next.padS2Ecef) ? 'ocean' : 'land');
    }

    // 飞行体
    // 整流罩质量为 0 时相位机根本不会发抛罩事件，模型上也就不该长这个锥头
    const withFairing = v.fairingMass > 0;
    stackMesh = track(new THREE.Group(), world);
    stackMesh.add(buildStage1(v));
    const upperOnStack = buildStage2(v, withFairing);
    upperOnStack.position.y = v.stage1.height;
    stackMesh.add(upperOnStack);
    const s1FullThrust = thrustAt(v.stage1, 0);
    plume = makePlume(v.stage1.diameter / 2, s1FullThrust);
    stackMesh.add(plume);

    boosterMesh = track(buildStage1(v), world);
    boosterPlume = makePlume(v.stage1.diameter / 2, s1FullThrust);
    boosterMesh.add(boosterPlume);

    upperMesh = track(buildStage2(v, withFairing), world);
    upperPlume = makePlume(v.stage2.diameter / 2, thrustAt(v.stage2, 0));
    upperMesh.add(upperPlume);
    fairingMesh = upperMesh.getObjectByName('fairing') ?? null;
    fairingJettisonTime = next.fairingJettisonTime;

    // 荷载的可见尺寸取自仿真里给它的迎风面积，两边说的是同一个东西
    payloadMesh = track(buildPayload(), world);

    focusSizes = {
      stack: v.totalHeight,
      booster: v.stage1.height,
      upper: v.stage2.height + (v.fairingMass > 0 ? v.fairingHeight : 0),
      payload: Math.sqrt(PAYLOAD_DRAG_AREA) * 3,
    };

    for (const [key, color] of [
      ['stack', COLOR_VEHICLE], ['booster', COLOR_BOOSTER],
      ['upper', COLOR_VEHICLE], ['payload', COLOR_PAYLOAD],
    ] as const) {
      markers.set(key, track(marker(color), world));
    }

    for (const [t, color] of [
      [next.stack, COLOR_VEHICLE], [next.upper, COLOR_VEHICLE],
      [next.booster, COLOR_BOOSTER], [next.payload, COLOR_PAYLOAD],
    ] as const) {
      if (t.times.length < 2) continue;
      const trail = buildTrail(t, color, next.omega);
      track(trail.line, world);
      trails.push(trail);
    }

    // 「最远能拉多远」按一级回收弹道的实际尺度来定：从分离点到着陆场的直线距离，
    // 于是拉到底恰好能把整条回收航段收进画面，而不是一个拍脑袋的常数。
    const bt = next.booster;
    let extent = FOLLOW_MIN_MAX_DISTANCE;
    if (bt.times.length > 1) {
      const a = rotateZ(bt.frames[0].pos, -next.omega * bt.times[0]);
      const b = rotateZ(
        bt.frames[bt.times.length - 1].pos, -next.omega * bt.times[bt.times.length - 1],
      );
      extent = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * 1.6;
    }
    recoveryExtent = Math.min(
      FOLLOW_MAX_DISTANCE_CAP, Math.max(FOLLOW_MIN_MAX_DISTANCE, extent),
    );

    resize();
  }

  /** 模型局部的箭体轴向，复用避免每帧为四个飞行体各新建一个矢量。 */
  const MODEL_AXIS = new THREE.Vector3(0, 1, 0);
  const targetQuat = new THREE.Quaternion();

  /** 惯性系矢量 → 地固系。位置与姿态都要转，否则箭体会绕着自己的轴慢慢歪掉。 */
  const toWorld = (v: Vec3, t: number): Vec3 => rotateZ(v, -(sol?.omega ?? 0) * t);

  /**
   * 让模型的 +Y 轴转向推力方向（即箭体轴向）。
   * alpha 是本帧的收敛比例（1 = 直接摆到位）—— 姿态指令是阶跃的，
   * 箭体本身不是，低通之后掉头与扶正都是转过去的，不再瞬变。
   */
  function orient(obj: THREE.Object3D, dir: Vec3, pos: THREE.Vector3, alpha: number) {
    const axis = toVec(dir);
    if (axis.lengthSq() < 1e-9) axis.copy(pos).normalize();
    targetQuat.setFromUnitVectors(MODEL_AXIS, axis.normalize());
    if (alpha >= 1) obj.quaternion.copy(targetQuat);
    else obj.quaternion.slerp(targetQuat, alpha);
  }

  /**
   * 摆放一个飞行体（含标记点与尾焰）。
   * holdAtEnd：轨迹结束后停在最后一帧（sampleHeld）—— 着陆的一级要一直
   * 立在场坪上，而不是在触地那一刻凭空消失。stack 不停帧：它分裂成了两截。
   */
  interface PlaceOptions {
    alpha: number;
    plume?: THREE.Mesh | null;
    /** 轨迹结束后停在最后一帧（sampleHeld）—— 着陆的一级要一直立在场坪上 */
    hold?: boolean;
    /**
     * 首次出现时从谁那里继承姿态。分离后一级的姿态指令直接就是逆航向
     * （与整箭差 180°），不继承的话它会以掉转好的头凭空出现。
     */
    inheritFrom?: THREE.Object3D | null;
  }

  function place(
    mesh: THREE.Object3D | null, key: string, t: number, source: Track, o: PlaceOptions,
  ): void {
    const spriteMarker = markers.get(key);
    if (!mesh) return;
    let s: { f: BodyFrame; tf: number; held: boolean } | null;
    if (o.hold) s = sampleHeld(source, t);
    else {
      const f = sampleActive(source, t);
      s = f && { f, tf: t, held: false };
    }
    mesh.visible = s !== null;
    if (spriteMarker) spriteMarker.visible = s !== null;
    if (!s) {
      // 消失（含倒带）后再出现按首现处理。everPosed 不清 —— mesh 上
      // 留着消失前的姿态，分离后新出现的那截还要从它这里继承。
      mesh.userData.hadPose = false;
      return;
    }

    // 停帧后整套位姿都不再变化，摆一次就够了
    if (s.held && mesh.userData.heldTf === s.tf) return;
    mesh.userData.heldTf = s.held ? s.tf : undefined;

    // 首现：能继承前驱姿态就从那里转过来，否则直接摆到位。
    // 注意分离那一帧 stack 先被处理、hadPose 已清 —— 判断继承要用
    // everPosed（曾经摆过、四元数仍在），否则一级会瞬间翻成逆航向出现。
    // 停帧 snap 与最后活跃帧连续，不产生跳变。
    let alpha = s.held ? 1 : o.alpha;
    if (!mesh.userData.hadPose) {
      if (!s.held && o.inheritFrom?.userData.everPosed) {
        mesh.quaternion.copy(o.inheritFrom.quaternion);
      } else alpha = 1;
      mesh.userData.hadPose = true;
    }
    mesh.userData.everPosed = true;

    const p = toWorld(s.f.pos, s.tf);
    mesh.position.set(p[0], p[1], p[2]);
    orient(mesh, toWorld(s.f.dir, s.tf), mesh.position, alpha);
    spriteMarker?.position.copy(mesh.position);
    if (o.plume) {
      // 尾焰长度要按**实际推力**画，而不是油门开度：上升段点 9 台、再入点 3 台、
      // 着陆只点 1 台，三者油门都可能是 1.0，但推力差着九倍。停帧后一律熄灭。
      const maxThrust = o.plume.userData.maxThrust as number;
      const frac = s.held ? 0
        : maxThrust > 0 ? Math.min(1, s.f.thrust / maxThrust) : s.f.throttle;
      o.plume.visible = frac > 0.01;
      const scale = 0.35 + frac * 1.3;
      const radius = o.plume.userData.radius as number;
      o.plume.scale.set(1, scale, 1);
      o.plume.position.y = -radius * 4 * scale;
      (o.plume.material as THREE.MeshBasicMaterial).opacity = 0.28 + frac * 0.55;
    }
  }

  /**
   * 跟随对象。每个视角都是"同一个东西的完整故事"：
   *  · 一级：分离前看整枚火箭，分离后看返场的那一级；
   *  · 二级：分离前看整枚火箭，分离后看上面级；
   *  · 荷载：部署前看它当时坐在哪（整箭 → 上面级），部署后看荷载本身。
   *
   * 两条规则保证"全程不丢"：
   *  · 中途换乘的目标（stack）只在其轨迹**活跃时**跟随（live）—— 它结束
   *    就该切走，否则镜头会永远钉在分离点上；
   *  · 终点目标轨迹结束后**停在最后一帧**（held，见 sampleHeld）。
   * 上升段中途失败时目标轨迹可能从未出现，一律兜底到 stack 的停帧。
   */
  interface Focus { key: string; f: BodyFrame; size: number; tf: number }
  /** 各跟随目标的画面尺寸 [m]，load() 时按当次构型算好。 */
  let focusSizes: Record<string, number> = {};
  const live = (key: string, tr: Track, t: number): Focus | null => {
    const f = sampleActive(tr, t);
    return f && { key, f, size: focusSizes[key], tf: t };
  };
  const held = (key: string, tr: Track, t: number): Focus | null => {
    const s = sampleHeld(tr, t);
    return s && { key, f: s.f, size: focusSizes[key], tf: s.tf };
  };
  function followed(t: number): Focus | null {
    if (!sol) return null;
    if (target === 'booster' || target === 'upper') {
      const tr = target === 'booster' ? sol.booster : sol.upper;
      return live('stack', sol.stack, t) ?? held(target, tr, t)
        ?? held('stack', sol.stack, t);
    }
    return held('payload', sol.payload, t) ?? live('upper', sol.upper, t)
      ?? live('stack', sol.stack, t) ?? held('upper', sol.upper, t)
      ?? held('stack', sol.stack, t);
  }

  /**
   * 默认构图：**水平侧视**，以目标为中心。
   *
   *  · 视线水平 —— 画面里"上"就是天，火箭起飞是向上走的，不是被俯视着看它变小；
   *  · 机位在目标正南方，正南看向正北时东在画面右侧，
   *    于是自西向东加速就是向右上方飞；
   *  · 距离按"目标要占多少画面"反算，所以不管看的是 42 m 的一级还是 3 m 的卫星，
   *    观感都一样大。机位高度有下限，不会钻到地底下去。
   */
  function frameShot(
    f: BodyFrame, t: number, size: number,
  ): { eye: THREE.Vector3; look: THREE.Vector3 } {
    const p = toWorld(f.pos, t);
    const { north, up } = enuFrame(p);
    // 箭体的原点在尾部，看的是它的中段
    const look = toVec(p).addScaledVector(toVec(up), size * 0.45);
    const dist = size / (DEFAULT_SCREEN_FRACTION * FRAME_HEIGHT_PER_DISTANCE);
    const eye = look.clone().addScaledVector(toVec(north), -dist);

    const eyeAlt = altitudeOf([eye.x, eye.y, eye.z]);
    if (eyeAlt < MIN_EYE_ALT) eye.addScaledVector(toVec(up), MIN_EYE_ALT - eyeAlt);
    return { eye, look };
  }

  /**
   * 全局视角：自南向北俯看地球。
   * 机位摆在发射场天顶方向偏南 GLOBE_TILT 处、相机上方向取当地天顶 ——
   * 这样"右"恰好是正东（north × up = east），火箭自西向东入轨就是向右上方飞。
   */
  function globeShot(): { eye: THREE.Vector3; look: THREE.Vector3; up: THREE.Vector3 } {
    const site = sol!.launchSiteEcef;
    const { north, up } = enuFrame(site);
    const dir = toVec(up).multiplyScalar(Math.cos(GLOBE_TILT))
      .addScaledVector(toVec(north), -Math.sin(GLOBE_TILT))
      .normalize();
    return {
      eye: dir.multiplyScalar(EARTH_RADIUS * GLOBE_DISTANCE),
      look: new THREE.Vector3(0, 0, 0),
      up: toVec(up),
    };
  }

  /** 换目标时的镜头滑移：从按下那一刻的机位缓动到新目标的构图。 */
  let camGlide: { eye: THREE.Vector3; look: THREE.Vector3; start: number } | null = null;
  /** 当前目标的默认构图，update 每帧写入 —— 暂停时滑移仍要有终点可去 */
  const shotNow = { eye: new THREE.Vector3(), look: new THREE.Vector3() };
  /** 上一次 update 的任务时刻，用于姿态低通的步长 */
  let lastMissionT = NaN;

  /** 开始拖动即中断滑移，镜头立刻交还给用户 */
  canvas.addEventListener('pointerdown', () => { camGlide = null; });

  /**
   * OrbitControls 在**构造时**把 camera.up 拍成轨道极轴（内部 _quat），之后不再看它。
   * 我们的 up 是当地天顶，与默认的 +Y 几乎垂直 —— 不同步的话极轴留在世界 Y 上，
   * 左右拖动变成上下转、上下拖动变成左右转。每次改 up 都要把 _quat 重算一遍。
   * （官方控件无公开 API，字段名与 three 版本耦合；字段不在时静默跳过，退化为旧行为。）
   */
  const WORLD_Y = new THREE.Vector3(0, 1, 0);
  function syncOrbitAxis() {
    const c = controls as unknown as { _quat?: THREE.Quaternion; _quatInverse?: THREE.Quaternion };
    if (!c._quat || !c._quatInverse) return;
    c._quat.setFromUnitVectors(camera.up, WORLD_Y);
    c._quatInverse.copy(c._quat).invert();
  }

  /** 切换跟随目标：首次直接就位，其后从当前机位滑过去。 */
  function retarget(eyeUp: THREE.Vector3) {
    camera.up.copy(eyeUp);
    syncOrbitAxis();
    if (lastFocusKey === '') {
      camera.position.copy(shotNow.eye);
      controls.target.copy(shotNow.look);
      camGlide = null;
    } else {
      camGlide = {
        eye: camera.position.clone(), look: controls.target.clone(),
        start: performance.now(),
      };
    }
    needsReframe = false;
  }

  function update(t: number) {
    if (!sol) return;

    // 地固系渲染：地面不动，星空按 −ω·t 转 —— 站在地上看到的就是这样
    skyGroup.rotation.z = -sol.omega * t;

    // 姿态低通的本帧收敛比例。快进与拖动大跳直接摆到位
    const dt = Math.abs(t - lastMissionT);
    lastMissionT = t;
    const attitudeAlpha = !Number.isFinite(dt) || dt > ATTITUDE_SNAP_SECONDS
      ? 1 : 1 - Math.exp(-dt / ATTITUDE_TAU);

    place(stackMesh, 'stack', t, sol.stack, { alpha: attitudeAlpha, plume });
    place(boosterMesh, 'booster', t, sol.booster, {
      alpha: attitudeAlpha, plume: boosterPlume, hold: true, inheritFrom: stackMesh,
    });
    place(upperMesh, 'upper', t, sol.upper, {
      alpha: attitudeAlpha, plume: upperPlume, hold: true, inheritFrom: stackMesh,
    });
    place(payloadMesh, 'payload', t, sol.payload, {
      alpha: attitudeAlpha, hold: true, inheritFrom: upperMesh,
    });
    if (fairingMesh) fairingMesh.visible = t < fairingJettisonTime;

    for (const trail of trails) {
      const count = countUpTo(trail.times, t);
      trail.line.geometry.setDrawRange(0, count);
      trail.line.visible = count > 1;
    }

    const chosen = target === 'globe' ? null : followed(t);
    if (chosen) {
      const shot = frameShot(chosen.f, chosen.tf, chosen.size);
      shotNow.eye.copy(shot.eye);
      shotNow.look.copy(shot.look);
      // 最近拉到目标占半个画面；最远拉到能把一级回收的整条弹道装进画面
      controls.minDistance = chosen.size
        / (NEAREST_SCREEN_FRACTION * FRAME_HEIGHT_PER_DISTANCE);
      controls.maxDistance = recoveryExtent;
      if (needsReframe || chosen.key !== lastFocusKey) {
        // 本帧 retarget：snap 已就位、glide 由 redraw 推进 ——
        // 都不能再走下面的 offset 跟随，它会用上一个目标的 prevLook
        // 算出一根横跨半个地球的偏移，把机位甩到距离钳制的最远端。
        retarget(toVec(enuFrame(toWorld(chosen.f.pos, chosen.tf)).up));
        lastFocusKey = chosen.key;
      } else if (!camGlide) {
        // 跟随时保留用户选定的方位与距离，只把镜头平移到新的目标上
        const offset = camera.position.clone().sub(prevLook);
        controls.target.copy(shot.look);
        camera.position.copy(shot.look).add(offset);
      }
      prevLook.copy(shot.look);
    } else {
      const shot = globeShot();
      shotNow.eye.copy(shot.eye);
      shotNow.look.copy(shot.look);
      controls.minDistance = EARTH_RADIUS * 1.15;
      controls.maxDistance = EARTH_RADIUS * 30;
      if (needsReframe || lastFocusKey !== 'globe') {
        retarget(shot.up);
        lastFocusKey = 'globe';
      }
      if (!camGlide) controls.target.copy(shot.look);
      prevLook.copy(shot.look);
    }

    redraw();
  }

  /** 只推进相机阻尼（与进行中的镜头滑移）并出一帧，不重算任何飞行体状态。 */
  function redraw() {
    if (camGlide) {
      const k = Math.min(1, (performance.now() - camGlide.start) / CAM_GLIDE_MS);
      const ease = 1 - (1 - k) ** 3;
      camera.position.lerpVectors(camGlide.eye, shotNow.eye, ease);
      controls.target.lerpVectors(camGlide.look, shotNow.look, ease);
      if (k >= 1) camGlide = null;
    }
    controls.update();
    // 机位降到云层高度附近时把云淡出 —— 单面的云壳被穿越的那一帧会整片消失
    const camAlt = altitudeOf([camera.position.x, camera.position.y, camera.position.z]);
    (cloudMesh.material as THREE.MeshLambertMaterial).opacity = Math.min(1, Math.max(0,
      (camAlt - CLOUD_FADE_BOTTOM) / (CLOUD_FADE_TOP - CLOUD_FADE_BOTTOM)));
    renderer.render(scene, camera);
  }

  function resize() {
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  return {
    load,
    update,
    redraw,
    /** 点视角按钮即恢复该视角的默认构图 —— 用户转乱了随时能一键归位。 */
    setTarget(next) {
      target = next;
      needsReframe = true;
    },
    /** 当前机位距离占可用区间的比例（0=最近，1=最远），供缩放条回读。 */
    zoomFraction() {
      const d = camera.position.distanceTo(controls.target);
      const lo = Math.max(1, controls.minDistance);
      const hi = Math.max(lo * 1.001, controls.maxDistance);
      return Math.min(1, Math.max(0, Math.log(d / lo) / Math.log(hi / lo)));
    },
    /** 缩放条驱动：按对数插值设定机位距离，方位保持不变。 */
    setZoomFraction(f) {
      camGlide = null;   // 用户动缩放条即接管镜头，滑移中断
      const lo = Math.max(1, controls.minDistance);
      const hi = Math.max(lo * 1.001, controls.maxDistance);
      const d = lo * (hi / lo) ** Math.min(1, Math.max(0, f));
      const dir = camera.position.clone().sub(controls.target);
      if (dir.lengthSq() < 1e-12) return;
      camera.position.copy(controls.target).addScaledVector(dir.normalize(), d);
    },
    resize,
    dispose() {
      clearScene();
      controls.dispose();
      renderer.dispose();
    },
  };
}
