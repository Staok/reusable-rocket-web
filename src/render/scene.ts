/**
 * three.js 渲染层。
 *
 * 尺度是这里最棘手的问题：地球半径 6371 km，火箭全长 66 m，相差十万倍。
 * 原版的做法是把火箭放大 500 倍（于是它高 21 km）、着陆场放大 1000 倍
 * （于是半径 100 km，两个场坪完全重叠），"精确着陆"因此失去视觉意义。
 *
 * 这里全部按真实尺度建模，改用两个手段解决可见性：
 *   · 对数深度缓冲，让近处的米级细节和远处的千公里同框而不 z-fighting；
 *   · 每个飞行体额外挂一个屏幕尺寸恒定的标记点，远景下仍然看得见它在哪。
 * 于是"火箭落在 45 m 的场坪里"这件事，凑近看是真的。
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

import { EARTH_RADIUS, G0 } from '../sim/constants';
import { ecefFromLatLon, enuFrame } from '../sim/geo';
import type { Vec3 } from '../sim/vec3';
import { sampleActive, type BodyFrame, type MissionSolution, type Track } from '../sim/mission';
import { PAYLOAD_DRAG_AREA, thrustAt, type Vehicle } from '../sim/vehicle';

const COLOR_VEHICLE = 0x58cdf0;
const COLOR_BOOSTER = 0xff7a2f;
const COLOR_PAYLOAD = 0xd8e24a;

const EARTH_COLOR = 0x14304f;
/**
 * 地球球面的经向分段数（纬向取其一半）。多边形近似的弦中点会低于真实半径，
 * 塌陷量约为 R·(1−cos(π/N))：96 段时是 3.4 km，256 段降到 0.48 km。
 * 再高就不划算了，剩下的近场误差交给场坪补片。
 */
const EARTH_SEGMENTS = 256;
/** 场坪周围地面补片的半径 [m]：切平面在此范围内与球面的偏差不到 0.4 m。 */
const GROUND_APRON_RADIUS = 2000;

/** 发射工位的场坪半径 [m] —— 纯装饰，与物理判定用的着陆场半径无关。 */
const LAUNCH_COMPLEX_RADIUS = 40;
/** 自动跟随时，一级低于这个高度就抢过主视角 [m] */
const BOOSTER_FOCUS_ALT = 140_000;

export type CameraTarget = 'auto' | 'stack' | 'booster' | 'payload' | 'globe';

export interface SceneView {
  load(sol: MissionSolution): void;
  update(t: number): void;
  /** 时间没变时只重绘一帧，用于让相机拖动仍然顺滑 */
  redraw(): void;
  setTarget(target: CameraTarget): void;
  resize(): void;
  dispose(): void;
}

const toVec = (v: Vec3) => new THREE.Vector3(v[0], v[1], v[2]);

/** 由参数生成箭体：改直径、改推进剂量，模型会跟着变 —— 这正是原版缺的那一环。 */
function buildStage1(v: Vehicle): THREE.Group {
  const g = new THREE.Group();
  const r = v.stage1.diameter / 2;
  const h = v.stage1.height;

  const body = new THREE.Mesh(
    new THREE.CylinderGeometry(r, r, h, 28, 1),
    new THREE.MeshStandardMaterial({ color: 0xd6dbe4, metalness: 0.35, roughness: 0.45 }),
  );
  body.position.y = h / 2;
  g.add(body);

  const dark = new THREE.MeshStandardMaterial({ color: 0x2a2f38, metalness: 0.5, roughness: 0.6 });

  // 发动机裙
  const skirt = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.96, r * 1.02, h * 0.045, 24), dark);
  skirt.position.y = h * 0.022;
  g.add(skirt);

  // 栅格舵：四片，靠近顶端
  for (let i = 0; i < 4; i++) {
    const fin = new THREE.Mesh(new THREE.BoxGeometry(r * 0.14, r * 1.1, r * 0.75), dark);
    const a = (i * Math.PI) / 2;
    fin.position.set(Math.cos(a) * r * 1.35, h * 0.9, Math.sin(a) * r * 1.35);
    fin.rotation.y = -a;
    g.add(fin);
  }

  // 着陆腿：四条，收在箭体下部
  for (let i = 0; i < 4; i++) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.07, r * 0.05, h * 0.16, 8), dark);
    const a = (i * Math.PI) / 2 + Math.PI / 4;
    leg.position.set(Math.cos(a) * r * 1.05, h * 0.075, Math.sin(a) * r * 1.05);
    leg.rotation.z = -Math.cos(a) * 0.28;
    leg.rotation.x = Math.sin(a) * 0.28;
    g.add(leg);
  }
  return g;
}

function buildStage2(v: Vehicle, withFairing: boolean): THREE.Group {
  const g = new THREE.Group();
  const r = v.stage2.diameter / 2;
  const h = v.stage2.height;
  const shell = new THREE.MeshStandardMaterial({ color: 0xb9c2d0, metalness: 0.4, roughness: 0.4 });

  const body = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, 24, 1), shell);
  body.position.y = h / 2;
  g.add(body);

  const nozzle = new THREE.Mesh(
    new THREE.CylinderGeometry(r * 0.2, r * 0.42, h * 0.16, 16),
    new THREE.MeshStandardMaterial({ color: 0x35302c, metalness: 0.7, roughness: 0.5 }),
  );
  nozzle.position.y = -h * 0.08;
  g.add(nozzle);

  if (withFairing) {
    const fr = v.fairingDiameter / 2;
    const fh = v.fairingHeight;
    const cone = new THREE.Mesh(
      new THREE.CylinderGeometry(fr * 0.06, fr, fh, 28, 1, true),
      new THREE.MeshStandardMaterial({
        color: 0xe9edf3, metalness: 0.2, roughness: 0.55, side: THREE.DoubleSide,
      }),
    );
    cone.position.y = h + fh / 2;
    cone.name = 'fairing';
    g.add(cone);
  }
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

function buildEarth(): THREE.Group {
  const group = new THREE.Group();

  group.add(new THREE.Mesh(
    new THREE.SphereGeometry(EARTH_RADIUS, EARTH_SEGMENTS, EARTH_SEGMENTS / 2),
    new THREE.MeshStandardMaterial({ color: EARTH_COLOR, roughness: 0.95, metalness: 0.05 }),
  ));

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

/** 场坪：地面补片 + 圆盘 + 外圈 + 指示光柱，按真实半径建模。 */
function buildPad(radius: number, color: number): THREE.Group {
  const g = new THREE.Group();

  // 地球是多边形近似的球：EARTH_SEGMENTS 分段下，弦中点比真实半径低数百米。
  // 而场坪和飞行体都按**精确**半径摆放，于是它们会悬在"地面"上方 ——
  // 分段 96 时实测火箭在着陆那一刻离渲染出的地面 3~5 km，镜头里只剩黑色虚空。
  // 在场坪周围铺一块切平面补片：两公里半径内它与真实球面的偏差不到 0.4 m。
  const apron = new THREE.Mesh(
    new THREE.CircleGeometry(GROUND_APRON_RADIUS, 64),
    new THREE.MeshStandardMaterial({ color: EARTH_COLOR, roughness: 1, side: THREE.DoubleSide }),
  );
  apron.rotation.x = -Math.PI / 2;
  apron.position.y = -0.5;
  g.add(apron);

  const disc = new THREE.Mesh(
    new THREE.CircleGeometry(radius, 48),
    new THREE.MeshStandardMaterial({ color: 0x2a2f38, roughness: 0.9, side: THREE.DoubleSide }),
  );
  disc.rotation.x = -Math.PI / 2;
  g.add(disc);

  const ring = new THREE.Mesh(
    new THREE.RingGeometry(radius * 0.86, radius, 48),
    new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, transparent: true, opacity: 0.9 }),
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.6;
  g.add(ring);

  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(radius * 0.1, radius * 0.1, radius * 40, 8, 1, true),
    new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: 0.12, side: THREE.DoubleSide, depthWrite: false,
    }),
  );
  beam.position.y = radius * 20;
  g.add(beam);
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

/** 预生成整条轨迹的顶点，播放时只调整 drawRange —— 拖时间轴因此是 O(log n)。 */
function buildTrail(track: Track, color: number): { line: THREE.Line; times: Float32Array } {
  const maxPoints = 4000;
  const stride = Math.max(1, Math.ceil(track.times.length / maxPoints));
  const count = Math.ceil(track.times.length / stride);
  const pos = new Float32Array(count * 3);
  const times = new Float32Array(count);
  for (let i = 0, j = 0; i < track.times.length; i += stride, j++) {
    const p = track.frames[i].pos;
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
  });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.setClearColor(0x010206, 1);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(48, 1, 1, EARTH_RADIUS * 400);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.rotateSpeed = 0.55;
  controls.zoomSpeed = 1.1;
  controls.enablePan = false;

  scene.add(new THREE.AmbientLight(0xffffff, 0.34));
  const sun = new THREE.DirectionalLight(0xfff3e0, 2.6);
  sun.position.set(1, 0.42, 0.65).multiplyScalar(EARTH_RADIUS * 12);
  scene.add(sun);

  scene.add(buildStars());

  /** 地固系内容（地面设施）挂在这个组里，按 ω·t 旋转即可与惯性系保持一致。 */
  const earthGroup = new THREE.Group();
  earthGroup.add(buildEarth());
  scene.add(earthGroup);

  const flightGroup = new THREE.Group();
  scene.add(flightGroup);

  /**
   * 切换焦点时给出的默认机位方向 —— 必须按**当地**地平面构造。
   * 用一个固定的惯性系方向会在南半球把相机放到地面以下：实测发射场纬度 −45°
   * 时相机高度是 −6.6 m，−60° 时 −61 m。地球网格是正面渲染的，从内部看会被
   * 背面剔除掉，于是整颗星球凭空消失，观众在地底下看发射。
   */
  const defaultViewDir = (pos: THREE.Vector3): THREE.Vector3 => {
    const { east, north, up } = enuFrame([pos.x, pos.y, pos.z]);
    return new THREE.Vector3()
      .addScaledVector(toVec(east), 0.62)
      .addScaledVector(toVec(north), 0.34)
      .addScaledVector(toVec(up), 0.70)
      .normalize();
  };

  let sol: MissionSolution | null = null;
  let target: CameraTarget = 'auto';
  let userAdjusted = false;
  let lastFocusKey = '';
  /** 全局视角是否已经摆好机位 —— 摆一次就交给用户 */
  let globeFramed = false;

  controls.addEventListener('start', () => { userAdjusted = true; });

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
          (m as THREE.MeshBasicMaterial).map?.dispose();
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
    mesh.userData.radius = radius;
    mesh.userData.maxThrust = maxThrust;
    return mesh;
  }

  function load(next: MissionSolution) {
    clearScene();
    sol = next;
    userAdjusted = false;
    lastFocusKey = '';
    const v = next.vehicle;

    // 地面设施
    const launch = track(buildPad(LAUNCH_COMPLEX_RADIUS, 0x9aa6b8), earthGroup);
    placeOnSurface(launch, next.launchSiteEcef);

    const pad1 = track(buildPad(v.guidance.padRadius, COLOR_BOOSTER), earthGroup);
    placeOnSurface(pad1, next.padS1Ecef);

    if (next.padS2Ecef) {
      const pad2 = track(buildPad(v.guidance.padRadius, COLOR_VEHICLE), earthGroup);
      placeOnSurface(pad2, next.padS2Ecef);
    }

    // 飞行体
    // 整流罩质量为 0 时相位机根本不会发抛罩事件，模型上也就不该长这个锥头
    const withFairing = v.fairingMass > 0;
    stackMesh = track(new THREE.Group(), flightGroup);
    stackMesh.add(buildStage1(v));
    const upperOnStack = buildStage2(v, withFairing);
    upperOnStack.position.y = v.stage1.height;
    stackMesh.add(upperOnStack);
    const s1FullThrust = thrustAt(v.stage1, 0);
    plume = makePlume(v.stage1.diameter / 2, s1FullThrust);
    stackMesh.add(plume);

    boosterMesh = track(buildStage1(v), flightGroup);
    boosterPlume = makePlume(v.stage1.diameter / 2, s1FullThrust);
    boosterMesh.add(boosterPlume);

    upperMesh = track(buildStage2(v, withFairing), flightGroup);
    upperPlume = makePlume(v.stage2.diameter / 2, thrustAt(v.stage2, 0));
    upperMesh.add(upperPlume);
    fairingMesh = upperMesh.getObjectByName('fairing') ?? null;
    fairingJettisonTime = next.fairingJettisonTime;

    // 荷载的可见尺寸取自仿真里给它的迎风面积，两边说的是同一个东西
    const payloadSide = Math.sqrt(PAYLOAD_DRAG_AREA);
    payloadMesh = track(new THREE.Mesh(
      new THREE.BoxGeometry(payloadSide, payloadSide, payloadSide * 1.6),
      new THREE.MeshStandardMaterial({ color: COLOR_PAYLOAD, metalness: 0.6, roughness: 0.35 }),
    ), flightGroup);

    for (const [key, color] of [
      ['stack', COLOR_VEHICLE], ['booster', COLOR_BOOSTER],
      ['upper', COLOR_VEHICLE], ['payload', COLOR_PAYLOAD],
    ] as const) {
      markers.set(key, track(marker(color), flightGroup));
    }

    for (const [t, color] of [
      [next.stack, COLOR_VEHICLE], [next.upper, COLOR_VEHICLE],
      [next.booster, COLOR_BOOSTER], [next.payload, COLOR_PAYLOAD],
    ] as const) {
      if (t.times.length < 2) continue;
      const trail = buildTrail(t, color);
      track(trail.line, flightGroup);
      trails.push(trail);
    }

    resize();
  }

  /** 模型局部的箭体轴向，复用避免每帧为四个飞行体各新建一个矢量。 */
  const MODEL_AXIS = new THREE.Vector3(0, 1, 0);

  /** 让模型的 +Y 轴对齐推力方向（即箭体轴向）。 */
  function orient(obj: THREE.Object3D, f: BodyFrame) {
    const axis = toVec(f.dir);
    if (axis.lengthSq() < 1e-9) axis.copy(toVec(f.pos)).normalize();
    obj.quaternion.setFromUnitVectors(MODEL_AXIS, axis.normalize());
  }

  /** 摆放一个飞行体（含标记点与尾焰）。此刻不存在则整组隐藏。 */
  function place(
    mesh: THREE.Object3D | null, key: string, t: number, source: Track,
    plumeMesh?: THREE.Mesh | null,
  ): void {
    const spriteMarker = markers.get(key);
    if (!mesh) return;
    const f = sampleActive(source, t);
    mesh.visible = f !== null;
    if (spriteMarker) spriteMarker.visible = f !== null;
    if (!f) return;

    mesh.position.set(f.pos[0], f.pos[1], f.pos[2]);
    orient(mesh, f);
    spriteMarker?.position.copy(mesh.position);
    if (plumeMesh) {
      // 尾焰长度要按**实际推力**画，而不是油门开度：上升段点 9 台、再入点 3 台、
      // 着陆只点 1 台，三者油门都可能是 1.0，但推力差着九倍。
      // 帧里记的是过载，乘回质量就得到推力（accelG = 推力/质量/g₀）。
      const maxThrust = plumeMesh.userData.maxThrust as number;
      const frac = maxThrust > 0
        ? Math.min(1, (f.accelG * G0 * f.mass) / maxThrust)
        : f.throttle;
      plumeMesh.visible = frac > 0.01;
      const scale = 0.35 + frac * 1.3;
      const radius = plumeMesh.userData.radius as number;
      plumeMesh.scale.set(1, scale, 1);
      plumeMesh.position.y = -radius * 4 * scale;
      (plumeMesh.material as THREE.MeshBasicMaterial).opacity = 0.28 + frac * 0.55;
    }
  }

  /** 焦点选择：默认跟随"此刻最值得看的东西"。返回 null 表示看全局。 */
  function focusFrame(t: number): { pos: THREE.Vector3; scale: number; key: string } | null {
    if (!sol || target === 'globe') return null;

    /**
     * 轨迹结束之后停在最后一帧，而不是把镜头甩回全球视角。
     * 一级在触地那一刻轨迹就结束了，若此时返回 null，着陆镜头会在落地后
     * 0.1 秒把观众瞬移到一万五千公里外 —— 全片最精彩的一幕正好被切掉。
     */
    const pick = (key: string, tr: Track): { key: string; f: BodyFrame } | null => {
      const f = sampleActive(tr, t);
      if (f) return { key, f };
      const n = tr.times.length;
      return n > 0 && t >= tr.times[n - 1] ? { key, f: tr.frames[n - 1] } : null;
    };
    // 主飞行体：全箭 → 上面级 → 荷载。少了荷载这一环，任务末段（二级轨迹已结束、
    // 荷载还在飞）会退化成全球视角
    const primary = () => pick('stack', sol!.stack)
      ?? pick('upper', sol!.upper) ?? pick('payload', sol!.payload);

    let chosen: { key: string; f: BodyFrame } | null;
    if (target === 'booster') chosen = pick('booster', sol.booster) ?? primary();
    else if (target === 'payload') chosen = pick('payload', sol.payload) ?? primary();
    else if (target === 'stack') chosen = primary();
    else {
      // auto：一级进入回收航段后它才是主角，否则跟着上升的箭
      const booster = pick('booster', sol.booster);
      chosen = booster && booster.f.alt < BOOSTER_FOCUS_ALT ? booster : (primary() ?? booster);
    }
    if (!chosen) return null;

    // 贴近地面时拉近看着陆细节，高空时拉远看弹道。用连续函数而不是分段常数：
    // 后者会在穿越 2 km / 60 km 时让机位距离瞬间跳三倍。
    const alt = Math.max(0, chosen.f.alt);
    const scale = sol.vehicle.totalHeight * (3.5 + 22.5 * Math.min(1, alt / 60_000));
    return { pos: toVec(chosen.f.pos), scale, key: chosen.key };
  }

  function update(t: number) {
    if (!sol) return;

    earthGroup.rotation.z = sol.omega * t;

    place(stackMesh, 'stack', t, sol.stack, plume);
    place(boosterMesh, 'booster', t, sol.booster, boosterPlume);
    place(upperMesh, 'upper', t, sol.upper, upperPlume);
    place(payloadMesh, 'payload', t, sol.payload);
    if (fairingMesh) fairingMesh.visible = t < fairingJettisonTime;

    for (const trail of trails) {
      const count = countUpTo(trail.times, t);
      trail.line.geometry.setDrawRange(0, count);
      trail.line.visible = count > 1;
    }

    const focus = focusFrame(t);
    if (focus) {
      controls.target.copy(focus.pos);
      if (!userAdjusted || focus.key !== lastFocusKey) {
        // 切换焦点时重新给一个合适的机位，之后交给用户
        camera.position.copy(focus.pos).addScaledVector(defaultViewDir(focus.pos), focus.scale);
        userAdjusted = false;
        lastFocusKey = focus.key;
      } else {
        // 跟随时保持用户选定的相对方位与距离。只兜住下限（别钻进模型里），
        // 上限交给 OrbitControls —— 否则用户在着陆段想拉远看看全局，
        // 下一帧就会被拽回箭体旁边，根本拉不开。
        const offset = camera.position.clone().sub(controls.target);
        const wanted = Math.max(offset.length(), focus.scale * 0.12);
        camera.position.copy(focus.pos).addScaledVector(offset.normalize(), wanted);
      }
      controls.minDistance = sol.vehicle.totalHeight * 0.6;
      controls.maxDistance = EARTH_RADIUS * 12;
      globeFramed = false;
    } else {
      controls.target.set(0, 0, 0);
      controls.minDistance = EARTH_RADIUS * 1.15;
      controls.maxDistance = EARTH_RADIUS * 30;
      if (!globeFramed) {
        camera.position.set(1, 0.55, 1).normalize().multiplyScalar(EARTH_RADIUS * 3.4);
        globeFramed = true;
        lastFocusKey = '';
      }
    }

    redraw();
  }

  /** 只推进相机阻尼并出一帧，不重算任何飞行体状态。 */
  function redraw() {
    controls.update();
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
    setTarget(next) {
      target = next;
      userAdjusted = false;
      lastFocusKey = '';
      globeFramed = false;
    },
    resize,
    dispose() {
      clearScene();
      controls.dispose();
      renderer.dispose();
    },
  };
}
