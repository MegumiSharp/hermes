// Video Converter module: FFmpeg presets (format, resolution up/down, fps, quality), encoded by the
// graphics card when there is one (encoder.ts). Fast scaling only (Lanczos); AI upscaling is for images (Image Upscale).
import { invoke } from "@tauri-apps/api/core";
import { binariesReady } from "../binaries";
import { banner, clearers, h, memory } from "../core";
import { detectEncoder, ENCODERS, videoArgs } from "../encoder";
import { icon } from "../icons";
import { addJobs, mountQueue, NewJob } from "../queue";
import { fileName, fileTray, folderField, statsBar, stem, TrayItem } from "./common";

type Preset = { label: string; ext: string; audioOnly?: boolean; args: (q: Quality) => string[] };
/** Container that holds each audio codec as it is (Original audio: stream copy, no re-encoding). */
const AUDIO_EXT: Record<string, string> = { aac: "m4a", alac: "m4a", mp3: "mp3", opus: "opus", vorbis: "ogg", flac: "flac", ac3: "ac3", eac3: "eac3" };
const audioExt = (codec: string) => AUDIO_EXT[codec] ?? (codec.startsWith("pcm_") ? "wav" : "mka");
type Quality = "high" | "balanced" | "small";
const CQ: Record<Quality, number> = { high: 19, balanced: 24, small: 30 };

const PRESETS: Record<string, Preset> = {
  h264: { label: "MP4 · H.264 · for Premiere and sharing", ext: "mp4",
    args: (q) => [...videoArgs("h264", CQ[q]), "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart"] },
  h265: { label: "MP4 · H.265 · smaller files", ext: "mp4",
    args: (q) => [...videoArgs("hevc", CQ[q] + 2), "-tag:v", "hvc1", "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart"] },
  prores: { label: "MOV · ProRes 422 · smooth editing, very large", ext: "mov",
    args: (q) => ["-c:v", "prores_ks", "-profile:v", q === "high" ? "3" : q === "balanced" ? "2" : "1", "-pix_fmt", "yuv422p10le", "-c:a", "pcm_s16le"] },
  webm: { label: "WebM · VP9 · for the web", ext: "webm",
    args: (q) => ["-c:v", "libvpx-vp9", "-crf", String(CQ[q] + 12), "-b:v", "0", "-row-mt", "1", "-c:a", "libopus", "-b:a", "160k"] },
  gif: { label: "GIF · animated, no audio", ext: "gif",
    args: () => ["-vf", "fps=15,split[a][b];[a]palettegen[p];[b][p]paletteuse", "-an"] },
  audio: { label: "Original audio · as it is, instant, no quality loss", ext: "", audioOnly: true, args: () => ["-vn", "-c:a", "copy"] },
  mp3: { label: "MP3 · audio only, 320 kbps", ext: "mp3", audioOnly: true, args: () => ["-vn", "-c:a", "libmp3lame", "-b:a", "320k"] },
  wav: { label: "WAV · audio only, lossless", ext: "wav", audioOnly: true, args: () => ["-vn", "-c:a", "pcm_s16le"] },
};
const escapeHtml = (t: string) => t.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
// ponytail: one pass (adjusts as it goes); two-pass loudnorm if someone needs the level exact to the decimal
const LOUD = ["-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-ar", "48000"]; // loudnorm outputs 192 kHz unless told otherwise
const HEIGHTS = [0, 720, 1080, 1440, 2160];
const FPS = [0, 24, 25, 30, 50, 60];
const EXTS = ["mp4", "mkv", "mov", "webm", "avi", "m4v", "flv", "wmv", "mts", "ts", "gif"];

async function probe(path: string): Promise<{ duration: number; height: number; audio: string | null }> {
  const j = await invoke<any>("tool_json", {
    bin: "ffprobe.exe",
    args: ["-v", "error", "-show_entries", "stream=codec_type,codec_name,height:format=duration", "-of", "json", path],
  });
  const s: any[] = j.streams ?? [];
  return { duration: Number(j.format?.duration) || 0, height: Number(s.find((x) => x.codec_type === "video")?.height) || 0,
    audio: s.find((x) => x.codec_type === "audio")?.codec_name ?? null };
}

export function renderConverter(view: HTMLElement) {
  const { state, save } = memory("converter", { folder: "", preset: "h264", height: 0, fps: 0, quality: "high" as Quality, loud: false, tray: [] as TrayItem[] });
  clearers.set("converter", () => { state.tray = []; save(); });

  const page = h(`<div class="page converter">
    <div class="head"><div><h3>Video Converter</h3><div class="sub">Convert, resize (up or down) and re-encode videos with FFmpeg</div></div></div>
    <div id="c-stats"></div>
    <div class="c-files"></div>
    <div class="opts"><div class="opt"><span class="field-label">Convert to</span><select class="select" id="c-preset">
      ${Object.entries(PRESETS).map(([k, p]) => `<option value="${k}">${p.label}</option>`).join("")}</select></div>
      <div class="opt"><span class="field-label">Quality</span><select class="select" id="c-quality">
        <option value="high">High (visually lossless)</option><option value="balanced">Balanced</option><option value="small">Small file</option></select></div></div>
    <div class="opts" id="c-video-opts">
      <div class="opt"><span class="field-label">Resolution</span><select class="select" id="c-height">
        ${HEIGHTS.map((h) => `<option value="${h}">${h ? `${h}p` : "Keep original"}</option>`).join("")}</select></div>
      <div class="opt"><span class="field-label">Frame rate</span><select class="select" id="c-fps">
        ${FPS.map((f) => `<option value="${f}">${f ? `${f} fps` : "Keep original"}</option>`).join("")}</select></div></div>
    <label class="check" id="c-loud-box" title="Quiet voices come up, loud peaks come down, to the level YouTube plays at (-14 LUFS)"><input type="checkbox" id="c-loud"><span class="box">${icon("check")}</span>Even out the volume<span class="s">-14 LUFS, YouTube's level</span></label>
    <div class="sub" id="c-hint"></div>
    <div class="opts one" id="c-dest"></div>
    <div class="row2"><button class="btn primary" id="c-go" disabled>${icon("film")}Convert</button></div>
  </div>`);
  const $ = <T extends HTMLElement>(s: string) => page.querySelector<T>(s)!;
  $("#c-stats").append(statsBar());
  $("#c-dest").append(folderField(state, save, "c-folder"));
  const go = $<HTMLButtonElement>("#c-go");

  const sel = (id: string, key: "preset" | "height" | "fps" | "quality", num = false) => {
    const s = $<HTMLSelectElement>(id);
    s.value = String(state[key]);
    s.onchange = () => { (state as any)[key] = num ? Number(s.value) : s.value; save(); hint(); };
  };
  sel("#c-preset", "preset"); sel("#c-quality", "quality"); sel("#c-height", "height", true); sel("#c-fps", "fps", true);
  const loud = $<HTMLInputElement>("#c-loud");
  loud.checked = state.loud;
  loud.onchange = () => { state.loud = loud.checked; save(); };
  let encoder = "";
  detectEncoder().then((e) => { encoder = e === "cpu" ? "Encoded by the processor: slower than a graphics card, same quality." : `Encoded by the ${ENCODERS[e]} graphics card.`; hint(); });
  function hint() {
    const p = PRESETS[state.preset];
    $("#c-loud-box").hidden = !canLoud();
    $("#c-video-opts").hidden = !!p.audioOnly;
    $("#c-hint").textContent = p.audioOnly ? state.preset === "audio" ? "Copies the audio track as it is: M4A for AAC, OPUS, MP3, FLAC… No re-encoding, so it takes seconds." : "Extracts the audio track." :
      state.height ? `Resized to ${state.height}p with Lanczos (aspect ratio kept). Enlarging adds no detail: for real detail use Image Upscale on stills.` : ["h264", "h265"].includes(state.preset) ? encoder : "";
  }
  /** A copied track can't be changed, a GIF has none. */
  function canLoud() { return !["audio", "gif"].includes(state.preset); }

  const tray = fileTray({ id: "c-drop", label: "Drop videos here", exts: EXTS, multiple: true, paste: true },
    () => state.tray, (l) => { state.tray = l; save(); }, () => update());
  $(".c-files").append(tray.el);
  function update() {
    const n = tray.pending().length;
    go.disabled = !n;
    go.lastChild!.textContent = n > 1 ? `Convert ${n} videos` : "Convert";
  }

  async function job(input: string): Promise<NewJob> {
    const p = PRESETS[state.preset];
    const { duration, audio } = await probe(input);
    if (p.audioOnly && !audio) throw new Error(`${fileName(input)} has no audio track`);
    const ext = p.ext || audioExt(audio!);
    const vf = [state.height && !p.audioOnly ? `scale=-2:${state.height}:flags=lanczos` : "", state.fps && !p.audioOnly ? `fps=${state.fps}` : ""].filter(Boolean);
    const args = p.args(state.quality);
    // GIF already has a -vf chain: prepend ours
    const gifVf = args.indexOf("-vf");
    if (gifVf >= 0 && vf.length) args[gifVf + 1] = `${vf.join(",")},${args[gifVf + 1]}`;
    const tag = [ext.toUpperCase(), state.height ? `${state.height}p` : ""].filter(Boolean).join(" ");
    const output = `${state.folder}\\${stem(input)} (${tag}).${ext}`;
    return {
      module: "converter", title: fileName(input), pill: tag, source: input,
      steps: [{
        type: "run", label: "Converting", bin: "ffmpeg.exe", parser: "ffmpeg", duration, outputs: [output],
        args: ["-y", "-i", input, ...(gifVf < 0 && vf.length ? ["-vf", vf.join(",")] : []), ...args, ...(state.loud && canLoud() && audio ? LOUD : []), "-progress", "pipe:1", "-nostats", output],
      }],
    };
  }

  go.onclick = async () => {
    go.disabled = true;
    await binariesReady;
    await detectEncoder();
    await invoke("make_dirs", { paths: [state.folder] });
    // one unreadable video (or one without audio) must not stop the rest of a folder
    const todo = tray.pending();
    const res = await Promise.allSettled(todo.map((it) => job(it.path)));
    const ok = todo.filter((_, i) => res[i].status === "fulfilled");
    if (ok.length) tray.assign(ok, await addJobs(res.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []))));
    const bad = res.flatMap((r) => (r.status === "rejected" ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : []));
    if (bad.length) banner({ id: "converter", tone: "warn", icon: "alert", text: `Skipped ${bad.length}: ${bad.map(escapeHtml).join("; ")}` });
    update();
  };

  hint();
  update();
  mountQueue(page, "converter");
  view.append(page);
}
