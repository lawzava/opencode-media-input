import { execFile } from "node:child_process"

// cache: makes stdin seekable for MP4s with a trailing index. Never allow
// playlists, network protocols, file references or caller-supplied arguments.
function convert(bytes, args, limit) {
  return new Promise((resolve, reject) => {
    const child = execFile("ffmpeg", [
      "-nostdin", "-v", "error", "-max_alloc", "134217728", "-threads", "2",
      "-filter_threads", "1", "-protocol_whitelist", "cache,pipe",
      "-format_whitelist", "mov,matroska,webm,avi,ogg,mp3,wav,flac,aac,mpeg,mpegts",
      "-read_ahead_limit", "-1", "-i", "cache:pipe:0",
      "-map_metadata", "-1", "-threads", "2", ...args, "pipe:1",
    ], { encoding: "buffer", timeout: 30000, killSignal: "SIGKILL", maxBuffer: limit,
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot } },
    (error, output) => error || !output.length ? reject(error ?? new Error("empty")) : resolve(output))
    child.stdin.on("error", () => {}) // A decoder may finish before consuming stdin.
    child.stdin.end(bytes)
  })
}

export async function mp4(bytes, audio, limit) {
  const args = audio
    ? ["-filter_complex", "color=black:s=64x64:r=1[v]", "-map", "[v]", "-map", "0:a:0", "-shortest"]
    : ["-map", "0:v:0", "-map", "0:a:0?", "-vf", "scale=clip(trunc(iw/2)*2\\,2\\,1280):-2"]
  return convert(bytes, [...args, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast",
    "-c:a", "aac", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4"], limit)
}

export async function sample(bytes, audio, limit) {
  const images = await convert(bytes, [
    "-an", "-vf", "fps=1:start_time=0:round=up,scale=min(768\\,iw):-2",
    "-frames:v", "8", "-c:v", "mjpeg", "-f", "image2pipe",
  ], limit)
  const parts = []
  for (let start = 0; start < images.length;) {
    const end = images.indexOf(Buffer.from([0xff, 0xd9]), start)
    if (end < 0) throw new Error("incomplete frame")
    parts.push({ mediaType: "image/jpeg", data: images.toString("base64", start, end + 2) })
    start = end + 2
  }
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
