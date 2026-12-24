import { execFile } from "node:child_process"

// cache: makes stdin seekable for MP4s with a trailing index. Never allow
// playlists, network protocols, file references or caller-supplied arguments.
function convert(bytes, args, limit, timestamps, encoderThreads = 2) {
  return new Promise((resolve, reject) => {
    const child = execFile("ffmpeg", [
      "-nostdin", "-v", "quiet", "-max_alloc", "134217728", "-threads", "2",
      "-filter_threads", "1", "-protocol_whitelist", "cache,pipe",
      "-format_whitelist", "mov,matroska,webm,avi,ogg,mp3,wav,flac,aac,mpeg,mpegts",
      // Reinitializing on a resolution change resets the sampling filters' frame counters.
      ...(timestamps ? ["-reinit_filter", "0"] : []),
      "-read_ahead_limit", "-1", "-i", "cache:pipe:0",
      "-map_metadata", "-1", "-threads", String(encoderThreads), ...args, "pipe:1",
    ], { encoding: "buffer", timeout: 30000, killSignal: "SIGKILL", maxBuffer: limit,
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot } },
    (error, output, metadata) => {
      if (error || !output.length) return reject(error ?? new Error("empty"))
      if (timestamps) {
        for (const match of metadata.toString().matchAll(/^frame:\s*\d+\s+pts:\s*(-?\d+)/gm)) {
          timestamps.push(Number(match[1]))
        }
      }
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

// Only print timestamps for the first frame during measurement, then for selected
// frames. AVTB makes the integer PTS microseconds even for variable-rate video.
const stamp = "metadata=mode=add:key=sample:value=1,metadata=mode=print:key=sample:file='pipe\\:2'"
const video = ["-map", "0:V:0", "-fps_mode", "passthrough", "-enc_time_base", "1:1000000"]
const seconds = us => `${us / 1000000}s`

export async function sample(bytes, audio, limit, maxFrames = 16, stable = false) {
  // Decode to the end: piped containers need not have an index or a duration.
  // setpts would erase frame durations, so subtract the first PTS ourselves.
  const first = []
  const measurement = await convert(bytes, [
    ...video, "-vf", `settb=AVTB,${stamp}:enable='eq(n,0)'`,
    "-nostats", "-stats_period", "60", "-progress", "pipe:1", "-f", "null",
  ], Math.min(limit, 16384), first)
  const progress = measurement.toString().split("progress=continue").at(-1)
  const count = Number(/^frame=(\d+)/m.exec(progress)?.[1])
  const duration = Number(/^out_time_us=(-?\d+)/m.exec(progress)?.[1]) - first[0]
  if (!(count > 0 && duration > 0) || !progress.includes("progress=end")) throw new Error("incomplete video")

  // Select the first crossing of each interior time boundary, plus the actual
  // first and final decoded frames. Sparse VFR gaps may cross multiple boundaries.
  const slots = Math.min(maxFrames, Math.max(2, Math.ceil(duration / 1000000)))
  const bucket = t => `min(${slots - 2},floor((${t}-start_pts)*${slots - 1}/${duration}))`
  const select = `eq(n,0)+eq(n,${count - 1})+gt(${bucket("pts")},${bucket("prev_pts")})`
  const times = []
  // Keep the encoder's initial dimensions. Automatic -2 height can change
  // midstream and leave part of the JPEG outside the scaled image.
  const scale = "scale='max(2,min(768,min(iw,768*iw/ih)))':'max(2,round(ow*ih/iw/2)*2)'"
  const images = await convert(bytes, [
    ...video, "-vf", `settb=AVTB,select='${select}',${stamp},${scale}`,
    "-frames:v", String(slots), "-c:v", "mjpeg",
    // Keep cold encodes of fingerprinted history independent of encoder scheduling.
    ...(stable ? ["-q:v", "3"] : []), "-f", "image2pipe",
  ], limit, times, stable ? 1 : 2)
  const parts = []
  for (let start = 0; start < images.length;) {
    const end = images.indexOf(Buffer.from([0xff, 0xd9]), start)
    if (end < 0) throw new Error("incomplete frame")
    parts.push({ mediaType: "image/jpeg", data: images.toString("base64", start, end + 2) })
    start = end + 2
  }
  if (parts.length !== times.length || times.length < Math.min(2, count)) throw new Error("incomplete sample")
  if (stable) parts.forEach((part, i) => { part.timestamp = seconds(times[i] - first[0]) })
  parts.unshift({ text: `Video duration: ${seconds(duration)}. Frames in order: ${times.map(t => seconds(t - first[0])).join(", ")}.` })
  if (audio) {
    try {
      const wav = await convert(bytes, ["-vn", "-ac", "1", "-ar", "16000", "-f", "wav"], limit)
      parts.push({ mediaType: "audio/wav", data: wav.toString("base64") })
    } catch {
      parts.push({ text: "No soundtrack available: ffmpeg could not extract audio within the limit." })
    }
  }
  return parts
}
