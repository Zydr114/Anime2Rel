import { describe, expect, it } from 'vitest'
import { DEFAULT_MODEL_ID, getModel, hasModelSource, MODEL_IDS, MODELS, modelPrecisions, modelUrls, PART_SIZE, partNames, planAttempts } from './models'

describe('partNames', () => {
  it('keeps small files whole and numbers the parts of large ones', () => {
    expect(partNames('a.onnx', 10, 20)).toEqual(['a.onnx'])
    expect(partNames('a.onnx', 20, 20)).toEqual(['a.onnx'])
    expect(partNames('a.onnx', 41, 20)).toEqual(['a.onnx.000', 'a.onnx.001', 'a.onnx.002'])
  })

  it('splits every model into files below the Cloudflare Pages limit', () => {
    expect(PART_SIZE).toBeLessThanOrEqual(25 * 1024 * 1024)
    for (const id of MODEL_IDS) {
      const m = MODELS[id]
      expect(Object.keys(m.variants).length).toBeGreaterThan(0)
      for (const variant of Object.values(m.variants)) {
        expect(variant.size).toBeGreaterThan(0)
        expect(variant.sha256).toMatch(/^[0-9a-f]{64}$/)
      }
    }
  })
})

describe('model registry', () => {
  it('defaults to a metric depth model and registers both metric and relative options', () => {
    expect(getModel(DEFAULT_MODEL_ID).depthType).toBe('metric')
    expect(getModel('depth-anything-v2-metric-indoor-small').maxDepth).toBe(20)
    expect(getModel('depth-anything-v2-metric-outdoor-small').maxDepth).toBe(80)
    expect(getModel('depth-anything-v2-small').depthType).toBe('relative')
    expect(modelPrecisions('depth-anything-v2-metric-indoor-small')).toEqual(['fp16', 'int8', 'fp32'])
    expect(modelPrecisions('depth-anything-v2-metric-outdoor-small')).toEqual(['fp32'])
  })
})

describe('modelUrls', () => {
  it('builds self-hosted part URLs relative to the site base', () => {
    const rel = getModel('depth-anything-v2-small')
    const urls = modelUrls('depth-anything-v2-small', 'fp16', 'self', 'https://example.com/app/')
    expect(urls).toHaveLength(3)
    expect(urls[0]).toBe(`https://example.com/app/models/depth-anything-v2-small/${rel.revision.slice(0, 8)}/model_fp16.onnx.000`)

    const indoor = getModel('depth-anything-v2-metric-indoor-small')
    const indoorUrls = modelUrls('depth-anything-v2-metric-indoor-small', 'fp16', 'self', 'https://example.com/app/')
    expect(indoorUrls).toHaveLength(3)
    expect(indoorUrls[0]).toBe(`https://example.com/app/models/depth-anything-v2-metric-indoor-small/${indoor.revision.slice(0, 8)}/model_fp16.onnx.000`)
  })

  it('builds remote URLs and falls back to Hugging Face when ModelScope is unavailable', () => {
    const rel = getModel('depth-anything-v2-small')
    expect(hasModelSource('depth-anything-v2-small', 'modelscope')).toBe(true)
    expect(modelUrls('depth-anything-v2-small', 'q4f16', 'hf', 'https://example.com/')).toEqual([
      `https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/${rel.revision}/onnx/model_q4f16.onnx`,
    ])
    expect(modelUrls('depth-anything-v2-small', 'q4f16', 'modelscope', 'https://example.com/')).toEqual([
      'https://modelscope.cn/models/onnx-community/depth-anything-v2-small/resolve/master/onnx/model_q4f16.onnx',
    ])

    const indoor = getModel('depth-anything-v2-metric-indoor-small')
    expect(hasModelSource('depth-anything-v2-metric-indoor-small', 'modelscope')).toBe(false)
    expect(modelUrls('depth-anything-v2-metric-indoor-small', 'fp16', 'modelscope', 'https://example.com/')).toEqual([
      `https://huggingface.co/${indoor.repo}/resolve/${indoor.revision}/onnx/model_fp16.onnx`,
    ])

    const outdoor = getModel('depth-anything-v2-metric-outdoor-small')
    expect(modelUrls('depth-anything-v2-metric-outdoor-small', 'fp32', 'hf', 'https://example.com/')).toEqual([
      `https://huggingface.co/${outdoor.repo}/resolve/${outdoor.revision}/depth_anything_v2_metric_vkitti_vits_518.onnx`,
    ])
  })
})

describe('planAttempts', () => {
  const full = { webgpu: true, shaderF16: true }

  it('walks the fallback chain automatically for relative models', () => {
    expect(planAttempts('depth-anything-v2-small', 'auto', 'auto', full)).toEqual([
      { modelId: 'depth-anything-v2-small', device: 'webgpu', precision: 'q4f16' },
      { modelId: 'depth-anything-v2-small', device: 'webgpu', precision: 'fp16' },
      { modelId: 'depth-anything-v2-small', device: 'webgpu', precision: 'q4' },
      { modelId: 'depth-anything-v2-small', device: 'wasm', precision: 'q4' },
    ])
  })

  it('walks the fallback chain automatically for metric models', () => {
    expect(planAttempts('depth-anything-v2-metric-indoor-small', 'auto', 'auto', full)).toEqual([
      { modelId: 'depth-anything-v2-metric-indoor-small', device: 'webgpu', precision: 'fp16' },
      { modelId: 'depth-anything-v2-metric-indoor-small', device: 'webgpu', precision: 'fp32' },
      { modelId: 'depth-anything-v2-metric-indoor-small', device: 'wasm', precision: 'int8' },
      { modelId: 'depth-anything-v2-metric-indoor-small', device: 'wasm', precision: 'fp32' },
    ])
    expect(planAttempts('depth-anything-v2-metric-indoor-small', 'auto', 'auto', { webgpu: true, shaderF16: false })).toEqual([
      { modelId: 'depth-anything-v2-metric-indoor-small', device: 'webgpu', precision: 'fp32' },
      { modelId: 'depth-anything-v2-metric-indoor-small', device: 'wasm', precision: 'int8' },
      { modelId: 'depth-anything-v2-metric-indoor-small', device: 'wasm', precision: 'fp32' },
    ])
    expect(planAttempts('depth-anything-v2-metric-outdoor-small', 'auto', 'auto', full)).toEqual([
      { modelId: 'depth-anything-v2-metric-outdoor-small', device: 'webgpu', precision: 'fp32' },
      { modelId: 'depth-anything-v2-metric-outdoor-small', device: 'wasm', precision: 'fp32' },
    ])
  })

  it('skips f16 models without shader-f16 and WebGPU entirely when unavailable', () => {
    expect(planAttempts('depth-anything-v2-small', 'auto', 'auto', { webgpu: true, shaderF16: false })).toEqual([
      { modelId: 'depth-anything-v2-small', device: 'webgpu', precision: 'q4' },
      { modelId: 'depth-anything-v2-small', device: 'wasm', precision: 'q4' },
    ])
    expect(planAttempts('depth-anything-v2-small', 'auto', 'auto', { webgpu: false, shaderF16: false })).toEqual([
      { modelId: 'depth-anything-v2-small', device: 'wasm', precision: 'q4' },
    ])
  })

  it('respects explicit choices and falls back to auto when a precision is unsupported by the model', () => {
    expect(planAttempts('depth-anything-v2-small', 'wasm', 'int8', full)).toEqual([{ modelId: 'depth-anything-v2-small', device: 'wasm', precision: 'int8' }])
    expect(planAttempts('depth-anything-v2-small', 'webgpu', 'auto', { webgpu: false, shaderF16: false })).toEqual([])
    expect(planAttempts('depth-anything-v2-small', 'auto', 'fp16', { webgpu: true, shaderF16: false })).toEqual([
      { modelId: 'depth-anything-v2-small', device: 'wasm', precision: 'fp16' },
    ])
    // q4f16 is not a variant of metric-outdoor, so it falls back to that model's automatic order
    expect(planAttempts('depth-anything-v2-metric-outdoor-small', 'wasm', 'q4f16', full)).toEqual([
      { modelId: 'depth-anything-v2-metric-outdoor-small', device: 'wasm', precision: 'fp32' },
    ])
  })
})
