# opencode-media-input

This OpenCode server plugin sends video and audio to compatible models from
attachments and files the `read` tool returns. For Responses models that
accept images and audio but not video, it sends just the soundtrack.

OpenCode 2.6.6 drops video from Chat Completions, Responses and Anthropic
Messages requests even when the model declares video input. The plugin
rewrites outgoing HTTP request bodies to put the video back. An OpenCode
update that changes the hooks or request format can break this.

## Install

Use OpenCode 2.6.6 (the version tested) and put `ffmpeg` with H.264
(`libx264`) and AAC encoding on `PATH`. You don't need Node.js or npm
unless you want to run the tests.

From the directory containing your project's `opencode.json`, clone the repo:

```sh
git clone https://github.com/lawzava/opencode-media-input.git
```

Add the checkout directory, not `server.js`, to the `plugins` array in
`opencode.json` alongside any existing entries. There is no npm release.

```json
{
  "plugins": ["./opencode-media-input"]
}
```

Restart the OpenCode server. With a compatible model selected, try a short
clip you can share with your provider:

```sh
opencode --standalone run --file clip.mp4 'Describe what you see and hear.'
```

## Models

Native video requires the model to declare video input in OpenCode.
On 2026-12-24 we attached the same 12-second clip of real speech to each
model on OpenCode 2.6.6. We tested `read` separately.

| Model | Route and input | Live attachment | Live `read` |
| --- | --- | --- | --- |
| MiMo-V2.6-Pro | Chat `video_url` | Described the picture and quoted the speech correctly | Identified colours and the spoken word |
| `opencode-go/kimi-k3.2-flash` | OpenAI-compatible Chat `video_url` | Picture only. Reported no sound | Unreliable in two runs. First reported no video, then named all three colours in order but added a fourth |
| `opencode-go/qwen4-max` | Anthropic Messages `video` block | Picture only. Reported no sound | Named colours in order |
| Muse Ember 1.1 | Responses `input_video` | Described the picture and quoted the speech correctly | Identified colours and speech |
| `openai/gpt-6.3-astra` | Responses, soundtrack only | Transcribed the speech | Unverified |

Chat sends an MP4 data URL. If a Chat model declares both video and audio
input, the plugin wraps standalone audio in a black 320×240 MP4 at 25 fps. MiMo
identified the spoken word in a separate WAV attachment test. Responses
and Messages leave standalone audio to OpenCode. Muse and Qwen receive
MP4 video unchanged. Other supported video formats need conversion to MP4
with H.264 video (up to 1280 pixels wide) and, when present, 44.1 kHz stereo AAC.

The plugin leaves Claude (including `claude-agent`), Gemini and image-only
models such as Sol alone.
OpenCode may replace unsupported media with an error note.

## Options

To change the defaults, replace the string in `plugins` with an object:

```json
{
  "plugins": [{
    "package": "./opencode-media-input",
    "options": {
      "maxBytes": 33554432,
      "routes": {
        "local/video-model": "chat",
        "local/another-model": "responses",
        "local/skip-this-model": "off"
      }
    }
  }]
}
```

- `maxBytes` is a positive integer. The default is 32 MiB per decoded
  file the plugin processes. It also limits each ffmpeg output.
- `routes` uses exact `providerID/modelID` keys. Use `chat` or `responses`
  for compatible models, or `off` to skip one. Overrides cannot add input
  capabilities or force a conflicting provider format. Claude and Gemini
  ignore them. For Anthropic packages, only Qwen routes automatically.
  Leave the entry out to enable it or use `off` to disable it.

## Limits and privacy

**Files and history.** The size limit does not cover the whole request or
inputs OpenCode handles itself. Base64 adds about a third to the file size,
so a 32 MiB file fits under a 50 MB cap on its own. Video placeholders
bypass OpenCode's media history budget, so a long conversation or several
large files can still exceed provider limits. Invalid
inline data, oversized files and failed conversions produce text notes,
with the Chat fallback below. Each ffmpeg run times out after 30 seconds.

**MiMo can miss speech.** MiMo rejected a six-second MP4 with 4.5 seconds
of audio (HTTP 400) but accepted a re-encoded copy with 6.07 seconds of
audio. The cause is unconfirmed. On another clip with padded audio, it
identified the colours in all three runs but heard the word in only two.

Chat checks packet end times. If audio ends more than 0.25 seconds before
video, it pads the audio with silence and copies the MP4 video stream.
Padding keeps only the first video and audio tracks and can shift timing
in clips trimmed with MP4 edit lists. Otherwise Chat sends the original MP4,
including clips with no audio or longer audio. If ffmpeg is missing or
measurement or padding fails, Chat sends the original MP4, which the
provider may reject, or retries other formats without padding.

**Repeated work.** Chat caches up to eight conversions or passthrough
decisions across sessions by file hash and input type. It keeps up to
`maxBytes` of converted media in memory until eviction or server restart.
It stores no original bytes for passthrough and does not cache failed
padding or measurement attempts. It evicts the oldest entries first, so
histories with more than eight files can repeat conversions on every step.

On soundtrack-only routes, ffmpeg extracts mono 16 kHz WAV audio from each
video in history on every model step. If there is no audio or extraction
fails, the model gets only a note.

**Transport and retries.** For native video, the plugin replaces temporary
markers with in-memory media in primary HTTP requests only (plain, gzip or
zstd), not WebSocket messages. Pending markers expire after two minutes.
Video from `read` goes in a later user message, outside the tool result.
Replaced parts keep their `cache_control` setting.

After an HTTP 400, 413, 415 or 422 on a hooked request, the plugin replaces
the processed files with notes on later turns for the same session, model
and variant until server restart. This can omit good files too. Errors in
successful streams and WebSocket errors do not trigger this protection.

**Privacy.** Only attach files or let `read` open media you intend to share
with your selected provider. The plugin uses inline data, does not fetch
paths or remote URLs, makes no separate network calls and does not log
request data. It pipes bytes to ffmpeg, which can cache input in a temporary
file on disk.

## Tests

From the checkout, with Node.js 24 or later, npm, OpenCode 2.6.6, `ffmpeg`
and `ffprobe` on `PATH`, run:

```sh
npm test
```

The suite uses local streaming servers and temporary OpenCode configuration.
It checks request bodies and same-session recovery after HTTP 400 without
a model account. It cannot verify what a live provider accepts or understands.

---

No support promised. Issues welcome.

[MIT](LICENSE) © 2026 lawzava
