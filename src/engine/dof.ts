/**
 * 分层景深与深度遮挡的 TSL 材质（docs/Plan.md §3.4），参数由 src/focus/params.ts 换算。
 *
 * 背景、立绘、遮挡层各自按自己的弥散圆做 gather 模糊，最后再合成，立绘边缘不会有光晕和渗色。
 * gather 参考 Gustafsson《Bokeh depth of field in a single pass》：样本的弥散圆覆盖到当前像素才计入；
 * 比当前像素远的样本最多扩散到当前像素弥散圆的两倍，模糊的远景不会盖住清晰的近景，模糊的近景可以扩散到清晰的远景上。
 * 采样半径取周围 16×16 像素块内弥散圆的最大值，按采样间距选用 mipmap 级别做预模糊。
 */
import * as THREE from 'three/webgpu'
import { abs, dot, exp, float, floor, Fn, fwidth, If, length, log2, Loop, max, min, mix, mx_noise_float, pow, screenCoordinate, screenUV, select, sign, smoothstep, texture, uniform, uniformArray, vec2, vec3, vec4 } from 'three/tsl'
import { DEPTH_SHIFT, MIN_PSEUDO_DEPTH } from '@/focus/dof'
import { MAX_REGIONS } from '@/focus/model'
import { BOKEH_SAMPLES, type FocusParams } from '@/focus/params'
import { material, type FloatNode, type Vec3Node, type Vec4Node } from './nodes'

type Vec2Node = THREE.Node<'vec2'>
type TextureNode = THREE.TextureNode

/** 弥散圆最大值的统计块大小（像素） */
export const TILE = 16
/** 遮挡层边缘的最小模糊半径（像素），用于抗锯齿 */
const OCCLUSION_AA = 1

const STYLES = 1 + MAX_REGIONS

/** 没有遮挡区域时的区域遮罩 */
function emptyRegions(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array(4), 1, 1)
  t.needsUpdate = true
  return t
}

export function createDofUniforms() {
  return {
    /** 当前渲染目标与弥散圆统计块纹理的尺寸、输出图像的长边（弥散圆按它换算） */
    targetSize: uniform(new THREE.Vector2(1, 1)),
    tileSize: uniform(new THREE.Vector2(1, 1)),
    targetLong: uniform(1),
    focus: uniform(0.5),
    aperture: uniform(0),
    range: uniform(0),
    kernel: uniformArray(
      Array.from({ length: BOKEH_SAMPLES }, () => new THREE.Vector4()),
      'vec4',
    ),
    planeZ: uniform(1 / (0.5 + DEPTH_SHIFT)),
    reliefReference: uniform(0.5),
    reliefScale: uniform(0),
    /** 立绘弥散圆的上限（相对图像长边） */
    characterCoc: uniform(0),
    occlusion: uniform(0),
    tolerance: uniform(0.05),
    softness: uniform(0.03),
    /** 各遮挡方式（第 0 项为区域外）：(方式, 清澈度, 浑浊度, 表面细节)、(水线高光, 波纹, 倒影强度, 倒影模糊)、(倒影波纹, 水色) */
    styleA: uniformArray(
      Array.from({ length: STYLES }, () => new THREE.Vector4()),
      'vec4',
    ),
    styleB: uniformArray(
      Array.from({ length: STYLES }, () => new THREE.Vector4()),
      'vec4',
    ),
    styleC: uniformArray(
      Array.from({ length: STYLES }, () => new THREE.Vector4()),
      'vec4',
    ),
    /** 区域遮罩（文档空间）：四个通道是第 1–4 个区域的覆盖度 */
    regions: texture(emptyRegions()),
    /** 水线：过接地点（文档像素）、与地平线平行；法线指向水下 */
    waterPoint: uniform(new THREE.Vector2(0, 0)),
    waterNormal: uniform(new THREE.Vector2(0, 1)),
    /** 立绘不透明区域的高度（文档像素） */
    charHeight: uniform(1),
    /** 焦距（文档像素）与世界的上方向（相机空间），倒影的反射率按它们换算视线与水面的夹角 */
    focal: uniform(1),
    up: uniform(new THREE.Vector3(0, 1, 0)),
    /** 1 时合成直接使用未模糊的图层（景深关闭、前后对比、法线视图） */
    bypass: uniform(1),
    showMask: uniform(0),
  }
}

export type DofUniforms = ReturnType<typeof createDofUniforms>

/** 在其他坐标和 mip 层级上采样同一张纹理。显式层级可以在非一致控制流中使用。 */
export function sampleLevel(t: TextureNode, uv: Vec2Node, lod: FloatNode | number = 0): Vec4Node {
  return t.sample(uv).level(typeof lod === 'number' ? float(lod) : lod) as unknown as Vec4Node
}

/** 弥散圆半径（当前渲染目标的像素，正值为近景），与 src/focus/dof.ts 的 circleOfConfusion 一致 */
export function cocPx(u: DofUniforms, depth: FloatNode): FloatNode {
  const delta = depth.sub(u.focus)
  return sign(delta).mul(u.aperture).mul(max(abs(delta).sub(u.range), 0)).mul(u.targetLong)
}

/** 立绘某处的归一化逆深度，与 src/focus/dof.ts 的 reliefDepth 一致 */
export function reliefDepthNode(u: DofUniforms, relief: FloatNode): FloatNode {
  const z = u.planeZ.sub(relief.sub(u.reliefReference).mul(u.reliefScale))
  return float(1).div(max(z, MIN_PSEUDO_DEPTH)).sub(DEPTH_SHIFT)
}

/** 立绘某处的归一化逆深度：有立绘深度时按深度起伏，否则为立绘平面 */
export function characterDepthNode(u: DofUniforms, relief: FloatNode, hasRelief: FloatNode): FloatNode {
  return mix(float(1).div(u.planeZ).sub(DEPTH_SHIFT), reliefDepthNode(u, relief), hasRelief)
}

/** 遮挡方式的编号，与 OCCLUSION_MODES 的顺序一致 */
export const MODE = { opaque: 0, darken: 1, multiply: 2, medium: 3, water: 4, none: 5 } as const

/** 介质与水体的衰减速度：浑浊度为 1 时，介质每 0.1 深度差、水体每 5% 立绘高度衰减到 1/e */
const MEDIUM_FALLOFF = 10
const WATER_FALLOFF = 20

/** 立绘高度的比例 → 文档像素 */
const ofHeight = (u: DofUniforms, k: number) => u.charHeight.mul(k)

/** 某种遮挡方式时为 1，否则为 0 */
export const isMode = (mode: FloatNode, k: number): FloatNode => select(abs(mode.sub(k)).lessThan(0.5), float(1), float(0))

export interface StyleNodes {
  /** 当前像素属于这种遮挡方式的比例，各项之和为 1 */
  weight: FloatNode
  mode: FloatNode
  clarity: FloatNode
  density: FloatNode
  detail: FloatNode
  highlight: FloatNode
  ripple: FloatNode
  reflection: FloatNode
  reflectionBlur: FloatNode
  reflectionRipple: FloatNode
  waterColor: Vec3Node
}

/** 文档 UV 处的各遮挡方式：第 0 项为区域外，后面的区域覆盖前面的 */
export function occlusionStyles(u: DofUniforms, uv: Vec2Node): StyleNodes[] {
  const r = sampleLevel(u.regions, uv)
  const cover = [r.r, r.g, r.b, r.a]
  const weights: FloatNode[] = []
  let rest: FloatNode = float(1)
  for (let k = MAX_REGIONS; k >= 1; k--) {
    weights[k] = cover[k - 1].mul(rest)
    rest = rest.mul(float(1).sub(cover[k - 1]))
  }
  weights[0] = rest
  return weights.map((weight, k) => {
    const a = u.styleA.element(k) as unknown as Vec4Node
    const b = u.styleB.element(k) as unknown as Vec4Node
    const c = u.styleC.element(k) as unknown as Vec4Node
    return { weight, mode: a.x, clarity: a.y, density: a.z, detail: a.w, highlight: b.x, ripple: b.y, reflection: b.z, reflectionBlur: b.w, reflectionRipple: c.x, waterColor: c.yzw }
  })
}

/** 沿水线的方向（法线顺时针转 90°，相机水平时为 +x） */
const waterAlong = (u: DofUniforms): Vec2Node => vec2(u.waterNormal.y, u.waterNormal.x.negate())

/** 水线的起伏 [-1, 1]，沿水线变化，波长约为立绘高度的 5% */
export function waterWave(u: DofUniforms, p: Vec2Node): FloatNode {
  return mx_noise_float(vec2(dot(p, waterAlong(u)).div(ofHeight(u, 0.05)), 0.37))
}

/** 文档坐标 p 在水线以下的距离（不计起伏，文档像素） */
export const belowWaterline = (u: DofUniforms, p: Vec2Node): FloatNode => dot(p.sub(u.waterPoint), u.waterNormal)

/** 文档坐标 p 在水线以下的距离（文档像素），水线的起伏幅度随波纹增大 */
export function waterDepth(u: DofUniforms, p: Vec2Node, wave: FloatNode, ripple: FloatNode): FloatNode {
  return belowWaterline(u, p).sub(wave.mul(ripple).mul(ofHeight(u, 0.012)))
}

/** 水下部分的折射偏移（文档像素） */
export function refraction(u: DofUniforms, p: Vec2Node, ripple: FloatNode): Vec2Node {
  const q = p.div(ofHeight(u, 0.03))
  const offset = vec2(mx_noise_float(q), mx_noise_float(q.add(vec2(17.3, 9.1))))
  return offset.mul(ripple).mul(ofHeight(u, 0.008))
}

/** 水线的抗锯齿宽度（文档像素） */
export const waterEdge = (u: DofUniforms) => max(ofHeight(u, 0.002), 0.5)

/** 倒影模糊为 1 时，模糊半径与离水线距离之比；倒影波纹为 1 时的扭曲幅度（立绘高度的比例） */
export const REFLECTION_BLUR = 0.15
export const REFLECTION_RIPPLE = 0.03
/** 视线垂直于水面时的反射率（相对贴近水面时）。真实水面只有约 2%，这里留得较高，倒影强度仍然起作用 */
const REFLECTANCE_FLOOR = 0.3

/** 倒影的扭曲（文档像素）：沿水线为主，垂直于水线变化快，形成一条条与水线平行的波纹 */
export function reflectionOffset(u: DofUniforms, p: Vec2Node, ripple: FloatNode): Vec2Node {
  const along = waterAlong(u)
  const q = vec2(dot(p, along).div(ofHeight(u, 0.08)), dot(p, u.waterNormal).div(ofHeight(u, 0.012)))
  const offset = along.mul(mx_noise_float(q)).add(u.waterNormal.mul(mx_noise_float(q.add(vec2(23.1, 7.7))).mul(0.25)))
  return offset.mul(ripple).mul(ofHeight(u, REFLECTION_RIPPLE))
}

/** 水面的相对反射率（Schlick 近似）：视线越贴近水面越接近 1，越垂直越接近 REFLECTANCE_FLOOR。 */
export function reflectance(u: DofUniforms, p: Vec2Node, docSize: Vec2Node): FloatNode {
  // 穿过 p 的视线（相机空间，y 向上）
  const c = p.sub(docSize.mul(0.5))
  const ray = vec3(c.x, c.y.negate(), u.focal.negate())
  const cosI = abs(dot(ray, u.up)).div(length(ray))
  return mix(REFLECTANCE_FLOOR, 1, pow(float(1).sub(cosI), 5))
}

interface GatherInput {
  center: Vec4Node
  centerCoc: FloatNode
  /** 采样半径（像素） */
  radius: FloatNode
  /** 样本弥散圆的下限（像素） */
  minSize?: number
  sample: (uv: Vec2Node, lod: FloatNode) => { color: Vec4Node; coc: FloatNode }
}

/** gather 模糊；需在 Fn 中调用。 */
function gather(u: DofUniforms, input: GatherInput): Vec4Node {
  const result = input.center.toVar()
  If(input.radius.greaterThan(0.5), () => {
    const R = input.radius
    // 采样间距约为 R·√(π/N)，用相近尺度的 mip 做预模糊
    const lod = max(log2(R.mul(Math.sqrt(Math.PI / BOKEH_SAMPLES))), 0)
    const half = max(R.mul(0.5 / Math.sqrt(BOKEH_SAMPLES)), 0.5)
    const limit = abs(input.centerCoc).mul(2)
    const color = input.center.toVar()
    const total = float(1).toVar()
    Loop(BOKEH_SAMPLES, ({ i }) => {
      const k = u.kernel.element(i) as unknown as Vec4Node
      const s = input.sample(screenUV.add(k.xy.mul(R).div(u.targetSize)), lod)
      const size = abs(s.coc).toVar()
      If(s.coc.lessThan(input.centerCoc), () => {
        size.assign(min(size, limit))
      })
      if (input.minSize) size.assign(max(size, input.minSize))
      const ring = k.z.mul(R)
      const m = smoothstep(ring.sub(half), ring.add(half), size)
      color.addAssign(mix(color.div(total), s.color, m).mul(k.w))
      total.addAssign(k.w)
    })
    result.assign(color.div(total))
  })
  return result
}

/** 周围 3×3 个统计块的弥散圆最大值 */
function tileRadius(u: DofUniforms, tiles: TextureNode): FloatNode {
  const tile = floor(screenCoordinate.xy.div(TILE))
  let r: FloatNode = float(0)
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) r = max(r, sampleLevel(tiles, tile.add(vec2(dx + 0.5, dy + 0.5)).div(u.tileSize)).r)
  return r
}

/** 背景预处理：rgb = 背景颜色，a = 弥散圆半径 */
export function createPrepPass(u: DofUniforms, background: Vec3Node, depth: FloatNode) {
  return material(vec4(background, cocPx(u, depth)))
}

/** 每个 16×16 像素块内弥散圆半径绝对值的最大值 */
export function createTilePass(u: DofUniforms, prep: TextureNode) {
  const node = Fn(() => {
    const base = floor(screenCoordinate.xy).mul(TILE)
    const m = float(0).toVar()
    const range = { start: 0, end: TILE, type: 'int' } as const
    Loop(range, range, ({ i, j }) => {
      const uv = base.add(vec2(float(i), float(j))).add(0.5).div(u.targetSize)
      m.assign(max(m, abs(sampleLevel(prep, uv).a)))
    })
    return vec4(m, 0, 0, 1)
  })
  return material(node())
}

/** 背景景深 */
export function createBackgroundDofPass(u: DofUniforms, prep: TextureNode, tiles: TextureNode) {
  const node = Fn(() => {
    const center = sampleLevel(prep, screenUV)
    const radius = max(tileRadius(u, tiles), abs(center.a))
    const out = gather(u, {
      center: vec4(center.rgb, 1),
      centerCoc: center.a,
      radius,
      sample: (uv, lod) => {
        const s = sampleLevel(prep, uv, lod)
        return { color: vec4(s.rgb, 1), coc: s.a }
      },
    })
    return vec4(out.rgb, 1)
  })
  return material(node())
}

/**
 * 立绘深度：r = 归一化逆深度，g = 遮挡强度，b = 弥散圆半径，a = 立绘 alpha。
 * 透明处按立绘平面计算：模糊时立绘的边缘以平面的弥散圆向外扩散；
 * 遮罩在立绘矩形内连续，剪影边缘不会因为遮罩截断而透出立绘。
 *
 * 透明介质与水体的遮挡强度是介质的不透明度：交界处为 1 − 清澈度，越深越接近 1。
 * 介质按深度测试划定、按深度差加深；水体是水线以下的部分、按离水线的距离加深，与深度无关。
 */
export function createCharacterDepthPass(
  u: DofUniforms,
  input: { p: Vec2Node; uv: Vec2Node; alpha: FloatNode; inside: FloatNode; relief: FloatNode; hasRelief: FloatNode; background: FloatNode },
) {
  // 半透明边缘在平面深度与起伏深度之间平滑过渡，避免 alpha 阈值跳变造成 1px 遮挡杂边
  const planeDepth = float(1).div(u.planeZ).sub(DEPTH_SHIFT)
  const reliefDepth = characterDepthNode(u, input.relief, input.hasRelief)
  const depth = mix(planeDepth, reliefDepth, smoothstep(0.02, 0.5, input.alpha))
  const delta = input.background.sub(depth)
  // 深度跳变处按屏幕空间导数自动补足抗锯齿过渡宽度，避免细小锯齿
  const halfSoft = max(u.softness.mul(0.5), min(fwidth(delta).mul(0.5), 0.015))
  const behind = smoothstep(u.tolerance.sub(halfSoft), u.tolerance.add(halfSoft), delta)
  const inMedium = max(delta.sub(u.tolerance), 0)
  const wave = waterWave(u, input.p)
  let mask: FloatNode = float(0)
  for (const s of occlusionStyles(u, input.uv)) {
    const medium = behind.mul(float(1).sub(s.clarity.mul(exp(s.density.mul(-MEDIUM_FALLOFF).mul(inMedium)))))
    const h = waterDepth(u, input.p, wave, s.ripple)
    const below = smoothstep(waterEdge(u).negate(), waterEdge(u), h)
    const water = below.mul(float(1).sub(s.clarity.mul(exp(s.density.mul(-WATER_FALLOFF).mul(max(h, 0).div(u.charHeight))))))
    const depthTest = isMode(s.mode, MODE.opaque).add(isMode(s.mode, MODE.darken)).add(isMode(s.mode, MODE.multiply))
    const g = behind.mul(depthTest).add(medium.mul(isMode(s.mode, MODE.medium))).add(water.mul(isMode(s.mode, MODE.water)))
    mask = mask.add(g.mul(s.weight))
  }
  return material(vec4(depth, mask.mul(u.occlusion).mul(input.inside), cocPx(u, depth), input.alpha))
}

/** 立绘层景深（预乘 alpha） */
export function createCharacterDofPass(u: DofUniforms, layer: TextureNode, depth: TextureNode) {
  const node = Fn(() =>
    gather(u, {
      center: sampleLevel(layer, screenUV),
      centerCoc: sampleLevel(depth, screenUV).b,
      radius: u.characterCoc.mul(u.targetLong),
      sample: (uv, lod) => ({ color: sampleLevel(layer, uv, lod), coc: sampleLevel(depth, uv, lod).b }),
    }),
  )
  return material(node())
}

/** 遮挡层：比立绘近的背景像素（预乘 alpha = 遮挡强度），按背景的弥散圆模糊；未开景深或合焦处走快速 5 点深度感知抗锯齿，避免 48 点开销与 mip 渗色 */
export function createOcclusionPass(u: DofUniforms, prep: TextureNode, tiles: TextureNode, depth: TextureNode) {
  const node = Fn(() => {
    const center = sampleLevel(prep, screenUV)
    const m = sampleLevel(depth, screenUV).g
    const base = vec4(center.rgb.mul(m), m)
    const blurRadius = max(tileRadius(u, tiles), abs(center.a))
    const result = base.toVar()
    // 景深关闭或局部合焦时用 5 点半像素对角抗锯齿（lod = 0），防止低级 mip 把远景颜色渗入前景边缘
    If(u.bypass.greaterThan(0.5).or(blurRadius.lessThanEqual(OCCLUSION_AA + 0.25)), () => {
      const stepUv = vec2(0.5).div(u.targetSize)
      const offsets = [vec2(1, 1), vec2(-1, 1), vec2(1, -1), vec2(-1, -1)]
      let sum: Vec4Node = base.mul(0.4)
      for (const o of offsets) {
        const uv = screenUV.add(o.mul(stepUv))
        const s = sampleLevel(prep, uv, 0)
        const ms = sampleLevel(depth, uv, 0).g
        sum = sum.add(vec4(s.rgb.mul(ms), ms).mul(0.15))
      }
      result.assign(sum)
    }).Else(() => {
      result.assign(
        gather(u, {
          center: base,
          centerCoc: center.a,
          radius: max(blurRadius, OCCLUSION_AA),
          minSize: OCCLUSION_AA,
          sample: (uv, lod) => {
            // 跨遮挡边界时降低 mip 层级，减少背景颜色通过粗 mip 渗入前景遮挡物边缘
            const fineM = sampleLevel(depth, uv, 0).g
            const coarseM = sampleLevel(depth, uv, lod).g
            const edge = abs(fineM.sub(coarseM))
            const safeLod = mix(lod, float(0), smoothstep(0.05, 0.25, edge))
            const s = sampleLevel(prep, uv, safeLod)
            const ms = sampleLevel(depth, uv, safeLod).g
            // 远景非遮挡像素不应稀释前景遮挡物的覆盖率
            const coc = select(ms.lessThan(0.01).and(s.a.lessThan(center.a)), float(0), s.a)
            return { color: vec4(s.rgb.mul(ms), ms), coc }
          },
        }),
      )
    })
    return result
  })
  return material(node())
}

/** 把换算好的参数写入统一量；返回影响背景景深的参数是否变化 */
export function applyFocusParams(u: DofUniforms, params: FocusParams): boolean {
  const changed = u.focus.value !== params.focus || u.aperture.value !== params.aperture || u.range.value !== params.range
  let kernelChanged = false
  params.kernel.forEach(([x, y, r, w], i) => {
    const v = u.kernel.array[i] as THREE.Vector4
    if (v.x !== x || v.y !== y || v.z !== r || v.w !== w) kernelChanged = true
    v.set(x, y, r, w)
  })
  u.focus.value = params.focus
  u.aperture.value = params.aperture
  u.range.value = params.range
  u.planeZ.value = 1 / (params.relief.plane + DEPTH_SHIFT)
  u.reliefReference.value = params.relief.reference
  u.reliefScale.value = params.relief.scale
  u.characterCoc.value = params.characterCoc
  const o = params.occlusion
  u.occlusion.value = o.enabled ? 1 : 0
  u.tolerance.value = o.tolerance
  u.softness.value = Math.max(o.softness, 1e-4)
  o.styles.forEach((s, i) => {
    ;(u.styleA.array[i] as THREE.Vector4).set(s.mode, s.clarity, s.density, s.detail)
    ;(u.styleB.array[i] as THREE.Vector4).set(s.highlight, s.ripple, s.reflection, s.reflectionBlur)
    ;(u.styleC.array[i] as THREE.Vector4).set(s.reflectionRipple, ...s.waterColor)
  })
  u.waterPoint.value.set(o.water.point.x, o.water.point.y)
  u.waterNormal.value.set(o.water.normal.x, o.water.normal.y)
  u.up.value.set(...o.water.up)
  u.charHeight.value = Math.max(o.height, 1)
  u.focal.value = o.focal
  return changed || kernelChanged
}
