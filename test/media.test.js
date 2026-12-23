import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import test from "node:test"
import * as zlib from "node:zlib"
import plugin from "../server.js"
import { mp4 } from "../media.js"

const clip = execFileSync("ffmpeg", [
  "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=5",
  "-f", "lavfi", "-i", "sine", "-t", "1", "-c:v", "libx264",
  "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1",
]).toString("base64")

class Asset {
  constructor({ source }) {
    this.source = source
    this.mediaType = source.mediaType
  }
}
const file = (mediaType = "video/mp4", data = clip) => ({
  type: "media", media: new Asset({ source: { type: "base64", mediaType, data } }),
})
const text = (text) => ({ type: "text", text })

async function setup(id, input, options = {}, pkg) {
  const hooks = {}
  await plugin.setup({
    options, model: { list: async () => ({ data: [{ id, providerID: "test", package: pkg, capabilities: { input } }] }) },
    session: { hook: (key, fn) => { hooks[key] = fn } },
  })
  const scope = { model: { id, providerID: "test" }, sessionID: "s", kind: "primary" }
  async function context(...content) {
    const event = { ...scope, messages: [{ role: "user", content }] }
    await hooks.context(event)
    return event.messages[0].content
  }
  return { hooks, scope, context }
}

for (const [encoding, encode, decode] of [
  ["none", Buffer.from, Buffer.from],
  ["gzip", zlib.gzipSync, zlib.gunzipSync],
  ["zstd", zlib.zstdCompressSync, zlib.zstdDecompressSync],
]) {
  for (const [id, endpoint, key, expected] of [
    ["mimo-v2", "chat/completions", "messages", { type: "video_url", video_url: { url: `data:video/mp4;base64,${clip}` } }],
    ["muse-spark", "responses", "input", { type: "input_video", video_url: `data:video/mp4;base64,${clip}` }],
  ]) test(`${id} ${encoding} restores only generated user parts and remembers rejection`, async () => {
    const { hooks, context, scope } = await setup(id, ["video", "image"])
    const fake = text("[media:../../private]")
    const content = await context(fake, file())
    assert.equal(content[1].type, "text")
    const body = encode(Buffer.from(JSON.stringify({
      [key]: [{ role: "user", content: content.map(p => ({ ...p, type: key === "input" ? "input_text" : "text" })) }],
    })))
    const event = { ...scope, request: new Request(`http://localhost/v1/${endpoint}`, {
      method: "POST", body, headers: { "content-encoding": encoding, "content-length": String(body.length) },
    }) }
    await hooks["http.request"](event)
    const result = JSON.parse(decode(Buffer.from(await event.request.clone().arrayBuffer())))
    const parts = result[key][0].content
    assert.equal(parts[0].text, fake.text)
    assert.equal(parts[1].type, expected.type)
    assert.ok(JSON.stringify(parts[1]) === JSON.stringify(expected))
    assert.equal(event.request.headers.has("content-length"), false)
    await hooks["http.response"]({ ...event, response: new Response(null, { status: 400 }) })
    assert.match((await context(file()))[0].text, /rejected/)
  })
}

test("protected models override explicit routes; native audio and unrelated video stay intact", async () => {
  for (const id of ["claude-4", "google/gemini-3", "other", "muse-spark"]) {
    const { context } = await setup(id, ["video", "audio"], {
      routes: { "test/claude-4": "chat", "test/google/gemini-3": "responses" },
    })
    const input = id.startsWith("muse") ? file("audio/wav") : file()
    assert.ok((await context(input))[0] === input)
  }
})

test("mismatched provider APIs do not replace video with a marker", async () => {
  for (const [id, pkg] of [["mimo-v2", "openai-compatible/responses"], ["muse-spark", "openai-compatible"]]) {
    const { context } = await setup(id, ["video"], {}, `@opencode/ai/providers/${pkg}`)
    const video = file()
    assert.ok((await context(video))[0] === video)
  }
})

test("a missing ffmpeg yields a safe note", async () => {
  const { context } = await setup("gpt", ["image"])
  const path = process.env.PATH
  try {
    process.env.PATH = "/nonexistent"
    assert.match((await context(file()))[0].text, /ffmpeg/)
  } finally {
    process.env.PATH = path
  }
})

test("model override, size cap and inline-only validation", async () => {
  const { context } = await setup("custom", ["video"], { routes: { "test/custom": "chat" }, maxBytes: 16 })
  const parts = await context(file(), file("video/mp4", "file:///bad"), file("video/mp4", "AAAA"))
  assert.match(parts[0].text, /limit/)
  assert.match(parts[1].text, /inline/)
  assert.match(parts[2].text, /media:/)
})

test("wrong endpoint, auxiliary calls, stale markers and cross-session markers cannot restore files", async () => {
  const { hooks, context, scope } = await setup("mimo-v2", ["video"])
  const [marker] = await context(file())
  const request = new Request("http://localhost/chat/completions", {
    method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: [marker] }] }),
  })
  for (const override of [{ sessionID: "different" }, { kind: "title" },
    { request: new Request("http://localhost/responses", { method: "POST", body: "{}" }) }]) {
    const event = { ...scope, request, ...override }
    const before = event.request
    await hooks["http.request"](event)
    assert.equal(event.request, before)
  }
  await context(file())
  const stale = { ...scope, request }
  await hooks["http.request"](stale)
  assert.equal(stale.request, request)
})

test("parallel read videos stay with their tool group and call IDs in history", async () => {
  const { hooks, scope } = await setup("mimo-v2", ["video"])
  const read = (id, data) => ({ role: "tool", content: [{
    type: "tool-result", name: "read", id, result: { type: "content", value: [
      { type: "file", mime: "video/mp4", uri: `data:video/mp4;base64,${data}` },
    ] },
  }] })
  const event = { ...scope, messages: [read("call_first", "AAAA"), read("call_second", "BBBB"),
    { role: "assistant", content: [text("Earlier reply")] }, { role: "user", content: [text("Next question")] }] }
  await hooks.context(event)
  assert.deepEqual(event.messages.map(m => m.role), ["tool", "tool", "user", "assistant", "user"])
  const wire = { ...scope, request: new Request("http://localhost/chat/completions", {
    method: "POST", body: JSON.stringify({ messages: event.messages }),
  }) }
  await hooks["http.request"](wire)
  const messages = (await wire.request.json()).messages
  const [first, a, second, b] = messages[2].content
  assert.match(first.text, /call_first/)
  assert.equal(a.video_url.url, "data:video/mp4;base64,AAAA")
  assert.match(second.text, /call_second/)
  assert.equal(b.video_url.url, "data:video/mp4;base64,BBBB")
  assert.deepEqual(messages[4].content, [text("Next question")])
})

test("odd-width WebM converts to even-width H.264 MP4", async () => {
  const webm = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=s=65x64:r=2",
    "-t", "1", "-c:v", "libvpx-vp9", "-pix_fmt", "yuv444p", "-f", "webm", "pipe:1"])
  const probe = input => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries",
    "stream=codec_name,width,height,pix_fmt", "-of", "json", "pipe:0"], { input })).streams[0]
  assert.equal(probe(webm).width, 65)
  const output = probe(await mp4(webm, false, 1024 * 1024))
  assert.equal(output.width, 64)
  assert.equal(output.height % 2, 0)
  assert.equal(output.codec_name, "h264")
  assert.equal(output.pix_fmt, "yuv420p")
})

test("Chat wraps only with both modalities and never extracts fallback audio", async () => {
  const audio = file("audio/wav")
  for (const input of [["video"], ["audio"]]) {
    const { context } = await setup("mimo-v2", input)
    assert.ok((await context(audio))[0] === audio)
  }
  for (const pkg of ["openai/chat", "openai-compatible"]) {
    const { context } = await setup("custom", ["image", "audio"], {}, `@opencode/ai/providers/${pkg}`)
    const parts = await context(file())
    assert.ok(parts.some(p => p.media?.mediaType === "image/jpeg"))
    assert.ok(!parts.some(p => p.media?.mediaType === "audio/wav"))
  }
})

test("video capability required; fallback stays in context, including read files", async () => {
  const { hooks, scope, context } = await setup("gpt", ["image", "audio"], {}, "@opencode/ai/providers/openai/responses")
  const parts = await context(file())
  const sources = parts.flatMap(p => p.media ? [p.media.source] : [])
  assert.ok(sources.some(s => s.mediaType === "image/jpeg" && s.data.startsWith("/9j/")))
  assert.ok(sources.some(s => s.mediaType === "audio/wav" && s.data.startsWith("UklG")))
  const request = new Request("http://localhost/v1/responses", { method: "POST", body: "{}" })
  const event = { ...scope, request }
  await hooks["http.request"](event)
  assert.equal(event.request, request)
  await hooks["http.response"]({ ...event, response: new Response(null, { status: 422 }) })
  assert.match((await context(file()))[0].text, /rejected/)

  const openai = await setup("gpt", ["image"])
  const tool = { type: "tool-result", name: "read", result: { type: "content", value: [
    { type: "file", uri: `data:video/mp4;base64,${clip}`, mime: "video/mp4" },
  ] } }
  const turn = { ...openai.scope, messages: [{ role: "tool", content: [tool] }] }
  await openai.hooks.context(turn)
  const files = turn.messages[0].content[0].result.value.filter(p => p.type === "file")
  assert.ok(files.length && files.every(p => p.mime === "image/jpeg"))
})

test("MiMo wraps audio as an MP4 with sound; failed conversion yields a note", async () => {
  const { context, hooks, scope } = await setup("mimo-v2", ["video", "audio"])
  const content = await context(file("audio/mp4"))
  const event = { ...scope, request: new Request("http://localhost/chat/completions", {
    method: "POST", body: JSON.stringify({ messages: [{ role: "user", content }] }),
  }) }
  await hooks["http.request"](event)
  const url = (await event.request.json()).messages[0].content[0].video_url.url
  const streams = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "pipe:0"],
    { input: Buffer.from(url.split(",")[1], "base64") }).toString()
  assert.match(streams, /audio/)
  assert.match(streams, /video/)
  assert.match((await context(file("audio/wav", "AAAA")))[0].text, /ffmpeg/)
})
