import { createHash, randomUUID } from "node:crypto"
import * as zlib from "node:zlib"
import { promisify } from "node:util"
import { chatVideo, mp4, soundtrack } from "./media.js"

const text = text => ({ type: "text", text })
const key = e => JSON.stringify([e.sessionID, e.model.providerID, e.model.id, e.model.variant])
const protectedModel = /claude|gemini|generate-content|google-vertex/i
const endpoints = { chat: "/chat/completions", responses: "/responses", messages: "/messages" }

function route(model, options) {
  const { providerID, id, modelID, family, name, package: pkg = "" } = model
  // A gateway named after Kimi or Qwen can serve other models, so those checks skip providerID.
  const modelIdentity = [id, modelID, family, name, model.canonical].join(" ")
  const identity = `${providerID} ${modelIdentity}`
  // Qwen also uses the Anthropic package, so only the identity marks a model as Anthropic's.
  if (protectedModel.test(`${identity} ${pkg}`) || /anthropic/i.test(identity)) return
  const supports = kind => model.capabilities.input.some(s => s === kind || s.startsWith(`${kind}/`))
  const override = options.routes?.[`${providerID}/${id}`]
  if (override === "off") return
  if (/anthropic/i.test(pkg)) {
    return !override && /\bqwen/i.test(modelIdentity) && supports("video") ? { api: "messages" } : undefined
  }
  const chat = /\/(?:chat|chat-completions|openai-compatible)$/.test(pkg)
  const responses = /\/(?:responses|openai|meta)$/.test(pkg)
  const api = override ?? (/\bmimo\b/i.test(identity) || (chat && /\bkimi\b/i.test(modelIdentity)) ? "chat" :
    /\bmuse\b/i.test(identity) ? "responses" : undefined)
  if (supports("video")) {
    if (api === "chat" && !responses && !pkg.includes("interactions")) return { api, audio: supports("audio") }
    if (api === "responses" && !chat) return { api }
  } else if (supports("image") && supports("audio") && (responses || (!chat && api === "responses"))) {
    return { soundtrack: true }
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

async function chatMedia(bytes, hash, mime, audio, { cache, limit }) {
  const key = `${audio ? "audio" : mime === "video/mp4" ? "mp4" : "video"}:${hash}`
  if (cache.has(key)) return cache.get(key) ?? bytes
  const { result, fallback } = audio
    ? { result: await mp4(bytes, true, limit) }
    : await chatVideo(bytes, limit, mime === "video/mp4")
  if (fallback) return result
  // Remember passthrough without retaining the source. Bound both entries and bytes.
  cache.set(key, result === bytes ? null : result)
  let size = 0
  for (const value of cache.values()) size += value?.length ?? 0
  for (const [oldest, value] of cache) {
    if (cache.size <= 8 && size <= limit) break
    size -= value?.length ?? 0
    cache.delete(oldest)
  }
  return result
}

async function soundtrackOnly(part, bytes, hash, { files, limit }) {
  const note = "Video frames not sent: this model has no native video input."
  let data
  try {
    data = (await soundtrack(bytes, limit)).toString("base64")
  } catch {
    return [text(`${note} Soundtrack unavailable: none found, or ffmpeg failed or hit a size or time limit.`)]
  }
  files.add(hash)
  const mediaType = "audio/wav"
  return [text(`${note} Only its soundtrack follows.`), part.type === "file"
    ? { type: "file", mime: mediaType, uri: `data:${mediaType};base64,${data}` }
    : { type: "media", media: new part.media.constructor({ source: { type: "base64", mediaType, data } }) }]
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
  if (state.rejected.has(hash)) return [text("Media omitted: provider rejected a previous request with this file.")]
  if (state.soundtrack) return soundtrackOnly(part, bytes, hash, state)
  try {
    if (state.api === "chat") bytes = await chatMedia(bytes, hash, mime, audio, state)
    else if (mime !== "video/mp4") bytes = await mp4(bytes, audio, state.limit)
    const marker = `[media:${randomUUID()}]`
    state.videos.set(marker, { hash, data: bytes.toString("base64") })
    if (part.type !== "file") return [{ ...text(marker), ...(part.cache && { cache: part.cache }) }]
    // Send read media as user input: Chat and Responses reject video inside a
    // function result, and Messages must not nest it in a tool_result.
    state.extra.push(text(`Media from read call ${callID}:`), text(marker))
    return [text("Read media follows as user input.")]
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

function videoPart(api, data) {
  if (api === "messages") return { type: "video", source: { type: "base64", media_type: "video/mp4", data } }
  const url = `data:video/mp4;base64,${data}`
  return api === "chat" ? { type: "video_url", video_url: { url } } : { type: "input_video", video_url: url }
}

async function restore(request, state) {
  const { api } = state
  const chat = api === "chat"
  const path = new URL(request.url).pathname.replace(/\/$/, "")
  if (!path.endsWith(endpoints[api])) return request
  const encoding = request.headers.get("content-encoding")?.toLowerCase()
  const codec = encoding === "gzip" ? [zlib.gunzip, zlib.gzip] :
    encoding === "zstd" ? [zlib.zstdDecompress, zlib.zstdCompress] : undefined
  if (!codec && encoding && !["none", "identity"].includes(encoding)) return request
  const raw = Buffer.from(await request.clone().arrayBuffer())
  const body = JSON.parse(codec ? await promisify(codec[0])(raw) : raw)
  let changed = false
  for (const message of (api === "responses" ? body.input : body.messages) ?? []) {
    if (message.role !== "user") continue
    // Chat concatenates adjacent text parts, including our placeholder.
    const flattened = chat && typeof message.content === "string"
    const parts = flattened ? message.content.split(/(\[media:[a-f0-9-]{36}\])/g).filter(Boolean).map(text) : message.content
    if (!Array.isArray(parts)) continue
    let replaced = false
    const content = parts.map(part => {
      if (part.type !== (api === "responses" ? "input_text" : "text")) return part
      const video = state.videos.get(part.text)
      if (!video) return part
      changed = true
      replaced = true
      state.files.add(video.hash)
      return { ...videoPart(api, video.data), ...(part.cache_control && { cache_control: part.cache_control }) }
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
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("maxBytes must be a positive integer")
    const pending = new Map()
    const cache = new Map()
    const rejected = new Map()
    const sent = new WeakMap()
    function discard(id) {
      const state = pending.get(id)
      if (!state) return
      clearTimeout(state.timer)
      state.videos.clear()
      pending.delete(id)
    }
    await ctx.session.hook("context", async event => {
      const id = key(event)
      discard(id)
      if (!event.messages.some(m => m.content.some(p => candidate(p) ||
        (readResult(p) && p.result.value.some(candidate))))) return
      const model = (await ctx.model.list()).data.find(m =>
        m.id === event.model.id && m.providerID === event.model.providerID)
      const mode = model && route(model, options)
      if (!mode) return
      const state = { ...mode, limit, cache, videos: new Map(), files: new Set(), extra: [], rejected: rejected.get(id) ?? new Set() }
      await rewrite(event, state)
      if (!state.videos.size && !state.files.size) return
      pending.set(id, state)
      state.timer = setTimeout(() => discard(id), 120000).unref()
    })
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
