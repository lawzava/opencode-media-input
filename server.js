import { createHash, randomUUID } from "node:crypto"
import * as zlib from "node:zlib"
import { promisify } from "node:util"
import { chatVideo, mp4, sample } from "./media.js"

const text = text => ({ type: "text", text })
const key = e => JSON.stringify([e.sessionID, e.model.providerID, e.model.id, e.model.variant])
const protectedModel = /gemini|generate-content|google-vertex/i

function route(model, options) {
  const { providerID, id, modelID, family, name, package: pkg = "" } = model
  const identity = [providerID, id, modelID, family, name].join(" ")
  const names = [identity, model.canonical, pkg].join(" ")
  if (protectedModel.test(names)) return
  const supports = kind => model.capabilities.input.some(s => s === kind || s.startsWith(`${kind}/`))
  const api = options.routes?.[`${providerID}/${id}`] ??
    (/\bmimo\b/i.test(names) ? "chat" : /\bmuse\b/i.test(names) ? "responses" : undefined)
  if (api === "off") return
  if (/claude|anthropic/i.test(identity)) return supports("image") ? { claude: true, audio: false } : undefined
  if (/claude|anthropic/i.test(names)) return
  const chat = /\/(?:chat|chat-completions|openai-compatible)$/.test(pkg)
  const responses = /\/(?:responses|openai|meta)$/.test(pkg)
  if (supports("video")) {
    if (api === "chat" && !responses && !pkg.includes("interactions")) return { api, audio: supports("audio") }
    if (api === "responses" && !chat) return { api }
  } else if (supports("image")) {
    // OpenCode filters audio out of Chat Completions after the context hook.
    return { audio: supports("audio") && (responses || (!chat && api === "responses")) }
  }
}

function inline(part, limit) {
  const source = part.media?.source
  if (source?.type === "bytes") {
    if (source.data.byteLength > limit) throw new RangeError()
    if (source.data.byteLength) return Buffer.from(source.data)
  }
  const data = source?.type === "base64" ? source.data : part.uri?.replace(/^data:[^,]*;base64,/i, "")
  if (data?.length > 4 * Math.ceil(limit / 3)) throw new RangeError()
  if (!data || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error()
  const bytes = Buffer.from(data, "base64")
  if (bytes.length > limit) throw new RangeError()
  return bytes
}

function remember(cache, key, value, size, limit, entries) {
  if (size > limit) return
  cache.set(key, { value, size })
  let total = 0
  for (const entry of cache.values()) total += entry.size
  for (const [oldest, entry] of cache) {
    if (cache.size <= entries && total <= limit) break
    total -= entry.size
    cache.delete(oldest)
  }
}

async function chatMedia(bytes, hash, mime, audio, { cache, limit }) {
  const key = `${audio ? "audio" : mime === "video/mp4" ? "mp4" : "video"}:${hash}`
  if (cache.has(key)) return cache.get(key).value ?? bytes
  const { result, fallback } = audio
    ? { result: await mp4(bytes, true, limit) }
    : await chatVideo(bytes, limit, mime === "video/mp4")
  if (fallback) return result
  // Remember passthrough without retaining the source. Bound both entries and bytes.
  const value = result === bytes ? null : result
  remember(cache, key, value, value?.length ?? 0, limit, 8)
  return result
}

async function frames(bytes, hash, { claude, frameCache, audio, limit, maxFrames }) {
  if (!claude) return sample(bytes, audio, limit, maxFrames)
  // Claude fingerprints earlier tool results and attachments, including the image bytes.
  if (frameCache.has(hash)) return frameCache.get(hash).value
  const encode = () => sample(bytes, false, limit, Math.min(8, maxFrames), true)
  const parts = await encode().catch(encode)
  parts[0].text += " The soundtrack is not available to this model."
  const size = parts.reduce((sum, part) => sum + Buffer.byteLength(part.data ?? part.text) + (part.timestamp?.length ?? 0), 0)
  remember(frameCache, hash, parts, size, limit, 64)
  return parts
}

async function transform(part, state, callID) {
  const mime = (part.media?.mediaType ?? part.mime ?? "").split(";")[0].toLowerCase()
  const audio = mime.startsWith("audio/")
  if (!mime.startsWith("video/") && !(audio && state.api === "chat" && state.audio)) return [part]
  let bytes
  try {
    bytes = inline(part, state.limit)
  } catch (error) {
    return [text(error instanceof RangeError ? "Media omitted: file exceeds the size limit. No coverage." : "Media requires valid inline data.")]
  }
  const hash = createHash("sha256").update(bytes).digest("hex")
  if (state.claude) {
    // Reserve in history order, even on failure, so later clips cannot displace earlier ones.
    if (state.files.size >= 10 && !state.files.has(hash)) return [text("Video omitted: only the first 10 distinct videos are sampled.")]
    state.files.add(hash)
  }
  if (state.rejected.has(hash)) return [text("Media omitted: provider rejected a previous request with this file.")]
  try {
    if (state.api) {
      if (state.api === "chat") bytes = await chatMedia(bytes, hash, mime, audio, state)
      else if (mime !== "video/mp4") bytes = await mp4(bytes, audio, state.limit)
      const marker = `[media:${randomUUID()}]`
      state.videos.set(marker, { hash, url: `data:video/mp4;base64,${bytes.toString("base64")}` })
      if (part.type !== "file") return [text(marker)]
      // Neither protocol accepts video inside a function result.
      state.extra.push(text(`Media from read call ${callID}:`), text(marker))
      return [text("Read media follows as user input.")]
    }
    const samples = await frames(bytes, hash, state)
    const parts = samples.map(({ mediaType, data, text: note, timestamp }, index) => {
      if (note) return text(note)
      const sourceName = part.filename || part.name || (callID ? `read-${callID}` : `video-${hash.slice(0, 12)}`)
      const name = timestamp && `${sourceName} frame ${index} at ${timestamp}.jpg`
      if (part.type === "file") return { type: "file", mime: mediaType, uri: `data:${mediaType};base64,${data}`, ...(name && { name }) }
      const source = { type: "base64", mediaType, data }
      return { type: "media", media: new part.media.constructor({ source }), ...(name && { filename: name }) }
    })
    state.files.add(hash)
    return parts
  } catch {
    return [text("Media conversion failed: no coverage. Check ffmpeg installation, file format and size or time limits.")]
  }
}

const readResult = p => p.type === "tool-result" && p.name === "read" && p.result.type === "content"
const candidate = p => /^(video|audio)\//i.test(p.media?.mediaType ?? p.mime)
async function rewrite(event, state) {
  const messages = []
  function flush() {
    if (state.extra.length) messages.push({ role: "user", content: state.extra.splice(0) })
  }
  for (const message of event.messages) {
    if (message.role !== "tool") flush()
    const content = []
    for (const part of message.content) {
      if (message.role === "user" && part.type === "media") {
        content.push(...await transform(part, state))
      } else if (readResult(part)) {
        const value = []
        for (const item of part.result.value) {
          if (item.type === "file") value.push(...await transform(item, state, part.id))
          else value.push(item)
        }
        content.push({ ...part, result: { ...part.result, value } })
      } else content.push(part)
    }
    messages.push({ ...message, content })
  }
  flush()
  event.messages = messages
}

async function restore(request, state) {
  const chat = state.api === "chat"
  const path = new URL(request.url).pathname.replace(/\/$/, "")
  if (!path.endsWith(chat ? "/chat/completions" : "/responses")) return request
  const encoding = request.headers.get("content-encoding")?.toLowerCase()
  const codec = encoding === "gzip" ? [zlib.gunzip, zlib.gzip] :
    encoding === "zstd" ? [zlib.zstdDecompress, zlib.zstdCompress] : undefined
  if (!codec && encoding && !["none", "identity"].includes(encoding)) return request
  const raw = Buffer.from(await request.clone().arrayBuffer())
  const body = JSON.parse(codec ? await promisify(codec[0])(raw) : raw)
  let changed = false
  for (const message of (chat ? body.messages : body.input) ?? []) {
    if (message.role !== "user") continue
    // Chat concatenates adjacent text parts, including our placeholder.
    const flattened = chat && typeof message.content === "string"
    const parts = flattened ? message.content.split(/(\[media:[a-f0-9-]{36}\])/g).filter(Boolean).map(text) : message.content
    if (!Array.isArray(parts)) continue
    let replaced = false
    const content = parts.map(part => {
      if (part.type !== (chat ? "text" : "input_text")) return part
      const video = state.videos.get(part.text)
      if (!video) return part
      changed = true
      replaced = true
      state.files.add(video.hash)
      return chat ? { type: "video_url", video_url: { url: video.url } } : { type: "input_video", video_url: video.url }
    })
    if (replaced) message.content = content
  }
  if (!changed) return request
  const json = JSON.stringify(body)
  const headers = new Headers(request.headers)
  headers.delete("content-length")
  return new Request(request, { headers, body: codec ? await promisify(codec[1])(json) : json })
}

export default {
  id: "opencode-media-input",
  async setup(ctx) {
    const options = ctx.options ?? {}
    const limit = options.maxBytes ?? 32 * 1024 * 1024
    const maxFrames = options.maxFrames ?? 16
    if (!Number.isInteger(maxFrames) || maxFrames < 2 || maxFrames > 16) throw new Error("maxFrames must be an integer from 2 to 16")
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("maxBytes must be a positive integer")
    const pending = new Map()
    const cache = new Map()
    const frameCache = new Map()
    const rejected = new Map()
    const sent = new WeakMap()
    function discard(id) {
      const state = pending.get(id)
      if (!state) return
      clearTimeout(state.timer)
      state.videos.clear()
      pending.delete(id)
    }
    async function prepare(event, auxiliary) {
      const id = key(event)
      if (!auxiliary) discard(id)
      if (!event.messages.some(m => m.content.some(p => candidate(p) ||
        (readResult(p) && p.result.value.some(candidate))))) return
      const model = (await ctx.model.list()).data.find(m =>
        m.id === event.model.id && m.providerID === event.model.providerID)
      const mode = model && route(model, options)
      if (!mode || (auxiliary && !mode.claude)) return
      const state = { ...mode, limit, maxFrames, cache, frameCache, videos: new Map(), files: new Set(), extra: [], rejected: rejected.get(id) ?? new Set() }
      await rewrite(event, state)
      if (mode.claude) return
      if (!state.videos.size && !state.files.size) return
      pending.set(id, state)
      state.timer = setTimeout(() => discard(id), 120000).unref()
    }
    await ctx.session.hook("context", event => prepare(event, false))
    await ctx.session.hook("compaction", event => prepare(event, true))
    await ctx.session.hook("generate", event => prepare(event, true))
    await ctx.session.hook("http.request", async event => {
      if (event.kind !== "primary") return
      const state = pending.get(key(event))
      if (!state) return
      if (state.videos.size) event.request = await restore(event.request, state)
      if (state.files.size) sent.set(event.request, state)
    })
    await ctx.session.hook("http.response", event => {
      const state = sent.get(event.request)
      if (!state) return
      const id = key(event)
      if ([400, 413, 415, 422].includes(event.response.status)) {
        for (const hash of state.files) state.rejected.add(hash)
        rejected.set(id, state.rejected)
      }
      if (pending.get(id) === state && event.response.status < 500 && event.response.status !== 429) {
        discard(id)
      }
    })
  },
}
