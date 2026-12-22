/**
 * 背景同步重光照的着色器参数换算（纯函数，GPU 实现见 src/engine/bgRelight.ts）。
 * 使用与立绘重光照（src/fusion/params.ts）完全一致的光源、环境球谐与点光源距离衰减，
 * 使拖动或调节光源时背景与立绘实时同步响应。
 */
import { normalize, unproject, type DepthScale } from '@/algo/camera'
import { luminance } from '@/algo/cat'
import type { Point, Size } from '@/algo/geometry'
import { focalLength } from '@/algo/normals'
import { evalSh, type ShRgb, type Vec3 } from '@/algo/sh'
import { pointAttenuation, wrapDiffuse } from '@/algo/shading'
import type { LightingDoc } from '@/lighting/model'
import type { FusionDoc } from './model'
import { FUSION_LIGHTS, type FusionLight } from './params'

export interface BackgroundRelightParams {
  enabled: boolean
  strength: number
  shadow: number
  specular: number
  focal: number
  depthScale: DepthScale
  ambient: ShRgb
  lights: FusionLight[]
  /** 亮度最高的主光源序号（用于深度感知屏幕空间阴影），−1 为无光源 */
  mainLightIndex: number
  referenceDistance: number
  inverseReference: Vec3
}

/** 余弦加权的正面半球采样（Fibonacci 螺旋），与 src/fusion/params.ts 一致 */
const HEMISPHERE_SAMPLES = 128
const HEMISPHERE: Vec3[] = Array.from({ length: HEMISPHERE_SAMPLES }, (_, i) => {
  const u = (i + 0.5) / HEMISPHERE_SAMPLES
  const r = Math.sqrt(u)
  const phi = i * Math.PI * (3 - Math.sqrt(5))
  return [r * Math.cos(phi), r * Math.sin(phi), Math.sqrt(1 - u)]
})

export interface BackgroundRelightInputs {
  backgroundRelight: FusionDoc['backgroundRelight']
  lighting: LightingDoc
  fovDeg: number
  size: Size
  ambient: ArrayLike<number> | undefined
  /** 参考位置（有立绘时为立绘中心与深度，否则为画面中心与中位深度） */
  center: Point
  depth: number
  depthScale: DepthScale
}

export function backgroundRelightParams(input: BackgroundRelightInputs): BackgroundRelightParams {
  const { backgroundRelight: bg, lighting, size, fovDeg, depthScale } = input
  const focal = focalLength(size.width, size.height, fovDeg)
  const at = unproject(input.center, input.depth, size, fovDeg, depthScale)
  const referenceDistance = Math.max(Math.hypot(...at), 1e-4)

  const enabled = lighting.lights.filter((l) => l.enabled).slice(0, FUSION_LIGHTS)
  const lights: FusionLight[] = enabled.map((l) => {
    const color = l.color.map((c) => c * l.intensity) as Vec3
    if (l.type === 'directional') return { type: 0, vector: l.direction, color, softness: l.softness }
    return { type: 1, vector: unproject(l.position, l.position.depth, size, fovDeg, depthScale), color, softness: l.softness }
  })
  const ambient = Float64Array.from(input.ambient ?? new Array<number>(27).fill(0), (v) => v * lighting.ambient)

  // 选取在参考点处最亮的光源作为背景深度阴影的主光源
  let mainLightIndex = -1
  let bestScore = 0
  const atCenter = lights.map((l, i) => {
    let dir: Vec3
    let col: Vec3
    if (l.type === 0) {
      dir = l.vector
      col = l.color
    } else {
      const v: Vec3 = [l.vector[0] - at[0], l.vector[1] - at[1], l.vector[2] - at[2]]
      const k = pointAttenuation(Math.hypot(...v), referenceDistance)
      dir = normalize(v)
      col = l.color.map((c) => c * k) as Vec3
    }
    const score = luminance(col)
    if (score > bestScore) {
      bestScore = score
      mainLightIndex = i
    }
    return { direction: dir, color: col }
  })

  // 计算正面半球平均光照 S_ref，与立绘比值式重光照保持同一基准
  const reference: Vec3 = [0, 0, 0]
  for (const n of HEMISPHERE) {
    const s = evalSh(ambient, n).map((v) => Math.max(0, v))
    atCenter.forEach((l, i) => {
      const d = wrapDiffuse(n[0] * l.direction[0] + n[1] * l.direction[1] + n[2] * l.direction[2], lights[i].softness)
      for (let c = 0; c < 3; c++) s[c] += l.color[c] * d
    })
    for (let c = 0; c < 3; c++) reference[c] += s[c] / HEMISPHERE.length
  }
  const refLuma = luminance(reference)
  const floor = Math.max(...reference) * 0.05
  const inverseReference = reference.map((v) => 1 / Math.max(v, floor, 1e-6)) as Vec3
  const lit = refLuma > 1e-4

  return {
    enabled: bg.enabled && lit && bg.strength > 0,
    strength: lit ? bg.strength : 0,
    shadow: lit ? bg.shadow : 0,
    specular: lit ? bg.specular / Math.max(refLuma, 1e-4) : 0,
    focal,
    depthScale,
    ambient,
    lights,
    mainLightIndex,
    referenceDistance,
    inverseReference,
  }
}
