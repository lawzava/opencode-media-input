import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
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

test("mismatched provider APIs do not replace video with a marker", async () => {
  for (const [id, pkg] of [["mimo-v2", "openai-compatible/responses"], ["muse-spark", "openai-compatible"]]) {
    const { context } = await setup(id, ["video"], {}, `@opencode/ai/providers/${pkg}`)
    const video = file()
    assert.ok((await context(video))[0] === video)
  }
})

test("a missing ffmpeg yields a safe note", async () => {
  const { context } = await astra()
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
  const { context } = await astra()
  try {
    process.env.PATH = dir + delimiter + path
    const start = performance.now()
    const [note] = await context(file())
    const elapsed = performance.now() - start
    assert.ok(elapsed >= 29000 && elapsed < 45000, `unexpected timeout: ${elapsed} ms`)
    assert.match(note.text, /soundtrack unavailable.*time limit/i)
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

const providers = "@opencode/ai/providers"
const astra = () => setup("gpt-6.3-astra", ["text", "image", "audio"], {}, `${providers}/openai/responses`, "openai")
const readFileResult = (name = "read") => ({ type: "tool-result", name, id: "call_read", result: { type: "content", value: [
  text("Read clip.mp4"), { type: "file", mime: "video/mp4", name: "clip.mp4", uri: `data:video/mp4;base64,${clip}` },
] } })

test("Claude, Gemini and models without a native route pass through every hook untouched", async () => {
  const video = ["text", "image", "audio", "video"]
  const cases = [
    ["gpt-6.1-sol", ["text", "image"], "openai/responses", "openai"],
    ["custom", ["image", "audio"], "openai-compatible"],
    ["custom", ["audio"], "openai/responses"],
    ["other", video, "openai-compatible"],
    ["other", video, "anthropic"],
    ["kimi-k3", ["text", "image"], "openai-compatible"],
    ["kimi-k3", video, "anthropic"],
    ["qwen4-max", ["text", "image"], "anthropic"],
    ["qwen4-max", video, "openai-compatible"],
    ["qwen4-max", video, "google-vertex-messages"],
    ["other", video, "openai-compatible", "kimi-gateway"],
    ["other", video, "anthropic", "qwen-gateway"],
  ]
  for (const [id, input, pkg, provider] of cases) await unchanged(id, input, pkg, provider)
  for (const api of ["chat", "responses", "off", undefined]) {
    for (const [id, provider] of [["claude-opus-5-6"], ["sonnet", "claude-agent"], ["opus", "anthropic"], ["qwen-claude"], ["gemini-3"]]) {
      for (const pkg of ["anthropic", "openai-compatible", "openai/responses"]) {
        for (const input of [video, ["image"], ["image", "audio"]]) await unchanged(id, input, pkg, provider, api)
      }
    }
  }
  for (const api of ["chat", "responses", "off"]) await unchanged("qwen4-max", video, "anthropic", "test", api)
  await unchanged("kimi-k3", video, "openai-compatible", "test", "off")

  async function unchanged(id, input, pkg, provider = "test", api) {
    const label = JSON.stringify([id, input, pkg, provider, api])
    const options = api ? { routes: { [`${provider}/${id}`]: api } } : {}
    const { hooks, scope } = await setup(id, input, options, `${providers}/${pkg}`, provider)
    assert.deepEqual(Object.keys(hooks).sort(), ["context", "http.request", "http.response"])
    const messages = [{ role: "user", content: [file(), file("audio/wav")] }, { role: "tool", content: [readFileResult()] }]
    const event = { ...scope, messages }
    const before = structuredClone(messages.map(m => m.role === "tool" ? m : m.content.map(p => p.media.source)))
    await hooks.context(event)
    assert.equal(event.messages, messages, label)
    assert.deepEqual(messages.map(m => m.role === "tool" ? m : m.content.map(p => p.media.source)), before, label)
    for (const endpoint of ["chat/completions", "responses", "messages"]) {
      const request = new Request(`http://localhost/${endpoint}`, { method: "POST", body: "not JSON" })
      const wire = { ...scope, request }
      await hooks["http.request"](wire)
      assert.equal(wire.request, request, label)
    }
  }
})

test("Chat wraps audio only with both modalities; Muse keeps native audio", async () => {
  const audio = file("audio/wav")
  for (const [id, input] of [["mimo-v2", ["video"]], ["mimo-v2", ["audio"]], ["muse-spark", ["video", "audio"]]]) {
    const { context } = await setup(id, input)
    assert.ok((await context(audio))[0] === audio)
  }
})

for (const [id, pkg, endpoint] of [
  ["kimi-k3.1-pro", "openai-compatible", "chat/completions"],
  ["qwen4-max", "anthropic", "messages"],
  ["qwen3.8-max", "anthropic-compatible", "messages"],
]) test(`${id} sends native video from attachments and read`, async () => {
  const { hooks, scope } = await setup(id, ["text", "image/png", "video/mp4"], {}, `${providers}/${pkg}`, "opencode-go")
  const kimi = pkg === "openai-compatible"
  const event = { ...scope, messages: [
    { role: "user", content: [text("Look"), file()] },
    { role: "tool", content: [readFileResult(), readFileResult("grep")] },
  ] }
  await hooks.context(event)
  const [user, tool, extra] = event.messages
  assert.deepEqual(tool.content[0].result.value, [text("Read clip.mp4"), text("Read media follows as user input.")])
  assert.equal(tool.content[1].result.value[1].type, "file")
  assert.equal(extra.role, "user")
  assert.match(extra.content[0].text, /call_read/)
  const cache = { type: "ephemeral", ttl: "1h" }
  const nested = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_read", content: [user.content[1]] }] }
  const messages = [
    { role: "user", content: [user.content[0], { ...user.content[1], cache_control: cache }] },
    ...(kimi ? [] : [nested]),
    { role: "user", content: extra.content },
  ]
  const wire = { ...scope, request: new Request(`http://localhost/v1/${endpoint}`, {
    method: "POST", body: JSON.stringify({ messages }),
  }) }
  await hooks["http.request"](wire)
  const result = (await wire.request.json()).messages
  const block = kimi
    ? { type: "video_url", video_url: { url: `data:video/mp4;base64,${clip}` } }
    : { type: "video", source: { type: "base64", media_type: "video/mp4", data: clip } }
  assert.deepEqual(result[0].content, [text("Look"), { ...block, cache_control: cache }])
  assert.deepEqual(result.at(-1).content, [extra.content[0], block])
  // A marker inside a tool result is never expanded.
  if (!kimi) assert.deepEqual(result[1], nested)
  await hooks["http.response"]({ ...wire, response: new Response(null, { status: 400 }) })
  const retry = { ...scope, messages: [{ role: "user", content: [file()] }] }
  await hooks.context(retry)
  assert.match(retry.messages[0].content[0].text, /rejected/)
})

test("cache hints on replaced video parts survive", async () => {
  const cache = { type: "ephemeral" }
  const { context } = await setup("qwen4-max", ["video"], {}, `${providers}/anthropic`)
  assert.deepEqual((await context({ ...file(), cache }))[0].cache, cache)
})

test("Qwen converts non-MP4 video to MP4", async () => {
  const { hooks, scope, context } = await setup("qwen4-max", ["video"], {}, `${providers}/anthropic`)
  const content = await context(file("video/matroska", movie("matroska", 1).toString("base64")))
  const wire = { ...scope, request: new Request("http://localhost/v1/messages", {
    method: "POST", body: JSON.stringify({ messages: [{ role: "user", content }] }),
  }) }
  await hooks["http.request"](wire)
  const { source } = (await wire.request.json()).messages[0].content[0]
  assert.equal(source.media_type, "video/mp4")
  assert.equal(Buffer.from(source.data, "base64").toString("latin1", 4, 8), "ftyp")
})

test("Responses image and audio models get only the soundtrack and one note", async () => {
  const { hooks, scope, context } = await astra()
  const wav = file("audio/wav")
  const event = { ...scope, messages: [
    { role: "user", content: [file(), wav] }, { role: "tool", content: [readFileResult()] },
  ] }
  await hooks.context(event)
  assert.equal(event.messages.length, 2)
  const [note, sound, native, ...rest] = event.messages[0].content
  assert.equal(rest.length, 0)
  assert.match(note.text, /frames not sent.*no native video/i)
  assert.equal(sound.media.mediaType, "audio/wav")
  assert.match(sound.media.source.data, /^UklG/)
  assert.equal(native, wav)
  const value = event.messages[1].content[0].result.value
  assert.deepEqual(value, [text("Read clip.mp4"), note,
    { type: "file", mime: "audio/wav", uri: `data:audio/wav;base64,${sound.media.source.data}` }])
  const request = new Request("http://localhost/v1/responses", { method: "POST", body: "{}" })
  const wire = { ...scope, request }
  await hooks["http.request"](wire)
  assert.equal(wire.request, request)
  await hooks["http.response"]({ ...wire, response: new Response(null, { status: 422 }) })
  assert.match((await context(file()))[0].text, /rejected/)
})

test("a video without a soundtrack yields one note", async () => {
  const silent = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-an", "-c:v", "copy",
    "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"], { input: Buffer.from(clip, "base64") })
  const { hooks, scope, context } = await astra()
  const parts = await context(file("video/mp4", silent.toString("base64")))
  assert.equal(parts.length, 1)
  assert.match(parts[0].text, /frames not sent.*soundtrack/i)
  // Nothing from this file was sent, so a later error must not blame it.
  const wire = { ...scope, request: new Request("http://localhost/v1/responses", { method: "POST", body: "{}" }) }
  await hooks["http.request"](wire)
  await hooks["http.response"]({ ...wire, response: new Response(null, { status: 400 }) })
  assert.deepEqual(await context(file("video/mp4", silent.toString("base64"))), parts)
})
