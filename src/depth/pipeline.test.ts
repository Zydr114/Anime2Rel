import { describe, expect, it } from 'vitest'
import { sceneDepth } from '@/algo/camera'
import { guideSize, metricToInverse, modelInputSize, modelInputSizeFor, normalizeDepth, NEUTRAL_GRAY, postprocess, toGuide, toModelInput } from './pipeline'

describe('modelInputSize', () => {
  it('scales the short side to 518 and rounds the long side to a multiple of 14', () => {
    expect(modelInputSize(3072, 4096)).toEqual({ width: 518, height: 686 })
    expect(modelInputSize(4096, 3072)).toEqual({ width: 686, height: 518 })
    expect(modelInputSize(300, 300)).toEqual({ width: 518, height: 518 })
    expect(modelInputSize(1920, 1080)).toEqual({ width: 924, height: 518 })
  })

  it('caps very wide images at 3:1', () => {
    const s = modelInputSize(6000, 1000)
    expect(s.width).toBe(1554)
    expect(s.height % 14).toBe(0)
    expect(s.height).toBeLessThan(518)
  })
})

describe('guideSize', () => {
  it('limits the long edge without upscaling', () => {
    expect(guideSize(3072, 4096)).toEqual({ width: 768, height: 1024 })
    expect(guideSize(640, 480)).toEqual({ width: 640, height: 480 })
  })
})

describe('toGuide / toModelInput', () => {
  it('composites characters over neutral gray and lays out NCHW', () => {
    const rgba = Uint8ClampedArray.from([255, 0, 0, 255, 0, 255, 0, 0])
    const bg = toGuide(rgba, 'background')
    expect(Array.from(bg.alpha)).toEqual([1, 1])
    expect(bg.guide[4]).toBeCloseTo(1)
    const ch = toGuide(rgba, 'character')
    expect(Array.from(ch.alpha)).toEqual([1, 0])
    expect(ch.guide[3]).toBeCloseTo(NEUTRAL_GRAY / 255)
    expect(ch.guide[4]).toBeCloseTo(NEUTRAL_GRAY / 255)
    const t = toModelInput(ch.guide, { width: 2, height: 1 })
    expect(t[0]).toBeCloseTo((1 - 0.485) / 0.229)
    expect(t[2]).toBeCloseTo((0 - 0.456) / 0.224)
  })
})

describe('normalizeDepth', () => {
  it('maps the 1st and 99th percentiles to 0 and 1', () => {
    const raw = Float32Array.from({ length: 1001 }, (_, i) => i)
    const n = normalizeDepth(raw)
    expect(n[10]).toBeCloseTo(0, 5)
    expect(n[990]).toBeCloseTo(1, 5)
    expect(n[0]).toBe(0)
    expect(n[1000]).toBe(1)
  })

  it('only counts opaque pixels for characters', () => {
    const raw = Float32Array.from([100, 100, 0, 1, 2])
    const alpha = Float32Array.from([0, 0, 1, 1, 1])
    const n = normalizeDepth(raw, alpha)
    expect(n[2]).toBeCloseTo(0, 1)
    expect(n[4]).toBeCloseTo(1, 1)
  })
})

describe('postprocess', () => {
  it('produces maps of the guide size with finite values', () => {
    const model = { width: 28, height: 14 }
    const raw = Float32Array.from({ length: 28 * 14 }, (_, i) => Math.floor(i / 28))
    const size = { width: 56, height: 28 }
    const { guide, alpha } = toGuide(new Uint8ClampedArray(56 * 28 * 4).fill(200), 'background')
    const out = postprocess('background', raw, model, undefined, { size, guide, alpha })
    expect(out.depth.length).toBe(56 * 28)
    expect(out.coef.length).toBe(56 * 28 * 4)
    expect(out.normal.length).toBe(56 * 28 * 4)
    expect(out.sky?.length).toBe(56 * 28)
    expect(out.depth.every((v) => v >= 0 && v <= 1)).toBe(true)
    // 越往下越近
    expect(out.depth[27 * 56 + 10]).toBeGreaterThan(out.depth[10])
    expect(out.depthType).toBe('relative')
    expect(out.metricScale).toBeUndefined()
  })

  it('uses direct metric depth in meters without relative remapping when depthType is metric', () => {
    const model = { width: 28, height: 14 }
    // 上方远（12 m），下方近（2 m）
    const raw = Float32Array.from({ length: 28 * 14 }, (_, i) => {
      const y = Math.floor(i / 28)
      return 12 - (y / 13) * 10
    })
    const size = { width: 56, height: 28 }
    const { guide, alpha } = toGuide(new Uint8ClampedArray(56 * 28 * 4).fill(200), 'background')
    const out = postprocess('background', raw, model, undefined, { size, guide, alpha }, { depthType: 'metric', maxDepth: 20 })
    expect(out.depthType).toBe('metric')
    expect(out.metricScale).toBeDefined()
    expect(out.metricScale!.b).toBe(0)
    expect(out.metricRange).toBeDefined()
    expect(out.metricRange!.min).toBeCloseTo(2, 0)
    expect(out.metricRange!.max).toBeCloseTo(12, 0)
    expect(out.depth.every((v) => v >= 0 && v <= 1)).toBe(true)
    // 下方（2 m）的逆深度大于上方（12 m）
    expect(out.depth[27 * 56 + 10]).toBeGreaterThan(out.depth[10])
    // 经 metricScale 还原后应接近真实米数
    const nearMeters = sceneDepth(out.depth[27 * 56 + 10], out.metricScale!)
    const farMeters = sceneDepth(out.depth[10], out.metricScale!)
    expect(nearMeters).toBeCloseTo(2, 0)
    expect(farMeters).toBeCloseTo(12, 0)
  })

  it('detects sky and flattens sky normals for metric depth even when sky inverse depth exceeds 0.1', () => {
    const model = { width: 28, height: 28 }
    // 上半部分天空 12–14 m（相对近处 2 m 时逆深度约为 0.14–0.17 > 0.1），下半部分地面从 6 m 到 2 m
    const raw = Float32Array.from({ length: 28 * 28 }, (_, i) => {
      const y = Math.floor(i / 28)
      return y < 12 ? 14 - (y / 12) * 2 : 6 - ((y - 12) / 15) * 4
    })
    const size = { width: 56, height: 56 }
    const rgba = new Uint8ClampedArray(56 * 56 * 4)
    for (let y = 0; y < 56; y++) {
      for (let x = 0; x < 56; x++) {
        const i = (y * 56 + x) * 4
        if (y < 24) {
          rgba.set([160, 195, 235, 255], i)
        } else {
          const c = ((x >> 1) + (y >> 1)) & 1 ? 150 : 70
          rgba.set([c, c + 20, c - 20, 255], i)
        }
      }
    }
    const { guide, alpha } = toGuide(rgba, 'background')
    const out = postprocess('background', raw, model, undefined, { size, guide, alpha }, { depthType: 'metric', maxDepth: 20 })
    const skyIdx = 4 * 56 + 28
    const groundIdx = 48 * 56 + 28
    expect(out.depth[skyIdx]).toBeGreaterThan(0.1)
    expect(out.sky![skyIdx]).toBeGreaterThan(0.9)
    expect(out.sky![groundIdx]).toBeLessThan(0.05)
    // 天空法线朝向相机 (0, 0, 1) 且置信度接近 0
    expect(out.normal[skyIdx * 4 + 2]).toBeGreaterThan(240)
    expect(out.normal[skyIdx * 4 + 3]).toBeLessThan(20)
  })
})

describe('modelInputSizeFor', () => {
  it('supports both dynamic and fixed input size specs', () => {
    expect(modelInputSizeFor(1920, 1080, { mode: 'dynamic', shortSide: 518, patch: 14, maxAspect: 3 })).toEqual({ width: 924, height: 518 })
    expect(modelInputSizeFor(1920, 1080, { mode: 'fixed', width: 518, height: 518 })).toEqual({ width: 518, height: 518 })
  })
})

describe('metricToInverse', () => {
  it('preserves exact metric distances via sceneDepth and clamps invalid values', () => {
    const raw = Float32Array.from([1, 2, 4, 8, 16, Number.NaN, -5])
    const { inverse, scale, range } = metricToInverse(raw, 20)
    expect(scale.b).toBe(0)
    expect(scale.far).toBeLessThanOrEqual(20)
    expect(sceneDepth(inverse[1], scale)).toBeCloseTo(2, 4)
    expect(sceneDepth(inverse[2], scale)).toBeCloseTo(4, 4)
    expect(sceneDepth(inverse[3], scale)).toBeCloseTo(8, 4)
    expect(sceneDepth(inverse[4], scale)).toBeCloseTo(16, 4)
    expect(Number.isFinite(inverse[5])).toBe(true)
    expect(Number.isFinite(inverse[6])).toBe(true)
    expect(range.min).toBeGreaterThan(0)
    expect(range.max).toBeLessThanOrEqual(20)
  })
})
