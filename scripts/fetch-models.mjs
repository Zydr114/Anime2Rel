// 下载深度估计 ONNX 模型到 public/models/，供站点自托管。
//
// 超过 partSize 的文件会切成多个分片（Cloudflare Pages 单文件上限 25 MiB），
// 浏览器端按 src/depth/models.json 中的大小和 SHA-256 拼接、校验。
//
// 环境变量：
//   A2R_MODEL        要下载的模型 id，逗号分隔，支持 default（默认模型）或 all，默认 default
//   A2R_MODELS       要下载的精度，逗号分隔，默认全部；设为 none 跳过（例如 CI）
//   A2R_HF_ENDPOINT  下载源，默认 https://huggingface.co，可改为 https://hf-mirror.com
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'src/depth/models.json'), 'utf8'))
const endpoint = (process.env.A2R_HF_ENDPOINT || 'https://huggingface.co').replace(/\/$/, '')
const wantedModels = (process.env.A2R_MODEL ?? 'default').trim()
const wantedPrecisions = (process.env.A2R_MODELS ?? 'all').trim()

/** 与 src/depth/models.ts 中的 partNames 保持一致。 */
function partNames(file, size, partSize) {
  const count = Math.ceil(size / partSize)
  if (count <= 1) return [file]
  return Array.from({ length: count }, (_, i) => `${file}.${String(i).padStart(3, '0')}`)
}

function complete(outDir, variant) {
  const names = partNames(variant.file, variant.size, manifest.partSize)
  let total = 0
  for (const n of names) {
    const p = join(outDir, n)
    if (!existsSync(p)) return false
    total += statSync(p).size
  }
  return total === variant.size
}

async function download(model, outDir, variant) {
  const remotePath = model.pathPrefix ? `${model.pathPrefix}/${variant.file}` : variant.file
  const url = `${endpoint}/${model.repo}/resolve/${model.revision}/${remotePath}`
  console.log(`[models] 下载 ${url}`)
  const res = await fetch(url)
  if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status} ${url}`)
  const buf = new Uint8Array(variant.size)
  let offset = 0
  let lastLog = 0
  for await (const chunk of res.body) {
    if (offset + chunk.length > buf.length) throw new Error(`文件大小超出预期：${variant.file}`)
    buf.set(chunk, offset)
    offset += chunk.length
    if (offset - lastLog > 8 << 20 || offset === buf.length) {
      lastLog = offset
      process.stdout.write(`\r[models] ${model.id}/${variant.file} ${(offset / 1048576).toFixed(1)} / ${(buf.length / 1048576).toFixed(1)} MiB`)
    }
  }
  process.stdout.write('\n')
  if (offset !== variant.size) throw new Error(`文件大小不符：${variant.file}，期望 ${variant.size}，实际 ${offset}`)
  const sha = createHash('sha256').update(buf).digest('hex')
  if (sha !== variant.sha256) throw new Error(`SHA-256 校验失败：${variant.file}`)
  const names = partNames(variant.file, variant.size, manifest.partSize)
  mkdirSync(outDir, { recursive: true })
  names.forEach((n, i) => writeFileSync(join(outDir, n), buf.subarray(i * manifest.partSize, Math.min(buf.length, (i + 1) * manifest.partSize))))
  console.log(`[models] 已写入 ${names.length} 个文件：${names.join(', ')}`)
}

if (wantedPrecisions === 'none') {
  console.log('[models] A2R_MODELS=none，跳过模型下载')
} else {
  const modelIds =
    wantedModels === 'all'
      ? Object.keys(manifest.models)
      : wantedModels === 'default'
        ? [manifest.defaultModel]
        : wantedModels.split(',').map((s) => s.trim())

  for (const id of modelIds) {
    const model = manifest.models[id]
    if (!model) throw new Error(`未知的模型：${id}，可选 ${Object.keys(manifest.models).join(', ')}`)
    const outDir = join(root, 'public/models', model.name, model.revision.slice(0, 8))
    const keys = wantedPrecisions === 'all' ? Object.keys(model.variants) : wantedPrecisions.split(',').map((s) => s.trim())
    for (const key of keys) {
      const variant = model.variants[key]
      if (!variant) {
        if (wantedModels === 'all') continue
        throw new Error(`模型 ${id} 不支持精度：${key}，可选 ${Object.keys(model.variants).join(', ')}`)
      }
      if (complete(outDir, variant)) continue
      await download(model, outDir, variant)
    }
  }
}
