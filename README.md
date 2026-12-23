# opencode-media-input

An OpenCode V2 server plugin for video and audio attachments and files returned
by `read`. OpenCode 2.6.6 normally filters video out of Chat Completions and
Responses requests, even for models that declare video input.

## Install

Use a local checkout. Add its directory (not `server.js`) to `plugins` in
`opencode.json`, preserving any existing entries. Start a new OpenCode server.

```json
{
  "plugins": ["./opencode-media-input"]
}
```

No npm install is needed. Put `ffmpeg` with H.264 and AAC support on `PATH`
for frame sampling, audio wrapping and conversion of non-MP4 videos.
Native MP4 forwarding does not require ffmpeg.

```sh
opencode run --standalone -f clip.mp4 'Describe what you see and hear.'
```

## What gets sent

| Model and route | Input to the model | Verification on OpenCode 2.6.6 |
| --- | --- | --- |
| MiMo, Chat Completions, video enabled | MP4 data URL in `video_url` | Local streaming server only |
| MiMo, Chat with video and audio enabled | Audio wrapped in a small black video with an AAC soundtrack | Local only. **Unverified on MiMo** |
| Muse, Responses, video enabled | MP4 data URL in `input_video`. OpenCode sends native `input_audio` unchanged | Local streaming server only |
| Image input without video, including OpenAI | Up to eight JPEG frames, one per second from the start. On supported Responses models, also a mono 16 kHz WAV soundtrack | Local and live `openai/gpt-6.3-astra#low` via ChatGPT. Both attachment and `read` identified the colour order and spoken word |
| Gemini and Claude | No changes | Routing tests only |

The local server checks request structure, not whether a provider accepts or
understands it. The fallback changes only the model context. It can miss fast
motion and later scenes. Audio extraction covers the full clip if it fits.

## Options

Replace the string entry with an object to override defaults:

```json
{
  "plugins": [{
    "package": "./opencode-media-input",
    "options": {
      "maxBytes": 33554432,
      "routes": {
        "local/video-model": "chat",
        "local/another-model": "responses",
        "local/image-only": "off"
      }
    }
  }]
}
```

`routes` uses exact `providerID/modelID` keys. Set `chat` or `responses` for
compatible video models, or `off` to skip a model. Overrides do not add input
capabilities. The default 32 MiB decoded file limit leaves room for base64
under a 50 MB limit. It applies to files the plugin processes, not the total
request or native OpenCode inputs. Markers bypass OpenCode's media history
budget. Large histories can still exceed provider limits. Missing ffmpeg,
failed conversions and oversized files produce text notes.

## Limits and privacy

- Only send media you intend to share with the selected provider. The plugin
  makes no separate network calls. It uses inline data, not paths or remote
  URLs. It pipes bytes directly to ffmpeg and does not log request data.
  FFmpeg caches input in a temporary file (normally unlinked immediately
  under `/tmp` on Linux), so media can reach disk.
- Each model step can repeat conversions for files in the history. Long clips
  and repeated failures can slow down later turns. Each ffmpeg invocation
  has a 30-second timeout.
- For native video, temporary random markers refer to in-memory data. The
  plugin restores them in primary HTTP requests (plain, gzip or zstd), not
  WebSocket messages. A file from `read` travels as subsequent user input.
- After HTTP 400, 413, 415 or 422, the plugin replaces processed files from
  that request with notes for the same session, model and variant until server
  restart. This can omit good files too. Errors inside successful streams and
  WebSocket errors do not trigger this protection.

## Test

Use Node.js 24, npm, OpenCode 2.6.6, ffmpeg and ffprobe on `PATH`.

```sh
npm test
```

This runs unit tests and drives `opencode run --standalone` against local
streaming Chat and Responses servers with temporary configuration. A separate
`opencode acp` test keeps the same session open across an HTTP 400 and a
follow-up prompt. No model account is needed.
