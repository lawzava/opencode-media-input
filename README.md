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
for Chat audio padding, frame sampling, audio wrapping and conversion of
non-MP4 videos. Responses forwards MP4 files without ffmpeg.

```sh
opencode run --standalone -f clip.mp4 'Describe what you see and hear.'
```

## What gets sent

| Model and route | Input to the model | Verification on OpenCode 2.6.6 |
| --- | --- | --- |
| MiMo, Chat Completions, video enabled | MP4 data URL in `video_url`. Copies MP4 video and pads short audio with silence | Live on MiMo-V2.6-Pro with a short soundtrack: accepted and colours identified in 3 of 3 runs, spoken word in 2 of 3. See limits |
| MiMo, Chat with video and audio enabled | Audio wrapped in a black 320×240 MP4 at 25 fps with 44.1 kHz stereo AAC | Live on MiMo-V2.6-Pro: identified the spoken word in a WAV attachment |
| Muse, Responses, video enabled | Unchanged MP4 data URL in `input_video`. OpenCode sends native `input_audio` unchanged | Live on Muse Ember 1.1: identified colours and speech in attached and `read` videos |
| Image input without video, including OpenAI | Up to 16 JPEGs across the whole video, with duration and frame timestamps. On supported Responses models, also a mono 16 kHz WAV soundtrack | Local and live `openai/gpt-6.3-astra#low` via ChatGPT. Astra identified a colour visible only in the final second of a 42-second attachment, the last frame at 41.96 s and the spoken word |
| Claude with image input, including `claude-agent` | Up to 8 JPEGs per video for the first 10 distinct videos, duration, timestamps and a note that the soundtrack is unavailable. Applies to attachments and `read` | Local tests pass. Live verification pending |
| Gemini | No changes | Routing tests only |

The local server checks request structure, not whether a provider accepts or
understands it. When encoding MP4, the plugin uses 44.1 kHz stereo for AAC.
Chat also pads short soundtracks when converting non-MP4 videos.

The fallback changes only the model context. It samples the first and last
frames and spaces the rest by elapsed time. Brief events between samples can
be missed. If the aspect ratio changes mid-clip, later frames can stretch
to fit the first frame's shape. Rotated clips that also change resolution
may fail to sample. Audio extraction covers the full clip if it fits.

## Options

Replace the string entry with an object to override defaults:

```json
{
  "plugins": [{
    "package": "./opencode-media-input",
    "options": {
      "maxBytes": 33554432,
      "maxFrames": 16,
      "routes": {
        "local/video-model": "chat",
        "local/another-model": "responses",
        "local/image-only": "off"
      }
    }
  }]
}
```

`maxFrames` caps JPEGs per video (integer from 2 to 16, default 16). Short
clips use about one frame per second. Sparse or variable-rate footage can
yield fewer frames.

`routes` uses exact `providerID/modelID` keys. Set `chat` or `responses` for
compatible video models, or `off` to skip a model. Overrides do not add input
capabilities. Claude ignores native route overrides even if it declares video
input. The plugin replaces Claude video in `context`, `compaction` and
`generate` messages only. It never rewrites Claude HTTP requests or changes
audio-only files. `off` still disables sampling. Claude on `google-vertex`
is excluded, as are non-Claude models using an Anthropic package.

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
- Two ffmpeg passes measure and sample the video, even when the input has
  no duration header. Audio extraction takes another pass. Each invocation
  has a 30-second timeout. If a size or time limit prevents sampling, the
  model gets a note instead of partial frames, and the plugin skips audio.
  If only audio extraction fails, the model still gets the frames and a note.
  Each model step can repeat sampling for files in the history.
- Claude gets at most 8 frames per video, or fewer if `maxFrames` is lower.
  Each frame name includes the source filename (or a fallback ID), frame
  number and timestamp. The first 10 distinct video hashes in message order
  get sampling slots, even if sampling fails. Repeats reuse their slot.
  Later distinct videos get an omission note, so appending a message does
  not displace earlier frames.
- Claude checks earlier messages for changes before resuming a session.
  The plugin uses one JPEG encoder thread and fixed quality for Claude.
  It caches successful samples by file hash in memory across sessions, up
  to 64 entries and `maxBytes` total for base64 images and text, oldest
  evicted first. Larger results and evicted clips are sampled again on the
  next step. A server restart clears the cache. Sampling failures get one
  retry before a failure note and are never cached.
- For native video, temporary random markers refer to in-memory data. The
  plugin restores them in primary HTTP requests (plain, gzip or zstd), not
  WebSocket messages. A file from `read` travels as subsequent user input.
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
streaming Chat and Responses servers with temporary configuration. A separate
`opencode acp` test keeps the same session open across an HTTP 400 and a
follow-up prompt. No model account is needed.
