import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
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

async function setup(id, input, options = {}, pkg, providerID = "test") {
  const hooks = {}
  await plugin.setup({
    options, model: { list: async () => ({ data: [{ id, providerID, package: pkg, capabilities: { input } }] }) },
    session: { hook: (key, fn) => { hooks[key] = fn } },
  })
  const scope = { model: { id, providerID }, sessionID: "s", kind: "primary" }
  async function context(...content) {
    const event = { ...scope, messages: [{ role: "user", content }] }
    await hooks.context(event)
    return event.messages[0].content
  }
  return { hooks, scope, context }
}

const videoPackets = input => execFileSync("ffprobe", ["-v", "error", "-select_streams", "v",
  "-show_packets", "-show_data_hash", "sha256", "-show_entries", "packet=data_hash", "-of", "csv", "pipe:0"], { input })

async function chatVideo(input, mime = "video/mp4", session) {
  const { hooks, context, scope } = session ?? await setup("mimo-v2", ["video"])
  const content = await context(file(mime, input.toString("base64")))
  const event = { ...scope, request: new Request("http://localhost/chat/completions", {
    method: "POST", body: JSON.stringify({ messages: [{ role: "user", content }] }),
  }) }
  await hooks["http.request"](event)
  const url = (await event.request.json()).messages[0].content[0].video_url.url
  return Buffer.from(url.split(",")[1], "base64")
}

function movie(format, duration) {
  return execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=25:d=6",
    "-f", "lavfi", "-i", `anullsrc=r=48000:cl=mono:d=${duration}`, "-c:v", "libx264", "-c:a", "aac",
    ...(format === "mp4" ? ["-movflags", "frag_keyframe+empty_moov"] : []), "-f", format, "pipe:1"])
}

for (const format of ["mp4", "matroska"]) test(`Chat pads short ${format} audio`, async () => {
  const input = movie(format, 4.5)
  const output = await chatVideo(input, `video/${format}`)
  // Fragmented MP4 stream durations can include time with no audio packets.
  const { streams: [video, audio], packets } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries",
    "stream=codec_name,duration,sample_rate,channels:packet=stream_index,pts_time,duration_time",
    "-of", "json", "pipe:0"], { input: output }))
  const last = packets.findLast(p => p.stream_index === 1)
  const audioEnd = Number(last.pts_time) + Number(last.duration_time)
  assert.ok(Math.abs(video.duration - 6) < 0.5)
  assert.ok(Math.abs(video.duration - audioEnd) < 0.5, JSON.stringify({ video, audioEnd }))
  assert.deepEqual([audio.codec_name, audio.sample_rate, audio.channels], ["aac", "44100", 2])
  if (format === "mp4") assert.deepEqual(videoPackets(output), videoPackets(input))
})

for (const format of ["mp4", "matroska"]) test(`Chat preserves longer ${format} audio`, async () => {
  const input = movie(format, 9)
  const output = await chatVideo(input, `video/${format}`)
  const packets = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-select_streams", "a",
    "-show_entries", "packet=pts_time", "-of", "json", "pipe:0"], { input: output })).packets
  assert.ok(Math.abs(Number(packets.at(-1).pts_time) - 9) < 0.25)
  if (format === "mp4") assert.ok(output.equals(input))
})

test("Chat retries damaged Matroska without strict padding", async () => {
  const input = movie("matroska", 4.5)
  const { packets } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v",
    "-show_entries", "packet=pos", "-of", "json", "pipe:0"], { input }))
  // Corrupt the NAL length after the four-byte Matroska block header.
  input.writeUInt32BE(0x7fffffff, Number(packets[1].pos) + 4)
  const output = await chatVideo(input, "video/matroska")
  assert.match(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name",
    "-of", "csv", "pipe:0"], { input: output }).toString(), /h264[\s\S]*aac/)
})

test("Chat pads only the gap after delayed audio", async t => {
  const dir = await mkdtemp(join(tmpdir(), "media-delay-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "delayed.mp4")
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=25:d=6",
    "-itsoffset", "3", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo:d=2",
    "-c:v", "libx264", "-c:a", "aac", "-movflags", "faststart", path])
  const input = await readFile(path)
  const output = await chatVideo(input)
  const { packets } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-select_streams", "a",
    "-show_entries", "packet=pts_time", "-of", "json", "pipe:0"], { input: output }))
  assert.ok(Math.abs(Number(packets.at(-1).pts_time) - 6) < 0.25)
  assert.ok(Math.abs(Number(packets[0].pts_time) - 3) < 0.25)
  assert.deepEqual(videoPackets(output), videoPackets(input))
})

for (const stage of ["framecrc", "apad"]) test(`Chat retries ${stage} failures instead of caching fallback bytes`, async t => {
  const session = await setup("mimo-v2", ["video"])
  const input = movie("mp4", 4.5)
  const mkv = movie("matroska", 4.5)
  const dir = await mkdtemp(join(tmpdir(), "media-retry-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = process.env.PATH
  await writeFile(join(dir, "ffmpeg"), `#!/bin/sh
case "$*" in *${stage}*) exit 1;; esac
PATH="\${PATH#*:}" exec ffmpeg "$@"
`, { mode: 0o700 })
  const send = () => chatVideo(mkv, "video/matroska", session)
  let fallback
  try {
    process.env.PATH = dir + delimiter + path
    assert.ok((await chatVideo(input, "video/mp4", session)).equals(input))
    fallback = await send()
  } finally {
    process.env.PATH = path
  }
  assert.ok(!(await chatVideo(input, "video/mp4", session)).equals(input))
  const end = input => Number(execFileSync("ffprobe", ["-v", "error", "-select_streams", "a",
    "-show_entries", "packet=pts_time", "-of", "csv=p=0", "pipe:0"], { input }).toString().trim().split("\n").at(-1))
  assert.ok(end(fallback) < 5)
  assert.ok(end(await send()) > 5.75)
})

test("Chat preserves full-length audio and truncated faststart MP4", async t => {
  const full = movie("mp4", 6)
  assert.ok((await chatVideo(full)).equals(full))
  const dir = await mkdtemp(join(tmpdir(), "media-truncated-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "fast.mp4")
  execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-c", "copy", "-movflags", "faststart", path],
    { input: movie("mp4", 3) })
  const truncated = (await readFile(path)).subarray(0, -2000)
  assert.ok((await chatVideo(truncated)).equals(truncated))
})

test("Chat reuses padded and original results across model steps", async t => {
  const { context } = await setup("mimo-v2", ["video"])
  const inputs = [4.5, 6].map(d => movie("mp4", d))
  const step = () => context(...inputs.map(input => file("video/mp4", input.toString("base64"))))
  await step()
  const dir = await mkdtemp(join(tmpdir(), "media-cache-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, "ffmpeg"), '#!/bin/sh\necho called > "$0.called"\nexit 1\n', { mode: 0o700 })
  const path = process.env.PATH
  try {
    process.env.PATH = dir
    await step()
    await assert.rejects(readFile(join(dir, "ffmpeg.called")), { code: "ENOENT" })
  } finally {
    process.env.PATH = path
  }
})

test("Chat preserves silent MP4 and falls back to original bytes on remux failure", async () => {
  const silent = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-an", "-c:v", "copy",
    "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"], { input: Buffer.from(clip, "base64") })
  for (const input of [silent, Buffer.from("invalid mp4")]) assert.deepEqual(await chatVideo(input), input)
})

const short = movie("mp4", 4.5)
for (const [encoding, encode, decode] of [
  ["none", Buffer.from, Buffer.from],
  ["gzip", zlib.gzipSync, zlib.gunzipSync],
  ["zstd", zlib.zstdCompressSync, zlib.zstdDecompressSync],
]) {
  for (const [id, endpoint, key] of [
    ["mimo-v2", "chat/completions", "messages"],
    ["muse-spark", "responses", "input"],
  ]) test(`${id} ${encoding} restores only generated user parts and remembers rejection`, async () => {
    const { hooks, context, scope } = await setup(id, ["video", "image"])
    const fake = text("[media:../../private]")
    const attachment = () => file("video/mp4", short.toString("base64"))
    const content = await context(fake, attachment())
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
    if (key === "messages") {
      const url = parts[1].video_url.url
      assert.deepEqual(parts[1], { type: "video_url", video_url: { url } })
      assert.match(url, /^data:video\/mp4;base64,/)
      const output = Buffer.from(url.split(",")[1], "base64")
      assert.ok(!output.equals(short))
      assert.deepEqual(videoPackets(output), videoPackets(short))
    } else assert.deepEqual(parts[1], { type: "input_video", video_url: `data:video/mp4;base64,${short.toString("base64")}` })
    assert.equal(event.request.headers.has("content-length"), false)
    await hooks["http.response"]({ ...event, response: new Response(null, { status: 400 }) })
    assert.match((await context(attachment()))[0].text, /rejected/)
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

test("Claude cold samples are reproducible across parallel encoders and respect frame caps", async () => {
  const data = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=8:d=16",
    "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-movflags", "frag_keyframe+empty_moov",
    "-f", "mp4", "pipe:1"], { maxBuffer: 16 * 1024 * 1024 }).toString("base64")
  async function hashes(options) {
    const { context } = await setup("claude", ["image"], options)
    const parts = await context(file("video/mp4", data))
    return parts.slice(1).map(p => createHash("sha256").update(p.media.source.data, "base64").digest("hex"))
  }
  const first = await hashes()
  for (const result of await Promise.all([hashes(), hashes(), hashes()])) assert.deepEqual(result, first)
  assert.equal(new Set(first).size, 8)
  assert.equal(first.length, 8)
  assert.equal((await hashes({ maxFrames: 3 })).length, 3)
})

test("Claude caches ten distinct videos, keeps earlier frames and omits only later distinct videos", async () => {
  const { context } = await setup("claude", ["image"])
  const videos = Array.from({ length: 11 }, (_, i) => file("video/mp4",
    Buffer.concat([Buffer.from(clip, "base64"), Buffer.from([i])]).toString("base64")))
  const first = await context(...videos.slice(0, 10))
  assert.equal(first.filter(p => p.type === "media").length, 20)
  const path = process.env.PATH
  try {
    process.env.PATH = "/nonexistent"
    const next = await context(...videos, videos[0])
    assert.equal(next.filter(p => p.type === "media").length, 22)
    assert.deepEqual(next.slice(0, first.length), first)
    assert.match(next[first.length].text, /10 distinct videos/)
    assert.deepEqual(next.slice(first.length + 1), first.slice(0, 3))
  } finally {
    process.env.PATH = path
  }
})

test("Claude auxiliary hooks match chat, including named frames from parallel reads", async () => {
  const { hooks, scope } = await setup("claude", ["image"])
  async function run(hook) {
    const content = ["one.mp4", "two.mp4"].map(name => ({
      type: "tool-result", name: "read", id: name, result: { type: "content", value: [
        { type: "file", name, mime: "video/mp4", uri: `data:video/mp4;base64,${clip}` },
      ] },
    }))
    const event = { ...scope, messages: [
      { role: "user", content: [{ ...file(), filename: "start.mp4" }] }, { role: "tool", content },
    ] }
    await hooks[hook](event)
    return event.messages
  }
  const chat = await run("context")
  for (const hook of ["compaction", "generate"]) assert.deepEqual(await run(hook), chat)
  assert.equal(chat[0].content[1].filename, "start.mp4 frame 1 at 0s.jpg")
  for (const part of chat[1].content) {
    assert.equal(part.result.value[1].name, `${part.id} frame 1 at 0s.jpg`)
    assert.equal(part.result.value[2].name, `${part.id} frame 2 at 0.8s.jpg`)
  }
})

test("Claude detection excludes package-only matches, Vertex and unrelated auxiliary requests", async () => {
  for (const [id, pkg] of [["other", "@opencode/ai/providers/anthropic"], ["claude", "google-vertex"], ["mimo", "chat"]]) {
    const { hooks, scope } = await setup(id, ["image", "video"], { routes: { [`test/${id}`]: "chat" } }, pkg)
    for (const hook of id === "mimo" ? ["generate", "compaction"] : ["context", "generate", "compaction"]) {
      const video = file()
      const event = { ...scope, messages: [{ role: "user", content: [video] }] }
      await hooks[hook](event)
      assert.equal(event.messages[0].content[0], video)
    }
  }
})

test("Claude retries a transient ffmpeg failure within the same step", async t => {
  const dir = await mkdtemp(join(tmpdir(), "frame-retry-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, "ffmpeg"), `#!/bin/sh
if [ ! -f "$0.failed" ]; then echo once > "$0.failed"; exit 1; fi
PATH="\${PATH#*:}" exec ffmpeg "$@"
`, { mode: 0o700 })
  const { context } = await setup("claude", ["image"])
  const path = process.env.PATH
  try {
    process.env.PATH = dir + delimiter + path
    const parts = await context(file())
    assert.equal(await readFile(join(dir, "ffmpeg.failed"), "utf8"), "once\n")
    assert.equal(parts[1]?.media.mediaType, "image/jpeg")
  } finally {
    process.env.PATH = path
  }
})

test("Claude reuses identical attachment and read frames without running ffmpeg again", async t => {
  const { hooks, scope } = await setup("sonnet", ["image"], {}, undefined, "claude-agent")
  async function step(plugin = hooks) {
    const tool = { type: "tool-result", name: "read", result: { type: "content", value: [
      { type: "file", uri: `data:video/mp4;base64,${clip}`, mime: "video/mp4" },
    ] } }
    const event = { ...scope, messages: [{ role: "user", content: [file()] }, { role: "tool", content: [tool] }] }
    await plugin.context(event)
    return event.messages
  }
  const first = await step()
  const parts = first[0].content
  const files = first[1].content[0].result.value
  assert.match(parts[0].text, /^Video duration: .*Frames in order:/)
  assert.match(parts[0].text, /soundtrack is not available to this model/i)
  assert.deepEqual(files[0], parts[0])
  assert.ok(parts.length > 1)
  assert.equal(files.length, parts.length)
  for (const [i, part] of parts.entries()) {
    if (!i) continue
    assert.equal(part.media.mediaType, "image/jpeg")
    assert.match(part.media.source.data, /^\/9j\//)
    assert.equal(files[i].mime, "image/jpeg")
    assert.equal(files[i].uri, `data:image/jpeg;base64,${part.media.source.data}`)
  }
  const dir = await mkdtemp(join(tmpdir(), "frame-cache-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, "ffmpeg"), '#!/bin/sh\necho called > "$0.called"\nexit 1\n', { mode: 0o700 })
  const path = process.env.PATH
  try {
    process.env.PATH = dir
    assert.deepEqual(await step(), first)
    await assert.rejects(readFile(join(dir, "ffmpeg.called")), { code: "ENOENT" })
  } finally {
    process.env.PATH = path
  }
  const restart = await setup("sonnet", ["image"], {}, undefined, "claude-agent")
  assert.deepEqual(await step(restart.hooks), first)
})

test("native overrides never route Claude to the wire or change Gemini", async () => {
  for (const api of ["chat", "responses"]) {
    for (const id of ["claude", "anthropic", "gemini"]) {
      const { hooks, scope, context } = await setup(id, ["image", "video", "audio"], { routes: { [`test/${id}`]: api } })
      const video = file()
      const audio = file("audio/wav")
      const parts = await context(audio, video)
      assert.equal(parts[0], audio)
      if (id === "gemini") assert.equal(parts[1], video)
      else {
        assert.match(parts[1].text, /soundtrack/i)
        assert.equal(parts[2].media.mediaType, "image/jpeg")
      }
      const endpoint = api === "chat" ? "chat/completions" : "responses"
      const request = new Request(`http://localhost/${endpoint}`, { method: "POST", body: "not JSON" })
      const event = { ...scope, request }
      await hooks["http.request"](event)
      assert.equal(event.request, request)
    }
  }
})

test("Claude retries failed sampling", async () => {
  const { context } = await setup("claude", ["image"])
  const path = process.env.PATH
  try {
    process.env.PATH = "/nonexistent"
    assert.match((await context(file()))[0].text, /conversion failed/)
  } finally {
    process.env.PATH = path
  }
  assert.equal((await context(file()))[1].media.mediaType, "image/jpeg")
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

test("a hung ffmpeg is terminated after 30 seconds and reports missing coverage", async t => {
  const dir = await mkdtemp(join(tmpdir(), "media-timeout-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, "ffmpeg"), "#!/usr/bin/env node\nsetTimeout(() => {}, 60000)\n", { mode: 0o700 })
  const path = process.env.PATH
  const { context } = await setup("gpt", ["image"])
  try {
    process.env.PATH = dir + delimiter + path
    const start = performance.now()
    const [note] = await context(file())
    const elapsed = performance.now() - start
    assert.ok(elapsed >= 29000 && elapsed < 45000, `unexpected timeout: ${elapsed} ms`)
    assert.match(note.text, /no coverage.*time limit/i)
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

const pixel = part => execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-vf", "scale=1:1",
  "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { input: Buffer.from(part.media.source.data, "base64") })

test("a resolution change does not reset sampling before the final blue frame", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "media-resolution-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  for (const [name, size, duration] of [["first", "64x64", 5], ["second", "96x80", 37]]) {
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=red:s=${size}:r=25:d=${duration}`,
      "-vf", "drawbox=color=blue:t=fill:enable=eq(n\\,924)", "-c:v", "libvpx-vp9", `${name}.webm`], { cwd })
  }
  await writeFile(join(cwd, "list.txt"), "file first.webm\nfile second.webm\n")
  const video = execFileSync("ffmpeg", ["-v", "error", "-f", "concat", "-i", "list.txt",
    "-c", "copy", "-f", "webm", "pipe:1"], { cwd })
  const { context } = await setup("gpt", ["image"], { maxFrames: 2 })
  const [note, ...frames] = await context(file("video/webm", video.toString("base64")))
  assert.match(note.text, /42s.*0s, 41\.96s/)
  assert.equal(frames.length, 2)
  assert.ok(pixel(frames[0])[0] > 220)
  assert.ok(pixel(frames[1])[2] > 220)
})

test("whole-video sampling follows VFR timestamps and includes the actual last frame", async () => {
  // Non-seekable WebM with no duration header. One frame/s then four; only the last is blue.
  const video = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64:r=4:d=42",
    "-vf", "drawbox=color=blue:t=fill:enable=eq(n\\,167),select=gte(t\\,20)+not(mod(n\\,4))",
    "-fps_mode", "vfr", "-c:v", "libvpx-vp9", "-f", "webm", "pipe:1"])
  for (const [options, count] of [[{}, 16], [{ maxFrames: 4 }, 4], [{ maxFrames: 2 }, 2]]) {
    const { context } = await setup("gpt", ["image"], options)
    const [note, ...frames] = await context(file("video/webm", video.toString("base64")))
    assert.equal(frames.length, count)
    assert.ok(pixel(frames[0])[0] > 220)
    assert.ok(pixel(frames.at(-1))[2] > 220)
    const times = [...note.text.matchAll(/(\d+(?:\.\d+)?)s/g)].map(match => Number(match[1]))
    assert.equal(times.shift(), 42)
    assert.equal(times.length, count)
    assert.equal(times[0], 0)
    assert.equal(times.at(-1), 41.75)
    for (let i = 1; i < count - 1; i++) {
      assert.ok(times[i] > times[i - 1])
      assert.ok(Math.abs(times[i] - i * 42 / (count - 1)) < 1)
    }
  }
  const limited = await setup("gpt", ["image"], { maxBytes: video.length })
  assert.match((await limited.context(file("video/webm", video.toString("base64"))))[0].text, /coverage.*limit/i)
})

test("maxFrames must be an integer from 2 through 16", async () => {
  for (const maxFrames of [1, 17, 3.5]) await assert.rejects(setup("gpt", ["image"], { maxFrames }), /maxFrames/)
})

test("MiMo wraps audio as an MP4 with sound; failed conversion yields a note", async () => {
  const { context, hooks, scope } = await setup("mimo-v2", ["video", "audio"])
  const content = await context(file("audio/mp4"))
  const event = { ...scope, request: new Request("http://localhost/chat/completions", {
    method: "POST", body: JSON.stringify({ messages: [{ role: "user", content }] }),
  }) }
  await hooks["http.request"](event)
  const url = (await event.request.json()).messages[0].content[0].video_url.url
  const probe = input => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries",
    "stream=codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels", "-of", "json", "pipe:0"], { input })).streams
  const wrapped = probe(Buffer.from(url.split(",")[1], "base64"))
  const video = wrapped.find(s => s.codec_type === "video")
  assert.deepEqual([video.width, video.height, video.r_frame_rate], [320, 240, "25/1"])
  for (const streams of [wrapped, probe(await mp4(Buffer.from(clip, "base64"), false, 1024 * 1024))]) {
    const audio = streams.find(s => s.codec_type === "audio")
    assert.deepEqual([audio.codec_name, audio.sample_rate, audio.channels], ["aac", "44100", 2])
  }
  assert.match((await context(file("audio/wav", "AAAA")))[0].text, /ffmpeg/)
})
