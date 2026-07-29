/**
 * 参数注册表 —— 全站唯一真源。
 *
 * 首页滑块、全参数弹窗、只读摘要、URL 分享编解码、物理内核的默认值，
 * 全部从这张表派生。加一个参数只需在这里加一行。
 *
 * **默认值的出处**：整套默认构型对标猎鹰 9 号 Block 5 / Full Thrust，
 * 每一项都在 `source` 字段里注明来源，并在全参数弹窗里直接显示给用户。
 * 凡是无法引用公开数据、只能靠工程估计的量（阻力系数、回收预留比例），
 * 一律如实标注为「本模型标定值」，绝不冒充实测数据。
 *
 * 引用缩写：
 *   [F9]  Wikipedia《Falcon 9 Full Thrust》规格表（与 SpaceX 官方发布一致）
 *   [M1D] Wikipedia《Merlin (rocket engine family)》
 *   [模型] 本模拟为使定性行为正确而标定的值，无公开实测对应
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
  /**
   * 默认值的出处，显示在全参数弹窗里 —— 让每个数字都可追溯。
   * 必填：`as const satisfies` 会把这条规矩钉在类型上，加新参数时忘不掉。
   */
  source: string;
  kind?: 'number' | 'toggle' | 'choice';
  options?: ChoiceOption[];
  /**
   * 锁定原因。设置后参数被钉在默认值：clampParam 一律返回 def
   * （拦下 URL、弹窗、滑块所有写入路径），控件渲染成不可点并显示这句话。
   */
  locked?: string;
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
    source: '猎鹰 9 可回收构型的 LEO 运力上限为 18.5 t、一次性构型 22.8 t [F9]；默认 10 t 是典型商业任务量级。',
  },
  {
    key: 'targetOrbitAlt', label: '目标轨道高度', unit: 'km', min: 200, max: 1200, step: 10,
    def: 400, group: 'mission', primary: true, digits: 0,
    hint: '圆轨道高度。二级会先把远地点抬到这里，滑行到远地点后再点火圆化。',
    source: '400 km 是国际空间站与星链一期的轨道高度量级。',
  },
  {
    key: 'launchLatitude', label: '发射场纬度', unit: '°', min: -60, max: 60, step: 0.5,
    def: 28.5, group: 'mission', digits: 1,
    hint: '默认为卡纳维拉尔角。纬度越低，地球自转赠送的东向初速越大。',
    source: '卡纳维拉尔角 SLC-40 位于北纬 28.56°，肯尼迪航天中心 LC-39A 位于 28.61°。',
  },
  {
    key: 'earthRotation', label: '地球自转', unit: '', min: 0, max: 1, step: 1,
    def: 1, group: 'mission', digits: 0, kind: 'toggle',
    hint: '开启后火箭继承发射场牵连速度，着陆场也随地球转动。关掉可以直观看到自转值多少 m/s。',
    source: '地球自转角速度 7.292115×10⁻⁵ rad/s [WGS-84]，赤道牵连速度 465 m/s，卡纳维拉尔角约 409 m/s。',
  },
  {
    key: 'recoveryMode', label: '一级回收方式', unit: '', min: 0, max: 1, step: 1,
    def: RECOVERY_ASDS, group: 'mission', primary: true, digits: 0, kind: 'choice',
    options: [
      { value: RECOVERY_RTLS, label: '返回发射场 (RTLS)', hint: '掉头反推飞回起点，精度最高，但反推要吃掉大量推进剂，运力损失最大。' },
      { value: RECOVERY_ASDS, label: '海上平台 (ASDS)', hint: '顺着弹道继续下降，落在下靶区的驳船上。省推进剂，运力损失小。' },
    ],
    hint: '决定一级是掉头飞回发射场，还是顺势落在下靶区的海上平台。',
    source: '两种模式都是猎鹰 9 的实际作业方式：RTLS 落在着陆区 LZ-1，ASDS 落在无人驾驶回收船上。',
  },
  {
    key: 'stage2Recovery', label: '回收二级', unit: '', min: 0, max: 1, step: 1,
    def: 0, group: 'mission', primary: true, digits: 0, kind: 'toggle',
    hint: '现役猎鹰 9 的二级是抛弃的，只有星舰在做轨道级回收。从轨道返回要耗散'
      + '近 8 km/s 的动能，本模型的制导方案对这一构型尚无可行解，先锁定不开放。',
    source: '[模型] 无现役对应构型。当前离轨-再入-着陆制导在全参数扫描下无一成功，'
      + '与其提供一个必然失败的开关，不如明说 —— 待单独一轮制导工作后解锁。',
    locked: '二级回收暂未开放：当前制导方案对轨道级返回尚无可行解',
  },

  // ── 一级 ───────────────────────────────────────────────────────────────
  {
    key: 's1EngineCount', label: '发动机数量', unit: '台', min: 1, max: 9, step: 1,
    def: 9, group: 'stage1', primary: true, digits: 0,
    hint: '并联台数直接决定起飞推力。台数不足会导致推重比小于 1 —— 火箭根本离不开地面。',
    source: '猎鹰 9 一级为 9 台梅林 1D 并联，海平面合计 7 607 kN [F9]。',
  },
  {
    key: 's1PropellantMass', label: '推进剂质量', unit: 't', min: 50, max: 1500, step: 5,
    def: 411, group: 'stage1', digits: 1,
    hint: '一级总推进剂。其中一部分会按下面的比例锁定给回收，上升段用不到。',
    source: '一级贮箱容量：液氧 287.4 t + 煤油 123.5 t = 410.9 t [F9]。',
  },
  {
    key: 's1RecoveryPropellant', label: '回收推进剂预留', unit: '%', min: 3, max: 40, step: 1,
    def: 15, group: 'stage1', primary: true, digits: 0,
    hint: '上升前就锁定的返场推进剂，一级燃料降到这条线即关机分离。太少回不来；太多则箭体在着陆时依然过重，单台发动机推不住 —— 两头都是失败，中间才是解。本模型下海上平台约 9~19%，返回发射场因为要掉头反推，需要 17~23%。',
    source: '[模型] 本模拟不建模栅格舵气动操纵，横向修正全部由发动机承担，因此预留比例明显高于真实猎鹰 9。趋势正确，绝对值偏保守。',
  },
  {
    key: 's1DryMass', label: '干重', unit: 't', min: 5, max: 120, step: 0.5,
    def: 22.2, group: 'stage1', digits: 1,
    hint: '结构、发动机、着陆腿、栅格舵的总质量。它是回收的最大对手 —— 每一次飞行都要把它加速上去，再减速下来。',
    source: '一级起飞质量 433.1 t 减去推进剂 410.9 t，得干重 22.2 t [F9]。',
  },
  {
    key: 's1ThrustPerEngine', label: '单台海平面推力', unit: 'kN', min: 100, max: 3000, step: 5,
    def: 845, group: 'stage1', digits: 0,
    hint: '真空推力不单独设参数 —— 质量流量固定时推力与比冲成正比，由下面两个比冲自动推出，保证物理自洽。',
    source: '梅林 1D 海平面推力 845 kN [M1D]。',
  },
  {
    key: 's1IspSL', label: '海平面比冲', unit: 's', min: 200, max: 340, step: 1,
    def: 282, group: 'stage1', digits: 0,
    hint: '比冲是推进剂的"燃效"，单位是秒。每一秒比冲都会在齐奥尔科夫斯基公式里被指数放大。',
    source: '梅林 1D 海平面比冲 282 s [M1D]。',
  },
  {
    key: 's1IspVac', label: '真空比冲', unit: 's', min: 220, max: 380, step: 1,
    def: 311, group: 'stage1', digits: 0,
    hint: '出了大气层背压消失，同一台发动机的比冲会上升约 10%。',
    source: '梅林 1D 真空比冲 311 s [M1D]。',
  },
  {
    key: 's1Diameter', label: '直径', unit: 'm', min: 1.5, max: 10, step: 0.1,
    def: 3.7, group: 'stage1', digits: 1,
    hint: '决定迎风面积与箭体长细比 —— 箭体长度由推进剂体积反算，会实时反映在 3D 模型上。',
    source: '猎鹰 9 箭体直径 3.7 m，受公路运输限界约束 [F9]。',
  },
  {
    key: 's1DragCd', label: '阻力系数', unit: '', min: 0.2, max: 1.2, step: 0.05,
    def: 0.55, group: 'stage1', digits: 2,
    hint: '零马赫基准值，跨声速时会按马赫数表自动放大约 2.4 倍。',
    source: '[模型] 细长旋成体的典型量级。真实值随姿态、栅格舵与羽流干扰变化，无公开实测数据。',
  },
  {
    key: 's1ThrottleMin', label: '最小节流', unit: '%', min: 20, max: 100, step: 5,
    def: 40, group: 'stage1', digits: 0,
    hint: '发动机能稳定工作的最低推力。它决定了着陆时能否"悬停杀速"—— 节流下限太高就只能硬着陆。',
    source: '梅林 1D 可节流至额定推力的 40% [M1D]。',
  },
  {
    key: 's1EntryEngines', label: '再入点火台数', unit: '台', min: 1, max: 9, step: 1,
    def: 3, group: 'stage1', digits: 0,
    hint: '再入稠密大气前逆行点火"放血"，让箭体不至于被烧毁。点得越多这一脚刹车越短促，但每一秒都很贵 —— 9 台满油门每秒要烧掉 2.5 t 推进剂。',
    source: '猎鹰 9 的再入点火（entry burn）点 3 台发动机。',
  },
  {
    key: 's1LandingEngines', label: '着陆点火台数', unit: '台', min: 1, max: 3, step: 1,
    def: 1, group: 'stage1', digits: 0,
    hint: '着陆时空箭很轻，点太多台会推重比爆表而无法减速到零。',
    source: '猎鹰 9 的着陆点火（landing burn）只点中央 1 台。',
  },

  // ── 二级 ───────────────────────────────────────────────────────────────
  {
    key: 's2PropellantMass', label: '推进剂质量', unit: 't', min: 10, max: 400, step: 2.5,
    def: 107.5, group: 'stage2', digits: 1,
    hint: '二级推进剂。入轨用不完会剩下，用于离轨或留作余量。',
    source: '二级起飞质量 111.5 t 减去干重 4.0 t，得 107.5 t（液氧 75.2 t + 煤油 32.3 t）[F9]。',
  },
  {
    key: 's2DryMass', label: '干重', unit: 't', min: 1, max: 40, step: 0.1,
    def: 4.0, group: 'stage2', digits: 1,
    hint: '上面级干重直接压在运力上 —— 它要跟着荷载一起被加速到入轨速度，一公斤干重约等于一公斤运力。',
    source: '猎鹰 9 二级空重 4 000 kg [F9]。',
  },
  {
    key: 's2ThrustVac', label: '真空推力', unit: 'kN', min: 50, max: 2000, step: 10,
    def: 934, group: 'stage2', digits: 0,
    hint: '上面级只在真空中工作，因此只需一个真空推力。',
    source: '猎鹰 9 二级（真空版梅林）真空推力 934 kN [F9]。',
  },
  {
    key: 's2IspVac', label: '真空比冲', unit: 's', min: 250, max: 400, step: 1,
    def: 348, group: 'stage2', digits: 0,
    hint: '面积比 165:1 的大喷管把燃气膨胀得更彻底，这是上面级比冲高于一级的原因。',
    source: '真空版梅林比冲 348 s，是美国烃类火箭发动机的最高纪录 [M1D]。',
  },
  {
    key: 's2Diameter', label: '直径', unit: 'm', min: 1.5, max: 10, step: 0.1,
    def: 3.7, group: 'stage2', digits: 1,
    hint: '同时决定整流罩尺寸 —— 整流罩直径按此值放大 1.4 倍生成。',
    source: '与一级同为 3.7 m；整流罩外径 5.2 m ≈ 3.7 × 1.4 [F9]。',
  },
  {
    key: 's2DragCd', label: '阻力系数', unit: '', min: 0.2, max: 1.2, step: 0.05,
    def: 0.55, group: 'stage2', digits: 2,
    hint: '仅在二级仍处于大气层内、以及开启二级回收后的再入段起作用。',
    source: '[模型] 与一级取同一量级。',
  },
  {
    key: 's2ThrottleMin', label: '最小节流', unit: '%', min: 20, max: 100, step: 5,
    def: 40, group: 'stage2', digits: 0,
    hint: '仅在二级回收的着陆减速段起作用 —— 该构型暂未开放，此参数目前不生效。',
    source: '真空版梅林可节流至 39%（约 360 kN）[M1D]。',
    locked: '仅服务于二级回收，随该构型一并锁定',
  },
  {
    key: 's2RecoveryPropellant', label: '回收推进剂预留', unit: '%', min: 0, max: 40, step: 1,
    def: 14, group: 'stage2', digits: 0,
    hint: '仅在开启二级回收时生效 —— 该构型暂未开放，此预留目前不会被扣。',
    source: '[模型] 现役猎鹰 9 不回收二级，无实测数据可引。',
    locked: '仅服务于二级回收，随该构型一并锁定',
  },
  {
    key: 'fairingMass', label: '整流罩质量', unit: 'kg', min: 0, max: 5000, step: 50,
    def: 1700, group: 'stage2', digits: 0,
    hint: '保护荷载穿越稠密大气，出大气后即抛掉 —— 这是飞行中第一次"甩包袱"。',
    source: '猎鹰 9 整流罩 13.2 m × 5.2 m，质量 1 700 kg [F9]。',
  },
  {
    key: 'fairingJettisonAlt', label: '抛罩高度', unit: 'km', min: 60, max: 200, step: 5,
    def: 110, group: 'stage2', digits: 0,
    hint: '抛早了荷载会被气动加热，抛晚了白背质量。判据是自由分子流下的气动加热率，对应高度约 110 km。',
    source: '猎鹰 9 抛罩通常发生在 T+3 分钟左右、高度百余公里处（发射直播遥测）。',
  },

  // ── 制导与着陆 ─────────────────────────────────────────────────────────
  {
    key: 'verticalRiseAlt', label: '垂直上升高度', unit: 'm', min: 50, max: 3000, step: 50,
    def: 500, group: 'guidance', digits: 0,
    hint: '离塔后先笔直爬升这么高，避免低速时侧向气动力把箭体掰弯，也避开发射塔架。',
    source: '[模型] 真实火箭的垂直上升段约持续 10 秒、爬升数百米，之后开始程序转弯。',
  },
  {
    key: 'turnStartAlt', label: '转弯起始高度', unit: 'm', min: 100, max: 5000, step: 50,
    def: 800, group: 'guidance', digits: 0,
    hint: '重力转弯的起点。此后推力方向沿高度平滑地从"朝天"转向"朝东"。',
    source: '[模型] 与垂直上升高度配套的标定值。',
  },
  {
    key: 'turnEndAlt', label: '转弯结束高度', unit: 'km', min: 40, max: 120, step: 1,
    def: 72, group: 'guidance', digits: 0,
    hint: '到这个高度时推力已完全水平。转弯太早会撞进稠密大气，太晚则重力损失剧增。',
    source: '[模型] 标定值，约对应猎鹰 9 一级关机的高度量级（66~70 km）。',
  },
  {
    key: 'turnExponent', label: '转弯剖面指数', unit: '', min: 0.3, max: 1.5, step: 0.05,
    def: 0.75, group: 'guidance', digits: 2,
    hint: '小于 1 表示"先快后慢"地压低弹道。这条曲线的形状决定了重力损失与气动损失如何分配。',
    source: '[模型] 真实火箭的重力转弯由制导律实时闭环生成，本模拟用幂律剖面近似其外形。',
  },
  {
    key: 'maxLandingTilt', label: '着陆推力最大倾角', unit: '°', min: 5, max: 45, step: 1,
    def: 22, group: 'guidance', digits: 0,
    hint: '横向修正再急，推力矢量也不许偏离铅垂线超过这个角度 —— 否则修得了落点却停不住下坠。',
    source: '[模型] 受结构侧向载荷与推力矢量摆角限制，工程上通常在 15°~25° 量级。',
  },
  {
    key: 'touchdownSpeed', label: '允许着地速度', unit: 'm/s', min: 1, max: 15, step: 0.5,
    def: 6, group: 'guidance', digits: 1,
    hint: '着陆腿能吸收的最大冲击速度。超过即判定为硬着陆。',
    source: '[模型] 猎鹰 9 着陆腿为蜂窝铝压溃式吸能结构，公开资料未给出许用冲击速度。',
  },
  {
    key: 'padRadius', label: '着陆场半径', unit: 'm', min: 20, max: 500, step: 5,
    def: 45, group: 'guidance', digits: 0,
    hint: '落点偏出这个圈即判定失败。',
    source: '无人驾驶回收船甲板约 91 m × 52 m，取半宽 45 m 作为判据。',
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
  // 锁定的参数钉在默认值 —— URL、弹窗、滑块所有写入路径都从这里过
  if (s.locked) return s.def;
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
