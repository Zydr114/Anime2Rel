import { describe, expect, it } from 'vitest'
import { PSEUDO_SCALE } from '@/algo/camera'
import { DEFAULT_LIGHTING, newDirectionalLight, newPointLight, type Light } from '@/lighting/model'
import { backgroundRelightParams } from './bgRelight'
import { DEFAULT_FUSION } from './model'
import { fusionParams } from './params'

describe('backgroundRelightParams', () => {
  const size = { width: 1000, height: 800 }
  const center = { x: 500, y: 400 }

  it('disables relighting when toggled off, strength is zero, or there is no illumination', () => {
    const sun = newDirectionalLight(1)
    const off = backgroundRelightParams({
      backgroundRelight: { enabled: false, strength: 0.8, shadow: 0.5, specular: 0.2 },
      lighting: { ...DEFAULT_LIGHTING, lights: [sun] },
      fovDeg: 60,
      size,
      ambient: undefined,
      center,
      depth: 0.5,
      depthScale: PSEUDO_SCALE,
    })
    expect(off.enabled).toBe(false)

    const noLight = backgroundRelightParams({
      backgroundRelight: { enabled: true, strength: 0.8, shadow: 0.5, specular: 0.2 },
      lighting: { ...DEFAULT_LIGHTING, lights: [] },
      fovDeg: 60,
      size,
      ambient: undefined,
      center,
      depth: 0.5,
      depthScale: PSEUDO_SCALE,
    })
    expect(noLight.enabled).toBe(false)
    expect(noLight.mainLightIndex).toBe(-1)

    const zeroStrength = backgroundRelightParams({
      backgroundRelight: { enabled: true, strength: 0, shadow: 0.5, specular: 0.2 },
      lighting: { ...DEFAULT_LIGHTING, lights: [sun] },
      fovDeg: 60,
      size,
      ambient: undefined,
      center,
      depth: 0.5,
      depthScale: PSEUDO_SCALE,
    })
    expect(zeroStrength.enabled).toBe(false)
  })

  it('synchronizes light geometry, attenuation reference distance, and SH normalization with character fusionParams', () => {
    const sun: Light = { ...newDirectionalLight(0.8), direction: [0.5, 0.5, 0.70710678], color: [1, 0.9, 0.8], softness: 0.2 }
    const lamp: Light = { ...newPointLight({ x: 300, y: 250, depth: 0.6 }, 1.2), color: [0.6, 0.8, 1], softness: 0.4 }
    const disabled: Light = { ...newDirectionalLight(5), enabled: false }
    const lighting = { ...DEFAULT_LIGHTING, lights: [disabled, sun, lamp], ambient: 0.8 }
    const ambient = new Float64Array(27)
    ambient[0] = 0.4
    ambient[1] = 0.4
    ambient[2] = 0.4

    const bg = backgroundRelightParams({
      backgroundRelight: { enabled: true, strength: 0.7, shadow: 0.6, specular: 0.3 },
      lighting,
      fovDeg: 55,
      size,
      ambient,
      center,
      depth: 0.5,
      depthScale: PSEUDO_SCALE,
    })
    const ch = fusionParams({
      fusion: DEFAULT_FUSION,
      lighting,
      fovDeg: 55,
      size,
      background: null,
      stats: null,
      ambient,
      center,
      depth: 0.5,
      depthScale: PSEUDO_SCALE,
    })

    expect(bg.enabled).toBe(true)
    expect(bg.lights).toHaveLength(2)
    expect(bg.referenceDistance).toBeCloseTo(ch.referenceDistance, 6)
    expect(bg.lights[0]).toEqual(ch.lights[0])
    expect(bg.lights[1]).toEqual(ch.lights[1])
    for (let i = 0; i < 3; i++) expect(bg.inverseReference[i]).toBeCloseTo(ch.inverseReference[i], 5)
    expect(bg.specular).toBeGreaterThan(0)
  })

  it('selects the brightest light at the reference center as mainLightIndex for background depth shadows', () => {
    const dimSun = newDirectionalLight(0.2)
    const brightLamp = newPointLight({ x: 520, y: 400, depth: 0.5 }, 2.0)
    const params = backgroundRelightParams({
      backgroundRelight: { enabled: true, strength: 0.8, shadow: 0.7, specular: 0.2 },
      lighting: { ...DEFAULT_LIGHTING, lights: [dimSun, brightLamp] },
      fovDeg: 60,
      size,
      ambient: undefined,
      center,
      depth: 0.5,
      depthScale: PSEUDO_SCALE,
    })
    expect(params.enabled).toBe(true)
    expect(params.mainLightIndex).toBe(1)
  })
})
