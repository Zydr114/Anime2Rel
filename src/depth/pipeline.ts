/**
 * 深度估计的前后处理（docs/Plan.md §3.1），不依赖推理后端，可在 Worker 和单测中复用。
 * 支持相对逆深度模型（按分位数归一化）与绝对/米制深度模型（直接以米为单位映射到精确逆深度）。
 */
import type { DepthScale } from '@/algo/camera'
import { DEFAULT_SNAP_OPTIONS, snapEdges } from '@/algo/edgeSnap'
import { applyGuided, guidedCoefficients } from '@/algo/guidedFilter'
import { DEFAULT_NORMAL_OPTIONS, depthToNormals, packNormals } from '@/algo/normals'
import { quantiles, resizeBilinear } from '@/algo/raster'
import { skyMask } from '@/algo/sky'
import type { DepthType, ModelInputSpec } from './models'

export type DepthKind = 'background' | 'character'

/** DA V2 的默认预处理参数（与 preprocessor_config.json 一致） */
const PATCH = 14
const SHORT_SIDE = 518
const MAX_ASPECT = 3
const MEAN = [0.485, 0.456, 0.406]
const STD = [0.229, 0.224, 0.225]
/** 立绘推理时垫底的中性灰（sRGB 8 位） */
export const NEUTRAL_GRAY = 128
/** 引导分辨率的长边上限 */
export const GUIDE_MAX_EDGE = 1024
/** 绝对深度模型的最小有效距离（米），防止除零 */
export const MIN_METRIC_DEPTH = 0.05
/** 绝对深度模型未指定上限时的默认最大距离（米） */
export const DEFAULT_MAX_METRIC_DEPTH = 80

export interface Size {
  width: number
  height: number
}

/**
 * 模型输入尺寸：短边缩放到 518，长边按比例取 14 的倍数；
 * 长宽比超过 3:1 时限制长边，短边随之缩小。
 */
export function modelInputSize(width: number, height: number, shortSide = SHORT_SIDE, patch = PATCH, maxAspect = MAX_ASPECT): Size {
  const portrait = height > width
  const short = Math.min(width, height)
  const long = Math.max(width, height)
  let s = shortSide
  let l = Math.round((long * shortSide) / short / patch) * patch
  const maxLong = shortSide * maxAspect
  if (l > maxLong) {
    l = maxLong
    s = Math.max(patch, Math.round((short * maxLong) / long / patch) * patch)
  }
  return portrait ? { width: s, height: l } : { width: l, height: s }
}

/** 按模型输入规格计算推理输入尺寸（支持动态比例缩放或固定分辨率）。 */
export function modelInputSizeFor(width: number, height: number, spec: ModelInputSpec): Size {
  if (spec.mode === 'fixed') return { width: spec.width, height: spec.height }
  return modelInputSize(width, height, spec.shortSide, spec.patch, spec.maxAspect)
}

/** 引导分辨率：长边不超过 GUIDE_MAX_EDGE，且不放大原图。 */
export function guideSize(width: number, height: number, maxEdge = GUIDE_MAX_EDGE): Size {
  const k = Math.min(1, maxEdge / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) }
}

/**
 * 把非预乘的 RGBA8 像素转成引导图（RGB [0,1]）和 alpha。
 * 立绘按 alpha 合成到中性灰上，与推理输入保持一致。
 */
export function toGuide(rgba: Uint8ClampedArray, kind: DepthKind): { guide: Float32Array; alpha: Float32Array } {
  const n = rgba.length / 4
  const guide = new Float32Array(n * 3)
  const alpha = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const a = kind === 'character' ? rgba[i * 4 + 3] / 255 : 1
    alpha[i] = a
    for (let c = 0; c < 3; c++) {
      const v = rgba[i * 4 + c] * a + NEUTRAL_GRAY * (1 - a)
      guide[i * 3 + c] = v / 255
    }
  }
  return { guide, alpha }
}

/** 引导图 → 模型输入张量（NCHW，ImageNet 均值方差归一化）。 */
export function toModelInput(guide: Float32Array, size: Size): Float32Array {
  const n = size.width * size.height
  const out = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) out[c * n + i] = (guide[i * 3 + c] - MEAN[c]) / STD[c]
  }
  return out
}

/** 按 1% / 99% 分位数把相对逆深度输出归一化到 [0,1]；立绘只统计不透明区域。 */
export function normalizeDepth(raw: Float32Array, alpha?: Float32Array): Float32Array {
  const mask = alpha ? Uint8Array.from(alpha, (a) => (a > 0.5 ? 1 : 0)) : undefined
  const q = quantiles(raw, [0.01, 0.99], mask) ?? quantiles(raw, [0.01, 0.99])!
  const [lo, hi] = q
  const range = hi - lo > 1e-6 ? hi - lo : 1
  const out = new Float32Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = Math.min(1, Math.max(0, (raw[i] - lo) / range))
  return out
}

export interface MetricDepthRange {
  min: number
  max: number
}

export interface MetricConversion {
  /** 精确线性映射到 [0,1] 的逆深度（1 为最近，0 趋向无穷远） */
  inverse: Float32Array
  /** 直接换算回绝对距离（米）的参数：z = 1 / max(a·d + b, 1 / far)，此处 b = 0 */
  scale: DepthScale
  /** 场景有效区域内的绝对距离范围（米，1%–99% 分位） */
  range: MetricDepthRange
}

/**
 * 把绝对深度模型的米制输出 z（米，越大越远）直接转为精确逆深度 d ∈ [0,1] 与米制换算参数。
 * 设 w = 1/z（1/米），取 a = w 的 99.5% 分位（仅压制极少数近处异常点）、b = 0，
 * 则 d = clamp(w / a, 0, 1)，且对绝大部分像素有 1 / (a·d) = z（精确还原米数），
 * 无需相对深度的仿射拟合或零点偏移。
 */
export function metricToInverse(raw: Float32Array, maxDepth = DEFAULT_MAX_METRIC_DEPTH, alpha?: Float32Array): MetricConversion {
  const farLimit = Math.max(1, maxDepth)
  const w = new Float32Array(raw.length)
  const clampedZ = new Float32Array(raw.length)
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i]
    const z = Number.isFinite(v) ? Math.min(farLimit, Math.max(MIN_METRIC_DEPTH, v)) : farLimit
    clampedZ[i] = z
    w[i] = 1 / z
  }
  const mask = alpha ? Uint8Array.from(alpha, (a) => (a > 0.5 ? 1 : 0)) : undefined
  const wq = quantiles(w, [0.995], mask) ?? quantiles(w, [0.995])!
  const zq = quantiles(clampedZ, [0.01, 0.99], mask) ?? quantiles(clampedZ, [0.01, 0.99])!
  const a = Math.max(wq[0], 1 / farLimit)
  const inverse = new Float32Array(raw.length)
  for (let i = 0; i < raw.length; i++) inverse[i] = Math.min(1, Math.max(0, w[i] / a))
  const far = Math.min(farLimit, Math.max(zq[1], MIN_METRIC_DEPTH))
  return {
    inverse,
    scale: { a, b: 0, far },
    range: { min: zq[0], max: zq[1] },
  }
}

export interface GuideInput {
  size: Size
  guide: Float32Array
  alpha: Float32Array
}

export interface DepthMaps {
  kind: DepthKind
  depthType: DepthType
  /** 模型输入尺寸 */
  model: Size
  /** 引导分辨率 */
  guideSize: Size
  /** 引导分辨率下未经边缘对齐的深度（双线性放大） */
  rawUp: Float32Array
  /** 引导滤波系数 RGBA：q = rgb·I + a，I 为 sRGB 编码的颜色（立绘先合成到中性灰） */
  coef: Float32Array
  /** 引导分辨率下边缘对齐后的逆深度 [0,1]，1 为最近 */
  depth: Float32Array
  /** 法线与置信度，RGBA8：rgb = n·0.5 + 0.5，a = 置信度 */
  normal: Uint8Array
  /** 天空遮罩 [0,1]，仅背景 */
  sky: Float32Array | null
  /** 绝对深度模型的直接米制换算参数（相对深度模型为 undefined） */
  metricScale?: DepthScale
  /** 绝对深度模型的场景距离范围（米） */
  metricRange?: MetricDepthRange
}

export interface PostOptions {
  /** 模型输出类型：relative（相对逆深度）或 metric（绝对深度，单位米） */
  depthType?: DepthType
  /** 绝对深度模型的最大输出距离（米） */
  maxDepth?: number
  /** 边缘吸附的搜索半径（引导分辨率下，像素）；缺省按分辨率自动选择 */
  snapRadius?: number
  /** 最终引导滤波的窗口半径；缺省按分辨率自动选择 */
  radius?: number
  eps?: number
}

/** 按引导分辨率换算的默认参数（以长边 1024 为基准）。 */
export function postParams(guide: Size, options: PostOptions = {}) {
  const k = Math.max(guide.width, guide.height) / 1024
  return {
    snapRadius: options.snapRadius ?? Math.max(4, Math.round(DEFAULT_SNAP_OPTIONS.radius * k)),
    radius: options.radius ?? Math.max(2, Math.round(4 * k)),
    eps: options.eps ?? 1e-3,
  }
}

/**
 * 后处理：相对归一化或直接米制转换 → 放大到引导分辨率 → 边缘吸附 → 引导滤波 → 法线 → 天空遮罩。
 * @param raw 模型输出（模型分辨率）
 * @param modelAlpha 模型分辨率下的 alpha（立绘），背景传 undefined
 */
export function postprocess(kind: DepthKind, raw: Float32Array, model: Size, modelAlpha: Float32Array | undefined, guideIn: GuideInput, options: PostOptions = {}): DepthMaps {
  const { width: gw, height: gh } = guideIn.size
  const params = postParams(guideIn.size, options)
  const depthType: DepthType = options.depthType ?? 'relative'

  let norm: Float32Array
  let metricScale: DepthScale | undefined
  let metricRange: MetricDepthRange | undefined
  if (depthType === 'metric') {
    const converted = metricToInverse(raw, options.maxDepth, modelAlpha)
    norm = converted.inverse
    metricScale = converted.scale
    metricRange = converted.range
  } else {
    norm = normalizeDepth(raw, modelAlpha)
  }

  const rawUp = resizeBilinear(norm, model.width, model.height, gw, gh)
  // 先把过渡带吸附到原图边缘，再用小窗口引导滤波得到可在任意分辨率求值的线性系数
  const snapped = snapEdges(guideIn.guide, rawUp, gw, gh, { ...DEFAULT_SNAP_OPTIONS, radius: params.snapRadius })
  const coef = guidedCoefficients(guideIn.guide, snapped, gw, gh, { radius: params.radius, eps: params.eps })
  const depth = applyGuided(coef, guideIn.guide, gw, gh)
  for (let i = 0; i < depth.length; i++) depth[i] = Math.min(1, Math.max(0, depth[i]))

  let skyDepth = depth
  if (kind === 'background' && depthType === 'metric') {
    // 绝对深度模型的逆深度 d = (1/z)/a 在最远处不为 0，先按 1%–99% 分位映射到 [0,1] 再做天空检测
    const q = quantiles(depth, [0.01, 0.99])!
    const range = q[1] - q[0]
    if (range > 1e-4) {
      skyDepth = new Float32Array(depth.length)
      for (let i = 0; i < depth.length; i++) skyDepth[i] = Math.min(1, Math.max(0, (depth[i] - q[0]) / range))
    }
  }
  const sky = kind === 'background' ? skyMask(skyDepth, guideIn.guide, gw, gh) : null
  const mask = kind === 'character' ? guideIn.alpha : undefined
  // 绝对深度模式下 1/z = a·d，无需相对深度的经验平移量 β = 0.1，只保留极小下界避免 ln(0)
  const normalOpts = metricScale ? { ...DEFAULT_NORMAL_OPTIONS, shift: 1e-4 } : DEFAULT_NORMAL_OPTIONS
  const packed = packNormals(depthToNormals(depth, gw, gh, normalOpts, mask, sky ?? undefined))
  return { kind, depthType, model, guideSize: guideIn.size, rawUp, coef, depth, normal: packed, sky, metricScale, metricRange }
}
