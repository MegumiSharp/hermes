// Which H.264 / H.265 encoder this PC can use. A graphics card's name says little (old cards, missing drivers),
// so Hermes encodes a tiny clip with each one: whatever works is available. Settings > Video encoder overrides it.
import { invoke } from "@tauri-apps/api/core";
import { binariesReady } from "./binaries";
import { settings } from "./core";

export type Encoder = "nvenc" | "amf" | "qsv" | "cpu";
export const ENCODERS: Record<Encoder, string> = { nvenc: "NVIDIA", amf: "AMD", qsv: "Intel", cpu: "Processor" }; // best first

let available: Promise<Encoder[]> | undefined;
let current: Encoder = "cpu";

/** Encoders that work here, best first; the processor always does. Tried once per session, under a second. */
export const availableEncoders = () => (available ??= (async () => {
  await binariesReady;
  const works = await Promise.all((["nvenc", "amf", "qsv"] as const).map((e) =>
    invoke("tool_text", { bin: "ffmpeg.exe", args: ["-v", "error", "-f", "lavfi", "-i", "color=black:s=640x360:d=0.2", "-c:v", `h264_${e}`, "-pix_fmt", "nv12", "-f", "null", "-"] })
      .then(() => [e], () => [])));
  return [...works.flat(), "cpu"];
})());

/** The encoder to use now: the one chosen in Settings if it works here, else the best. Await it before `videoArgs`. */
export async function detectEncoder(): Promise<Encoder> {
  const list = await availableEncoders();
  return (current = list.includes(settings.encoder) ? settings.encoder : list[0]);
}

/** FFmpeg arguments for the detected encoder. `q` = NVENC's quality number (19 = visually lossless, higher = smaller). */
export function videoArgs(codec: "h264" | "hevc", q: number, e = current): string[] {
  const s = String(q);
  // ponytail: AMD and Intel numbers are the documented equivalents, never measured on such a card
  const args: Record<Encoder, string[]> = {
    nvenc: ["-c:v", `${codec}_nvenc`, "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", s, "-b:v", "0", "-pix_fmt", "yuv420p"],
    amf: ["-c:v", `${codec}_amf`, "-quality", "quality", "-rc", "cqp", "-qp_i", s, "-qp_p", s, "-pix_fmt", "yuv420p"],
    qsv: ["-c:v", `${codec}_qsv`, "-preset", "slower", "-global_quality", s, "-pix_fmt", "nv12"],
    cpu: ["-c:v", codec === "h264" ? "libx264" : "libx265", "-preset", "medium", "-crf", s, "-pix_fmt", "yuv420p"],
  };
  return args[e];
}
