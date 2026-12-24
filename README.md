# opencode-media-input

An OpenCode V2 server plugin for video and audio attachments and files returned
by `read`. OpenCode 2.6.6 normally filters video out of Chat Completions,
Responses and Anthropic Messages requests, even for models that declare video
input. The plugin never samples frames.

## Install

Use a local checkout. Add its directory (not `server.js`) to `plugins` in
`opencode.json`, preserving any existing entries. Start a new OpenCode server.

```json
{
  "plugins": ["./opencode-media-input"]
}
```

No npm install is needed. Put `ffmpeg` with H.264 and AAC support on `PATH`
for Chat audio padding, audio wrapping, soundtrack extraction and conversion of
non-MP4 videos. Muse and Qwen get MP4 files unchanged, without ffmpeg.

```sh
opencode run --standalone -f clip.mp4 'Describe what you see and hear.'
```

## What gets sent

| Model and route | Input to the model | Verification on OpenCode 2.6.6 |
| --- | --- | --- |
| MiMo, Chat Completions, video enabled | MP4 data URL in `video_url`. Copies MP4 video and pads short audio with silence | Live on MiMo-V2.6-Pro with a short soundtrack: accepted and colours identified in 3 of 3 runs, spoken word in 2 of 3. See limits |
| MiMo, Chat with video and audio enabled | Audio wrapped in a black 320×240 MP4 at 25 fps with 44.1 kHz stereo AAC | Live on MiMo-V2.6-Pro: identified the spoken word in a WAV attachment |
| Kimi with an OpenAI-compatible Chat package, video enabled | MP4 data URL in `video_url`, with the same audio padding as MiMo | Live through the plugin on 2026-12-24: `opencode-go/kimi-k3.2-flash` named the attached clip’s colours in order. `read` was not tested live |
| Qwen (including `qwen4-max`) with an Anthropic package, video enabled | Unchanged MP4 as a base64 `video` block in user content on `/messages` | Live through the plugin on 2026-12-24: `opencode-go/qwen4-max` named the clip’s colours in order both as an attachment and via `read` |
| Muse, Responses, video enabled | Unchanged MP4 data URL in `input_video`. OpenCode sends native `input_audio` unchanged | Live on Muse Ember 1.1: identified colours and speech in attached and `read` videos |
| Responses with image and audio input but no video, such as `openai/gpt-6.3-astra` | The soundtrack as mono 16 kHz WAV and a note that the frames were not sent. No images | Live through the plugin on 2026-12-24: Astra received only the soundtrack, no pictures |
| Image input without audio or video, such as Sol | No changes, including `read` results | Routing tests only |
| Claude, including `claude-agent` | No changes, even with a `routes` override | Routing tests only |
| Gemini | No changes | Routing tests only |

The local server checks request structure, not whether a provider accepts or
understands it. When encoding MP4, the plugin uses 44.1 kHz stereo for AAC.
Chat also pads short soundtracks when converting non-MP4 videos.

"No changes" means OpenCode handles the file as it would without the plugin.
It normally replaces unsupported media with an error note.

### Removed features

Earlier development versions sampled JPEG frames for models without video
input. Frame sampling, the frame cache, the `maxFrames` option, and the Claude
path with its `compaction` and `generate` hooks are gone. A leftover
`maxFrames` setting has no effect.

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
capabilities. Claude and Gemini ignore overrides. Models with an Anthropic
package accept only `off`: Qwen is routed automatically and there is no
override for other models.

The default 32 MiB decoded file limit leaves room for base64
under a 50 MB limit. It applies to files the plugin processes, not the total
request or native OpenCode inputs. Markers bypass OpenCode's media history
budget. Large histories can still exceed provider limits. Missing ffmpeg,
failed conversions and oversized files produce text notes, except for the
Chat MP4 fallback below.

## Limits and privacy

- MiMo-V2.6-Pro rejected a 6 s MP4 with 4.5 s of audio (HTTP 400) but accepted
  a fully re-encoded copy with 6.07 s of audio, and named its spoken word. The
  exact cause is unconfirmed. A different clip with stream-copied video and
  padded audio was accepted in 3 of 3 runs. The model named the spoken word in
  2 and once reported no speech, so it can miss audio.
  For MP4 attachments and `read`, Chat measures packet end times. If audio
  ends more than 0.25 s before video, Chat copies the video stream and pads
  the audio with silence. Otherwise it sends the original MP4, including
  files with no audio or longer audio. Missing ffmpeg, measurement errors,
  failed remuxes and time or output size limits also cause passthrough.
  MiMo may reject the original. Padding keeps only the first video and audio
  tracks and can change timing in MP4s trimmed with edit lists.
- Chat caches up to eight conversion or passthrough decisions by file hash
  and input type across sessions. Converted media stays in memory up to
  `maxBytes` total until eviction or server restart. The cache does not
  retain original bytes for passthrough. It evicts the oldest entries first,
  so histories with more than eight files can repeat conversions on every
  step. If measurement or padding fails, Chat sends the original MP4 or
  retries other formats without padding. It does not cache these fallbacks.

- Only send media you intend to share with the selected provider. The plugin
  makes no separate network calls. It uses inline data, not paths or remote
  URLs. It pipes bytes directly to ffmpeg and does not log request data.
  FFmpeg caches input in a temporary file (normally unlinked immediately
  under `/tmp` on Linux), so media can reach disk.
- For Responses models without video input, ffmpeg extracts the soundtrack on
  every model step for each video in the history. If extraction fails or the
  video has no audio, the model gets only a note. Each ffmpeg run has a
  30-second timeout.
- For native video, temporary random markers refer to in-memory data. The
  plugin restores them in primary HTTP requests (plain, gzip or zstd), not
  WebSocket messages. A file from `read` travels as subsequent user input, not
  inside the tool result. An existing `cache_control` on a replaced part is kept.
- On routes with HTTP hooks, after HTTP 400, 413, 415 or 422, the plugin replaces processed files from
  that request with notes for the same session, model and variant until server
  restart. This can omit good files too. Errors inside successful streams and
  WebSocket errors do not trigger this protection.

## Test

Use Node.js 24, npm, OpenCode 2.6.6, ffmpeg and ffprobe on `PATH`.

```sh
npm test
```

This runs unit tests and drives `opencode run --standalone` against local
streaming Chat, Responses and Anthropic Messages servers with temporary configuration. A separate
`opencode acp` test keeps the same session open across an HTTP 400 and a
follow-up prompt. No model account is needed.
