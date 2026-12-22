/** 深度模型清单、下载地址与降级链（支持绝对/米制深度与相对深度模型）。 */
import manifest from './models.json'

export type ModelId = keyof typeof manifest.models
export type Precision = 'q4f16' | 'fp16' | 'q4' | 'int8' | 'fp32'
export type DepthType = 'metric' | 'relative'
export type Device = 'webgpu' | 'wasm'
export type ModelSource = 'self' | 'hf' | 'modelscope'

export interface ModelVariant {
  file: string
  size: number
  sha256: string
}

export type ModelInputSpec =
  | { mode: 'dynamic'; shortSide: number; patch: number; maxAspect: number }
  | { mode: 'fixed'; width: number; height: number }

export interface ModelSpec {
  id: ModelId
  name: string
  repo: string
  upstreamUrl: string
  revision: string
  license: string
  depthType: DepthType
  /** 绝对深度模型的最大输出距离（米） */
  maxDepth?: number
  /** 仓库内 ONNX 文件所在子目录（如 'onnx'，根目录为空串） */
  pathPrefix: string
  inputSize: ModelInputSpec
  sources: { hf: boolean; modelscope: boolean }
  gpuOrder: readonly Precision[]
  cpuOrder: readonly Precision[]
  variants: Partial<Record<Precision, ModelVariant>>
}

export const PART_SIZE = manifest.partSize
export const MODELS = manifest.models as unknown as Record<ModelId, ModelSpec>
export const MODEL_IDS = Object.keys(manifest.models) as ModelId[]
export const DEFAULT_MODEL_ID = manifest.defaultModel as ModelId
/** 默认模型定义（向后兼容旧引用） */
export const MODEL = MODELS[DEFAULT_MODEL_ID]
export const PRECISIONS: readonly Precision[] = ['q4f16', 'fp16', 'q4', 'int8', 'fp32']
/** 第一个为默认源：魔搭 ModelScope 国内外都能访问（若所选模型未同步到魔搭则自动回退到 Hugging Face），本站自托管和 Hugging Face 作为备用 */
export const MODEL_SOURCES: readonly ModelSource[] = ['modelscope', 'self', 'hf']

export function isModelId(id: unknown): id is ModelId {
  return typeof id === 'string' && id in MODELS
}

export function getModel(id: ModelId = DEFAULT_MODEL_ID): ModelSpec {
  return MODELS[id] ?? MODELS[DEFAULT_MODEL_ID]
}

export function modelPrecisions(id: ModelId): Precision[] {
  return Object.keys(getModel(id).variants) as Precision[]
}

export function hasModelSource(id: ModelId, source: ModelSource): boolean {
  if (source === 'self') return true
  return getModel(id).sources[source]
}

function remotePath(model: ModelSpec, file: string): string {
  return model.pathPrefix ? `${model.pathPrefix}/${file}` : file
}

/**
 * 远程源的下载地址。Hugging Face 固定到清单中的提交。
 * 魔搭（ModelScope）同步了同名仓库但只有 master 分支，内容由 SHA-256 校验保证。
 * 若该模型未在魔搭同步，则自动回退到 Hugging Face。
 */
function remoteUrl(model: ModelSpec, file: string, source: Exclude<ModelSource, 'self'>): string {
  const path = remotePath(model, file)
  if (source === 'modelscope' && model.sources.modelscope) {
    return `https://modelscope.cn/models/${model.repo}/resolve/master/${path}`
  }
  return `https://huggingface.co/${model.repo}/resolve/${model.revision}/${path}`
}

/** 与 scripts/fetch-models.mjs 中的 partNames 保持一致。 */
export function partNames(file: string, size: number, partSize: number): string[] {
  const count = Math.ceil(size / partSize)
  if (count <= 1) return [file]
  return Array.from({ length: count }, (_, i) => `${file}.${String(i).padStart(3, '0')}`)
}

/** 某个模型的指定精度在指定来源下的分片地址；远程来源只有一个完整文件。 */
export function modelUrls(modelId: ModelId, precision: Precision, source: ModelSource, siteBase: string): string[] {
  const model = getModel(modelId)
  const v = model.variants[precision]
  if (!v) throw new Error(`模型 ${modelId} 不支持精度 ${precision}`)
  if (source === 'self') {
    const dir = new URL(`models/${model.name}/${model.revision.slice(0, 8)}/`, siteBase).href
    return partNames(v.file, v.size, PART_SIZE).map((n) => dir + n)
  }
  return [remoteUrl(model, v.file, source)]
}

export interface Attempt {
  modelId: ModelId
  device: Device
  precision: Precision
}

export interface DeviceCaps {
  webgpu: boolean
  shaderF16: boolean
}

const needsF16 = (p: Precision) => p === 'q4f16' || p === 'fp16'

/**
 * 按模型、用户偏好和设备能力生成尝试顺序。
 * 若用户指定的精度在当前模型中不存在，则回退到该模型的自动顺序。
 */
export function planAttempts(modelId: ModelId, device: Device | 'auto', precision: Precision | 'auto', caps: DeviceCaps): Attempt[] {
  const model = getModel(modelId)
  const effectivePrecision: Precision | 'auto' = precision !== 'auto' && model.variants[precision] ? precision : 'auto'
  const out: Attempt[] = []
  if (caps.webgpu && device !== 'wasm') {
    const list = effectivePrecision === 'auto' ? model.gpuOrder : [effectivePrecision]
    for (const p of list) {
      if (model.variants[p] && (!needsF16(p) || caps.shaderF16)) out.push({ modelId: model.id, device: 'webgpu', precision: p })
    }
  }
  if (device !== 'webgpu') {
    const list = effectivePrecision === 'auto' ? model.cpuOrder : [effectivePrecision]
    for (const p of list) {
      if (model.variants[p]) out.push({ modelId: model.id, device: 'wasm', precision: p })
    }
  }
  return out
}
