import assert from "node:assert/strict"
import { execFile, execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"
import { promisify } from "node:util"
import { gunzipSync } from "node:zlib"

const call = { name: "read", arguments: JSON.stringify({ path: "read.mp4" }) }
const sse = data => `data: ${JSON.stringify(data)}\n\n`
function hasSoundtrack(url) {
  if (!url?.startsWith("data:video/mp4;base64,")) return false
  const streams = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "pipe:0"],
    { input: Buffer.from(url.split(",")[1], "base64") }).toString()
  return streams.includes("audio") && streams.includes("video")
}
function chat(read) {
  const delta = read
    ? { tool_calls: [{ index: 0, id: "call_1", type: "function", function: call }] }
    : { content: "complete" }
  const chunk = (delta, finish_reason) => sse({
    id: "chatcmpl_1", object: "chat.completion.chunk", created: 1, model: "mimo-local",
    choices: [{ index: 0, delta, finish_reason }],
  })
  return chunk({ role: "assistant", ...delta }, null) + chunk({}, read ? "tool_calls" : "stop") + "data: [DONE]\n\n"
}

function responses(read) {
  const item = read
    ? { id: "fc_1", type: "function_call", call_id: "call_1", ...call }
    : { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "complete", annotations: [] }] }
  const response = { id: read ? "resp_1" : "resp_2", object: "response", created_at: 1, model: "muse-local" }
  const events = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, ...(read ? { arguments: "" } : { content: [] }) } },
    { type: read ? "response.function_call_arguments.delta" : "response.output_text.delta",
      output_index: 0, content_index: 0, item_id: item.id, delta: read ? call.arguments : "complete" },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...response, status: "completed", output: [item],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ]
  return events.map((e, sequence_number) => `event: ${e.type}\n` + sse({ ...e, sequence_number })).join("")
}

// ACP keeps one standalone server (and the plugin's rejection state) for both prompts.
async function continueAfterRejection(cwd, env) {
  const child = spawn("opencode", ["acp"], { cwd, env, timeout: 45000, stdio: ["pipe", "pipe", "ignore"] })
  const closed = once(child, "close")
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n")
    while (true) {
      const line = await lines.next()
      assert.ok(!line.done, `ACP exited during ${method}`)
      const message = JSON.parse(line.value)
      if (message.id === id && !message.method) return message
    }
  }
  try {
    const init = await rpc("initialize", { protocolVersion: 1, clientCapabilities: {} })
    assert.ok(init.result)
    const { result } = await rpc("session/new", { cwd, mcpServers: [] })
    const sessionId = result.sessionId
    assert.ok(sessionId)
    const blob = await readFile(join(cwd, "attach.mp4"), "base64")
    await rpc("session/prompt", { sessionId, prompt: [{ type: "text", text: "Describe this video" },
      { type: "resource", resource: { uri: "file:///attach.mp4", mimeType: "video/mp4", blob } }] })
    const next = await rpc("session/prompt", { sessionId, prompt: [{ type: "text", text: "Continue without video" }] })
    assert.ok(next.result)
  } finally {
    child.stdin.end()
    await closed
  }
}

for (const model of ["mimo-local", "muse-local", "gpt-local", "mimo-reject"]) {
  const isChat = model.startsWith("mimo")
  const reject = model === "mimo-reject"
  const fallback = model === "gpt-local"
  test(`standalone ${model}: ${reject ? "400 then same-session continuation" : "gzip attachment then read"}`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "media-test-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const expected = []
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=880:duration=1", join(dir, "tone.wav")])
    const wav = `data:audio/wav;base64,${await readFile(join(dir, "tone.wav"), "base64")}`
    for (const [file, color] of [["attach.mp4", "red"], ["read.mp4", "blue"]]) {
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=${color}:s=64x64`,
        ...(fallback ? ["-f", "lavfi", "-i", `sine=frequency=${color === "red" ? 440 : 220}`] : []),
        "-t", "1", "-c:v", "libx264", join(dir, file)])
      expected.push(`data:video/mp4;base64,${await readFile(join(dir, file), "base64")}`)
    }
    const seen = []
    const server = createServer(async (req, res) => {
      if (req.url !== (isChat ? "/v1/chat/completions" : "/v1/responses")) return res.writeHead(404).end()
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const gzip = req.headers["content-encoding"] === "gzip"
      const data = Buffer.concat(chunks)
      const body = JSON.parse(gzip ? gunzipSync(data) : data)
      const messages = body.messages ?? body.input
      const parts = messages.filter(m => m.role === "user").flatMap(m => m.content)
      const videos = parts.filter(p => p.type === (isChat ? "video_url" : "input_video"))
      const urls = videos.map(p => isChat ? p.video_url.url : p.video_url)
      const audio = messages.flatMap(m => m.content ?? m.output ?? [])
        .filter(p => p.type === "input_audio").map(p => p.audio_url)
      const primary = body.tools?.some(tool => (tool.function ?? tool).name === "read")
      if (reject && primary) {
        const content = JSON.stringify(messages)
        seen.push({ gzip, video: urls.includes(expected[0]), count: videos.length,
          note: content.includes("provider rejected"), continuation: content.includes("Continue without video") })
        if (seen.length === 1) return res.writeHead(400, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { message: "Unsupported video", type: "invalid_request_error" } }))
        return res.writeHead(200, { "content-type": "text/event-stream" }).end(chat(false))
      }
      const read = primary && !seen.length
      if (primary && fallback) {
        const images = messages.flatMap(m => m.content ?? m.output ?? [])
          .filter(p => p.type === "input_image" && p.image_url.startsWith("data:image/jpeg;base64,"))
        const tracks = new Set(audio.filter(url => url !== wav && url?.startsWith("data:audio/wav;base64,UklG")))
        seen.push({ gzip, stream: body.stream, audio: audio.includes(wav) && tracks.size === (read ? 1 : 2),
          attached: images.length > 0, read: new Set(images.map(p => p.image_url)).size > 1 })
      } else if (primary) {
        const wrapped = urls.filter(url => !expected.includes(url))
        seen.push({ gzip, stream: body.stream, attached: urls.includes(expected[0]), read: urls.includes(expected[1]),
          audio: isChat ? wrapped.length === 1 && hasSoundtrack(wrapped[0]) : audio.includes(wav) })
      }
      res.writeHead(200, { "content-type": "text/event-stream" }).end(isChat ? chat(read) : responses(read))
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    t.after(() => server.close())
    const config = {
      model: `local/${model}`, update: "disable", snapshots: false, share: "disabled",
      plugins: [join(import.meta.dirname, "..")],
      providers: { local: {
        name: "Local",
        package: `@opencode/ai/providers/${isChat ? "openai-compatible" : fallback ? "openai/responses" : "meta/responses"}`,
        settings: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "fixture", encoding: "gzip" },
        models: { [model]: { name: model, capabilities: { tools: true, input: ["text", "audio", fallback ? "image" : "video/mp4"], output: ["text"] },
          limit: { context: 100000, output: 10000 } } },
      } },
    }
    await writeFile(join(dir, "opencode.json"), JSON.stringify(config))
    await writeFile(join(dir, "models.json"), "{}")
    const env = {
      PATH: process.env.PATH, HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: join(dir, "config"),
      XDG_DATA_HOME: join(dir, "data"), XDG_CACHE_HOME: join(dir, "cache"), XDG_STATE_HOME: join(dir, "state"),
      OPENCODE_MODELS_PATH: join(dir, "models.json"), OPENCODE_DISABLE_MODELS_FETCH: "true",
      OPENCODE_DISABLE_AUTOUPDATE: "true", OPENCODE_DISABLE_FREE_MODELS: "true", OPENCODE_FLAGS: "-full_codemode",
      HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost",
    }
    if (reject) {
      await continueAfterRejection(dir, env)
      assert.deepEqual(seen, [
        { gzip: true, video: true, count: 1, note: false, continuation: false },
        { gzip: true, video: false, count: 0, note: true, continuation: true },
      ])
      return
    }
    const { stdout } = await promisify(execFile)("opencode", ["--standalone", "run", "--model", config.model,
      "--title", "Media test", "--file", "attach.mp4", "--file", "tone.wav", "Check the attachments and read read.mp4"],
    { cwd: dir, env, timeout: 45000 })
    assert.deepEqual(seen, [
      { gzip: true, stream: true, attached: true, audio: true, read: false },
      { gzip: true, stream: true, attached: true, audio: true, read: true },
    ])
    assert.ok(stdout.includes("complete"))
  })
}
