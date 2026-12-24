import { execFile } from "node:child_process"

// cache: makes stdin seekable for MP4s with a trailing index. Never allow
// playlists, network protocols, file references or caller-supplied arguments.
function convert(bytes, args, limit) {
  return new Promise((resolve, reject) => {
    const child = execFile("ffmpeg", [
      "-nostdin", "-v", "quiet", "-max_alloc", "134217728", "-threads", "2",
      "-filter_threads", "1", "-protocol_whitelist", "cache,pipe",
      "-format_whitelist", "mov,matroska,webm,avi,ogg,mp3,wav,flac,aac,mpeg,mpegts",
      "-read_ahead_limit", "-1", "-i", "cache:pipe:0",
      "-map_metadata", "-1", "-threads", "2", ...args, "pipe:1",
    ], { encoding: "buffer", timeout: 30000, killSignal: "SIGKILL", maxBuffer: limit,
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot } },
    (error, output) => {
      if (error || !output.length) return reject(error ?? new Error("empty"))
      resolve(output)
    })
    child.stdin.on("error", () => {}) // A decoder may finish before consuming stdin.
    child.stdin.end(bytes)
  })
}

// Delay the initial fragment header when padding so late audio keeps its start time.
const output = gap => [...(gap ? ["-xerror", "-af", `apad=pad_dur=${gap.toFixed(6)}`] : []),
  "-c:a", "aac", "-ar", "44100", "-ac", "2", "-movflags",
  gap ? "frag_keyframe+delay_moov" : "frag_keyframe+empty_moov", "-f", "mp4"]

// Container durations can include time without packets. Measure presentation
// ends in each stream's time base without decoding (including reordered frames).
async function padding(bytes, limit) {
  const packets = (await convert(bytes, ["-xerror", "-map", "0:V:0", "-map", "0:a:0?",
    "-c", "copy", "-f", "framecrc"], limit)).toString()
  const ticks = []
  const ends = [0, 0]
  for (const [, stream, num, den] of packets.matchAll(/^#tb ([01]): (\d+)\/(\d+)/gm)) {
    ticks[stream] = Number(num) / Number(den)
  }
  // framecrc columns: stream, DTS, PTS, duration, size, checksum.
  for (const [, stream, pts, duration] of packets.matchAll(/^([01]), *-?\d+, *(-?\d+), *(\d+),/gm)) {
    ends[stream] = Math.max(ends[stream], (Number(pts) + Number(duration)) * ticks[stream])
  }
  const [video, audio] = ends
  return audio > 0 && video - audio > 0.25 ? video - audio : 0
}

export async function chatVideo(bytes, limit, isMp4) {
  const original = () => isMp4 ? bytes : mp4(bytes, false, limit)
  const gap = await padding(bytes, limit).catch(() => null)
  if (!gap) return { result: await original(), fallback: gap === null }
  try {
    const result = isMp4
      ? await convert(bytes, ["-map", "0:V:0", "-map", "0:a:0", "-c:v", "copy", ...output(gap)], limit)
      : await mp4(bytes, false, limit, gap)
    return { result }
  } catch {
    return { result: await original(), fallback: true }
  }
}

export async function mp4(bytes, audio, limit, gap = 0) {
  const args = audio
    ? ["-filter_complex", "color=black:s=320x240:r=25[v]", "-map", "[v]", "-map", "0:a:0", "-shortest"]
    : ["-map", "0:V:0", "-map", "0:a:0?", "-vf", "scale=clip(trunc(iw/2)*2\\,2\\,1280):-2"]
  return convert(bytes, [...args, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast",
    ...output(gap)], limit)
}

export function soundtrack(bytes, limit) {
  return convert(bytes, ["-vn", "-ac", "1", "-ar", "16000", "-f", "wav"], limit)
}
