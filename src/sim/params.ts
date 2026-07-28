/**
 * 参数注册表 —— 全站唯一真源。
 *
 * 首页滑块、全参数弹窗、只读摘要、URL 分享编解码、物理内核的默认值，
 * 全部从这张表派生。原 Python 版把可调参数散落在 config.py 常量、auto_config
 * 计算结果和 Qt 面板三处，导致"改了参数但 3D 模型纹丝不动"；一张注册表根除这类漂移。
 */

export type ParamGroup = 'mission' | 'stage1' | 'stage2' | 'guidance';

export interface ChoiceOption {
  value: number;
  label: string;
  hint: string;
}

export interface ParamSpec {
  key: ParamKey;
  label: string;
  unit: string;
  min: number;
  max: number;
  step: number;
  def: number;
  group: ParamGroup;
  /** 出现在首页"主要参数"区 */
  primary?: boolean;
  /** 显示小数位 */
  digits: number;
  hint: string;
  kind?: 'number' | 'toggle' | 'choice';
  options?: ChoiceOption[];
}

/** 一级回收方式的取值 —— 参数表与 isRTLS() 共用，避免裸字面量。 */
export const RECOVERY_RTLS = 0;
export const RECOVERY_ASDS = 1;

export const GROUP_LABELS: Record<ParamGroup, string> = {
  mission: '任务剖面',
  stage1: '一级 · 助推级',
  stage2: '二级 · 上面级',
  guidance: '制导与着陆',
};

const SPECS = [
  // ── 任务剖面 ────────────────────────────────────────────────────────────
  {
    key: 'payloadMass', label: '荷载质量', unit: 'kg', min: 500, max: 30000, step: 100,
    def: 10000, group: 'mission', primary: true, digits: 0,
    hint: '送入目标轨道的有效载荷。它是整个质量金字塔的塔尖 —— 每多一公斤荷载，塔基要多几十公斤推进剂。',
  },
  {
    key: 'targetOrbitAlt', label: '目标轨道高度', unit: 'km', min: 200, max: 1200, step: 10,
    def: 400, group: 'mission', primary: true, digits: 0,
    hint: '圆轨道高度。二级会先把远地点抬到这里，滑行到远地点后再点火圆化。',
  },
  {
    key: 'launchLatitude', label: '发射场纬度', unit: '°', min: -60, max: 60, step: 0.5,
    def: 28.5, group: 'mission', digits: 1,
    hint: '默认为卡纳维拉尔角。纬度越低，地球自转赠送的东向初速越大。',
  },
  {
    key: 'earthRotation', label: '地球自转', unit: '', min: 0, max: 1, step: 1,
    def: 1, group: 'mission', digits: 0, kind: 'toggle',
    hint: '开启后火箭继承发射场牵连速度，着陆场也随地球转动。关掉可以直观看到自转值多少 m/s。',
  },
  {
    key: 'recoveryMode', label: '一级回收方式', unit: '', min: 0, max: 1, step: 1,
    def: RECOVERY_ASDS, group: 'mission', primary: true, digits: 0, kind: 'choice',
    options: [
      { value: RECOVERY_RTLS, label: '返回发射场 (RTLS)', hint: '掉头反推飞回起点，精度最高，但反推要吃掉大量推进剂，运力损失最大。' },
      { value: RECOVERY_ASDS, label: '海上平台 (ASDS)', hint: '顺着弹道继续下降，落在下靶区的驳船上。省推进剂，运力损失小。' },
    ],
    hint: '决定一级是掉头飞回发射场，还是顺势落在下靶区的海上平台。',
  },
  {
    key: 'stage2Recovery', label: '回收二级', unit: '', min: 0, max: 1, step: 1,
    def: 0, group: 'mission', primary: true, digits: 0, kind: 'toggle',
    hint: '现役猎鹰 9 的二级是抛弃的，只有星舰在做轨道级回收。开启后二级会在部署荷载后离轨返回 —— 这是未来构型。',
  },

  // ── 一级 ───────────────────────────────────────────────────────────────
  {
    key: 's1EngineCount', label: '发动机数量', unit: '台', min: 1, max: 9, step: 1,
    def: 9, group: 'stage1', primary: true, digits: 0,
    hint: '并联台数直接决定起飞推力。台数不足会导致推重比小于 1 —— 火箭根本离不开地面。',
  },
  {
    key: 's1PropellantMass', label: '推进剂质量', unit: 't', min: 50, max: 1500, step: 5,
    def: 411, group: 'stage1', digits: 1,
    hint: '一级总推进剂。其中一部分会按下面的比例锁定给回收，上升段用不到。',
  },
  {
    key: 's1RecoveryPropellant', label: '回收推进剂预留', unit: '%', min: 3, max: 40, step: 1,
    def: 15, group: 'stage1', primary: true, digits: 0,
    hint: '上升前就锁定的返场推进剂，一级燃料降到这条线即关机分离。太少回不来；太多则箭体在着陆时依然过重，单台发动机推不住 —— 两头都是失败，中间才是解。海上平台约 13~17%，返回发射场因为要掉头反推，需要 18~20%。',
  },
  {
    key: 's1DryMass', label: '干重', unit: 't', min: 5, max: 120, step: 0.5,
    def: 25.6, group: 'stage1', digits: 1,
    hint: '结构、发动机、着陆腿、栅格舵的总质量。可回收级的干重比一次性级高约 10%。',
  },
  {
    key: 's1ThrustPerEngine', label: '单台海平面推力', unit: 'kN', min: 100, max: 3000, step: 5,
    def: 845, group: 'stage1', digits: 0,
    hint: '默认取梅林 1D 的量级。',
  },
  {
    key: 's1IspSL', label: '海平面比冲', unit: 's', min: 200, max: 340, step: 1,
    def: 282, group: 'stage1', digits: 0,
    hint: '比冲是推进剂的"燃效"。每一秒比冲都会在齐奥尔科夫斯基公式里被指数放大。',
  },
  {
    key: 's1IspVac', label: '真空比冲', unit: 's', min: 220, max: 380, step: 1,
    def: 311, group: 'stage1', digits: 0,
    hint: '出了大气层背压消失，同一台发动机的比冲会上升。',
  },
  {
    key: 's1Diameter', label: '直径', unit: 'm', min: 1.5, max: 10, step: 0.1,
    def: 3.7, group: 'stage1', digits: 1,
    hint: '决定迎风面积与箭体长细比 —— 箭体长度由推进剂体积反算，会实时反映在 3D 模型上。',
  },
  {
    key: 's1DragCd', label: '阻力系数', unit: '', min: 0.2, max: 1.2, step: 0.05,
    def: 0.55, group: 'stage1', digits: 2,
    hint: '零马赫基准值，跨声速时会按马赫数表自动放大。',
  },
  {
    key: 's1ThrottleMin', label: '最小节流', unit: '%', min: 20, max: 100, step: 5,
    def: 40, group: 'stage1', digits: 0,
    hint: '发动机能稳定工作的最低推力。它决定了着陆时能否"悬停杀速"—— 节流下限太高就只能硬着陆。',
  },
  {
    key: 's1LandingEngines', label: '着陆点火台数', unit: '台', min: 1, max: 3, step: 1,
    def: 1, group: 'stage1', digits: 0,
    hint: '着陆时空箭很轻，点太多台会推重比爆表而无法减速到零。猎鹰 9 只点中央一台。',
  },

  // ── 二级 ───────────────────────────────────────────────────────────────
  {
    key: 's2PropellantMass', label: '推进剂质量', unit: 't', min: 10, max: 400, step: 2.5,
    def: 107.5, group: 'stage2', digits: 1,
    hint: '二级推进剂。入轨用不完会剩下，用于离轨或留作余量。',
  },
  {
    key: 's2DryMass', label: '干重', unit: 't', min: 1, max: 40, step: 0.1,
    def: 4.0, group: 'stage2', digits: 1,
    hint: '上面级干重直接压在运力上 —— 它要跟着荷载一起被加速到入轨速度。',
  },
  {
    key: 's2ThrustVac', label: '真空推力', unit: 'kN', min: 50, max: 2000, step: 10,
    def: 934, group: 'stage2', digits: 0,
    hint: '默认取真空版梅林的量级。',
  },
  {
    key: 's2IspVac', label: '真空比冲', unit: 's', min: 250, max: 400, step: 1,
    def: 348, group: 'stage2', digits: 0,
    hint: '大喷管在真空中效率更高，这是上面级比冲高于一级的原因。',
  },
  {
    key: 's2Diameter', label: '直径', unit: 'm', min: 1.5, max: 10, step: 0.1,
    def: 3.7, group: 'stage2', digits: 1,
    hint: '同时决定整流罩尺寸 —— 整流罩直径按此值放大生成。',
  },
  {
    key: 's2DragCd', label: '阻力系数', unit: '', min: 0.2, max: 1.2, step: 0.05,
    def: 0.55, group: 'stage2', digits: 2,
    hint: '仅在二级仍处于大气层内、以及开启二级回收后的再入段起作用。',
  },
  {
    key: 's2ThrottleMin', label: '最小节流', unit: '%', min: 20, max: 100, step: 5,
    def: 40, group: 'stage2', digits: 0,
    hint: '仅在开启二级回收时用于着陆减速。',
  },
  {
    key: 's2RecoveryPropellant', label: '回收推进剂预留', unit: '%', min: 0, max: 40, step: 1,
    def: 14, group: 'stage2', digits: 0,
    hint: '仅在开启二级回收时生效。从轨道返回要先离轨、再耗散近 8 km/s 的动能，代价远高于一级。',
  },
  {
    key: 'fairingMass', label: '整流罩质量', unit: 'kg', min: 0, max: 5000, step: 50,
    def: 1900, group: 'stage2', digits: 0,
    hint: '保护荷载穿越稠密大气，出大气后即抛掉 —— 这是飞行中第一次"甩包袱"。',
  },
  {
    key: 'fairingJettisonAlt', label: '抛罩高度', unit: 'km', min: 60, max: 200, step: 5,
    def: 110, group: 'stage2', digits: 0,
    hint: '抛早了荷载会被气动加热，抛晚了白背质量。',
  },

  // ── 制导与着陆 ─────────────────────────────────────────────────────────
  {
    key: 'verticalRiseAlt', label: '垂直上升高度', unit: 'm', min: 50, max: 3000, step: 50,
    def: 500, group: 'guidance', digits: 0,
    hint: '离塔后先笔直爬升这么高，避免低速时侧向气动力把箭体掰弯。',
  },
  {
    key: 'turnStartAlt', label: '转弯起始高度', unit: 'm', min: 100, max: 5000, step: 50,
    def: 800, group: 'guidance', digits: 0,
    hint: '重力转弯的起点。此后推力方向沿高度平滑地从"朝天"转向"朝东"。',
  },
  {
    key: 'turnEndAlt', label: '转弯结束高度', unit: 'km', min: 40, max: 120, step: 1,
    def: 72, group: 'guidance', digits: 0,
    hint: '到这个高度时推力已完全水平。转弯太早会撞进稠密大气，太晚则重力损失剧增。',
  },
  {
    key: 'turnExponent', label: '转弯剖面指数', unit: '', min: 0.3, max: 1.5, step: 0.05,
    def: 0.75, group: 'guidance', digits: 2,
    hint: '小于 1 表示"先快后慢"地压低弹道。这条曲线的形状决定了重力损失与气动损失如何分配。',
  },
  {
    key: 'maxLandingTilt', label: '着陆推力最大倾角', unit: '°', min: 5, max: 45, step: 1,
    def: 22, group: 'guidance', digits: 0,
    hint: '横向修正再急，推力矢量也不许偏离铅垂线超过这个角度 —— 否则修得了落点却停不住下坠。',
  },
  {
    key: 'touchdownSpeed', label: '允许着地速度', unit: 'm/s', min: 1, max: 15, step: 0.5,
    def: 6, group: 'guidance', digits: 1,
    hint: '着陆腿能吸收的最大冲击速度。超过即判定为硬着陆。',
  },
  {
    key: 'padRadius', label: '着陆场半径', unit: 'm', min: 20, max: 500, step: 5,
    def: 45, group: 'guidance', digits: 0,
    hint: '落点偏出这个圈即判定失败。默认接近真实着陆区的尺度。',
  },
] as const satisfies ReadonlyArray<Omit<ParamSpec, 'key'> & { key: string }>;

export type ParamKey = (typeof SPECS)[number]['key'];
export type Params = Record<ParamKey, number>;

export const PARAM_SPECS: readonly ParamSpec[] = SPECS as unknown as readonly ParamSpec[];

export const PARAM_BY_KEY: Readonly<Record<ParamKey, ParamSpec>> = Object.fromEntries(
  PARAM_SPECS.map((s) => [s.key, s]),
) as Record<ParamKey, ParamSpec>;

export const PRIMARY_PARAMS: readonly ParamSpec[] = PARAM_SPECS.filter((s) => s.primary);

/** 一份全新的默认参数。 */
export function defaultParams(): Params {
  const out = {} as Params;
  for (const s of PARAM_SPECS) out[s.key] = s.def;
  return out;
}

/** 把某个参数钳制到合法区间并对齐到步长。 */
export function clampParam(key: ParamKey, value: number): number {
  const s = PARAM_BY_KEY[key];
  if (!Number.isFinite(value)) return s.def;
  const clamped = Math.max(s.min, Math.min(s.max, value));
  const snapped = Math.round((clamped - s.min) / s.step) * s.step + s.min;
  // 步长对齐可能因浮点误差微微越界，再钳一次
  return Math.max(s.min, Math.min(s.max, Number(snapped.toFixed(6))));
}

/** 校验并补全一份可能残缺的参数对象（用于 URL 还原）。 */
export function sanitizeParams(raw: Partial<Record<string, number>>): Params {
  const out = defaultParams();
  for (const s of PARAM_SPECS) {
    const v = raw[s.key];
    if (typeof v === 'number') out[s.key] = clampParam(s.key, v);
  }
  return out;
}

/** 格式化一个参数值用于显示（含单位）。 */
export function formatParam(key: ParamKey, value: number): string {
  const s = PARAM_BY_KEY[key];
  if (s.kind === 'toggle') return value >= 0.5 ? '开启' : '关闭';
  if (s.kind === 'choice') {
    return s.options?.find((o) => o.value === value)?.label ?? String(value);
  }
  const num = value.toFixed(s.digits);
  return s.unit ? `${num} ${s.unit}` : num;
}
