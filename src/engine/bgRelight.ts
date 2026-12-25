/**
 * 背景实时同步重光照的 TSL 节点：使用背景的深度、重建法线与天空遮罩，
 * 结合与立绘相同的光源和环境球谐对背景进行比值式重打光、高光响应与深度感知屏幕空间阴影。
 */
import * as THREE from 'three/webgpu'
import { abs, dot, float, Fn, If, length, Loop, max, min, mix, normalize, pow, saturate, select, smoothstep, step, uniform, vec2, vec3 } from 'three/tsl'
import { DEPTH_SHIFT } from '@/focus/dof'
import type { BackgroundRelightParams } from '@/fusion/bgRelight'
import { FUSION_LIGHTS } from '@/fusion/params'
import { sampleLevel } from './dof'
import { evalSh, type FloatNode, type Vec2Node, type Vec3Node, type Vec4Node } from './nodes'

const LUMA = vec3(0.2126, 0.7152, 0.0722)
/** 背景深度感知屏幕空间阴影的步进次数 */
const BG_SHADOW_STEPS = 8

export interface BackgroundRelightInput {
  /** 原始线性背景色 */
  color: Vec3Node
  /** 文档像素坐标 */
  p: Vec2Node
  /** 整幅图像 UV（用于采样深度与法线） */
  uv: Vec2Node
  docSize: THREE.UniformNode<'vec2', THREE.Vector2>
  /** 背景边缘对齐深度 [0,1] */
  depth: FloatNode
  /** 背景平滑深度纹理（r = 引导分辨率逆深度，g = 天空遮罩），用于无噪点深度阴影步进 */
  aux: THREE.TextureNode
  /** 背景天空遮罩 [0,1] */
  sky: FloatNode
  /** 背景相机空间法线 RGBA8（rgb = n·0.5 + 0.5，a = 置信度） */
  normal: Vec4Node
  /** 是否有可用的背景深度 */
  hasBgDepth: FloatNode
}

export function createBackgroundRelightNode(input: BackgroundRelightInput) {
  const v3 = () => uniform(new THREE.Vector3())
  const u = {
    enabled: uniform(0),
    strength: uniform(0),
    shadow: uniform(0),
    specular: uniform(0),
    focal: uniform(1),
    /** 深度校准 1/z = a·d + b 的 a、b 与 1/far */
    depthScale: uniform(new THREE.Vector3(1, DEPTH_SHIFT, 0)),
    referenceDistance: uniform(1),
    inverseReference: uniform(new THREE.Vector3(1, 1, 1)),
    mainLightIndex: uniform(-1),
    sh: Array.from({ length: 9 }, v3),
    lights: Array.from({ length: FUSION_LIGHTS }, () => ({
      type: uniform(0),
      vector: uniform(new THREE.Vector3(0, 0, 1)),
      color: v3(),
      softness: uniform(0),
    })),
  }

  const node = Fn(() => {
    const base = input.color
    const out = base.toVar()
    const surfaceMask = float(1).sub(input.sky).mul(input.hasBgDepth)

    If(u.enabled.greaterThan(0.5).and(surfaceMask.greaterThan(0.001)), () => {
      const half = input.docSize.mul(0.5)
      const invZ = max(input.depth.mul(u.depthScale.x).add(u.depthScale.y), max(u.depthScale.z, 1e-6))
      const z = float(1).div(invZ)
      const ray = vec3(input.p.x.sub(half.x).div(u.focal), half.y.sub(input.p.y).div(u.focal), -1)
      const P = ray.mul(z)
      const V = normalize(P.negate())

      // 低置信度深度边界处法线平滑回退到朝向相机，避免深度不连续处出现杂斑
      const rawN = input.normal.rgb.mul(2).sub(1)
      const conf = saturate(input.normal.a.mul(1.5))
      const N = normalize(mix(vec3(0, 0, 1), rawN, conf))

      // 主光源方向（用于深度感知屏幕空间阴影）
      const bgShadow = float(1).toVar()
      If(u.shadow.greaterThan(0.001).and(u.mainLightIndex.greaterThanEqual(0)), () => {
        // 取出主光源的 3D 方向与距离
        let mainDir: Vec3Node = vec3(0, 0, 1)
        let mainDist: FloatNode = z.mul(0.5)
        u.lights.forEach((l, i) => {
          const isMain = abs(u.mainLightIndex.sub(i)).lessThan(0.5)
          const toL = l.vector.sub(P)
          const d = length(toL)
          const dir = normalize(mix(l.vector, toL.div(max(d, 1e-6)), l.type))
          mainDir = select(isMain, dir, mainDir)
          mainDist = select(isMain, mix(z.mul(0.35), min(d, z.mul(0.5)), l.type), mainDist)
        })

        // 仅在朝向主光源的表面上投射屏幕空间深度阴影
        const ndl = dot(N, mainDir)
        If(ndl.greaterThan(0.02), () => {
          const maxLen = max(min(mainDist.mul(0.4), z.mul(0.18)), 1e-3)
          const stepLen = maxLen.div(BG_SHADOW_STEPS)
          const occ = float(0).toVar()
          // 厚度上限：防止近景物体把无限长的影子投到极远背景上
          const maxThickness = invZ.mul(0.35).add(0.04)
          const bias = invZ.mul(0.015).add(0.003)

          Loop(BG_SHADOW_STEPS, ({ i }) => {
            const t = float(i).add(0.75).mul(stepLen)
            const Q = P.add(mainDir.mul(t))
            const qz = Q.z.negate()
            If(qz.greaterThan(1e-3), () => {
              const qUV = vec2(
                float(0.5).add(Q.x.div(qz).mul(u.focal).div(input.docSize.x)),
                float(0.5).sub(Q.y.div(qz).mul(u.focal).div(input.docSize.y)),
              )
              const inBounds = step(0, qUV.x).mul(step(qUV.x, 1)).mul(step(0, qUV.y)).mul(step(qUV.y, 1))
              const auxSample = sampleLevel(input.aux, qUV, 0)
              const invZBg = max(auxSample.r.mul(u.depthScale.x).add(u.depthScale.y), max(u.depthScale.z, 1e-6))
              const invZQ = float(1).div(qz)
              const diff = invZBg.sub(invZQ)
              const hit = smoothstep(bias, bias.mul(3), diff)
                .mul(float(1).sub(smoothstep(maxThickness.mul(0.6), maxThickness, diff)))
                .mul(float(1).sub(auxSample.g))
                .mul(inBounds)
              // 越远处的遮挡越柔和，按步进位置淡出
              const fade = float(1).sub(float(i).div(BG_SHADOW_STEPS).mul(0.5))
              occ.assign(max(occ, hit.mul(fade)))
            })
          })
          bgShadow.assign(float(1).sub(occ.mul(u.shadow)))
        })
      })

      // 同步计算环境球谐 + 全部光源（与立绘重光照公式一致）
      let irradiance: Vec3Node = max(evalSh(u.sh, N), vec3(0))
      let specLight: Vec3Node = vec3(0)
      u.lights.forEach((l, i) => {
        const toLight = l.vector.sub(P)
        const dist = length(toLight)
        const point = l.type
        const dir = normalize(mix(l.vector, toLight.div(max(dist, 1e-6)), point))
        const r = dist.div(u.referenceDistance)
        const shadowed = select(abs(u.mainLightIndex.sub(i)).lessThan(0.5), bgShadow, float(1))
        const color = l.color.mul(mix(1, float(1).div(r.mul(r).add(1)), point)).mul(shadowed)
        const x = dot(N, dir)
        const wrap = max(x.add(l.softness).div(l.softness.add(1)), 0)
        irradiance = irradiance.add(color.mul(wrap))

        const hVec = normalize(dir.add(V))
        const shininess = mix(48, 12, l.softness)
        const specNorm = shininess.add(8).div(48)
        const frontFacing = smoothstep(0, 0.15, x)
        specLight = specLight.add(color.mul(pow(max(dot(N, hVec), 0), shininess)).mul(specNorm).mul(frontFacing))
      })

      const shadowFloor = mix(0.25, 0.04, u.shadow)
      const ratio = irradiance.mul(u.inverseReference).clamp(shadowFloor, 3.5)
      const mask = u.strength.mul(surfaceMask)
      const bgLuma = max(dot(base, LUMA), 0.08)
      const spec = specLight.mul(u.specular.mul(mask).mul(bgLuma).mul(0.5))
      const relit = base.mul(mix(vec3(1), ratio, mask)).add(spec)
      out.assign(max(relit, vec3(0)))
    })

    return out
  })

  return { uniforms: u, color: node() }
}

export type BackgroundRelightUniforms = ReturnType<typeof createBackgroundRelightNode>['uniforms']

export function applyBackgroundRelightParams(u: BackgroundRelightUniforms, params: BackgroundRelightParams | null, allow: boolean): void {
  const active = allow && !!params?.enabled
  u.enabled.value = active ? 1 : 0
  if (!params) return
  u.strength.value = params.strength
  u.shadow.value = params.shadow
  u.specular.value = params.specular
  u.focal.value = Math.max(params.focal, 1)
  u.depthScale.value.set(params.depthScale.a, params.depthScale.b, 1 / params.depthScale.far)
  u.referenceDistance.value = Math.max(params.referenceDistance, 1e-4)
  u.inverseReference.value.set(...params.inverseReference)
  u.mainLightIndex.value = params.mainLightIndex
  u.sh.forEach((node, k) => node.value.set(params.ambient[k * 3], params.ambient[k * 3 + 1], params.ambient[k * 3 + 2]))
  u.lights.forEach((node, i) => {
    const l = params.lights[i]
    node.type.value = l?.type ?? 0
    node.vector.value.set(...(l?.vector ?? [0, 0, 1]))
    node.color.value.set(...(l?.color ?? [0, 0, 0]))
    node.softness.value = l?.softness ?? 0
  })
}
