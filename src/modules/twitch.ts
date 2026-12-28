// Twitch: VODs, lives from the start (while they are still live), clips and hidden VODs (TwitchTracker,
// StreamsCharts, SullyGnome links) with twitch-dlp, a Node.js script installed on first use (twitch.rs).
// Fast: Twitch serves H.264 + AAC, so the MP4 is Premiere-ready without converting; From/To downloads only
// that part (cut at the nearest ~10 s fragment). The chat (best moments, overlay video) comes from TwitchDownloaderCLI,
// an optional tool.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { startTask } from "../activity";
import { openUrl } from "@tauri-apps/plugin-opener";
import { binariesReady, ensureTool } from "../binaries";
import { banner, clearers, h, memory, modal } from "../core";
import { icon } from "../icons";
import { addJobs, Job, mountQueue, watchJobs } from "../queue";
import { folderField, liveStatus, paths } from "./common";
import { bestMoments, Moment, parseChat } from "./twitch-chat";
import { parseTime, sectionArg, sectionTag, twitchKind } from "./twitch-core";

type Status = { installed: boolean; version: string; node: string; script: string };
type Meta = { kind: string; id: string; title: string; channel: string; thumb: string; duration: number; live: boolean; offline: boolean; subOnly: boolean; downloadable: boolean };
type Info = Meta & { formats: string[] };

const state = memory("twitch", { url: "", folder: "", quality: "best", from: "", to: "", unmute: "quality", wait: true,
  chatStyle: "clear", chatSize: "m", moments: null as { id: string; list: Moment[] } | null });
const SIZES: Record<string, { label: string; w: number; h: number; font: number }> = {
  s: { label: "Small (350 × 500)", w: 350, h: 500, font: 16 },
  m: { label: "Medium (420 × 800)", w: 420, h: 800, font: 20 },
  l: { label: "Full height (560 × 1080)", w: 560, h: 1080, font: 26 },
};
const MAX_CLEAR = 1800; // seconds: transparent ProRes is ~300 MB per minute
let info: Info | null = null;
let infoUrl = "";
let updateChecked = false;

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const clock = (s: number) => [Math.floor(s / 3600), Math.floor(s / 60) % 60, Math.floor(s % 60)].map((n, i) => (i ? String(n).padStart(2, "0") : n)).join(":");
const safeName = (t: string) => t.replace(/[\\/:*?"<>|%]/g, "_").replace(/\s+/g, " ").trim().slice(0, 150);

const chatTool = () => ensureTool("twitch-chat", "The chat is read and drawn by <b>TwitchDownloader</b> (40 MB).");

/** twitch-dlp + Node.js, installed after asking; twitch-dlp itself is updated quietly once per session. */
async function ready(): Promise<Status | null> {
  let s = await invoke<Status>("twitch_status");
  if (s.installed) {
    if (!updateChecked) {
      updateChecked = true;
      invoke<string>("twitch_latest").then((v) => { if (v && v !== s.version) invoke("twitch_install").catch(() => {}); }).catch(() => {});
    }
    return s;
  }
  const yes = await new Promise<boolean>((done) => modal({
    title: "Install the Twitch downloader?",
    body: `<p>Twitch downloads use <b>twitch-dlp</b>, which runs on <b>Node.js</b>. Hermes downloads both once (about 35 MB) into its own folder; nothing is installed on Windows.</p>`,
    actions: [{ label: "Cancel", run: () => done(false) }, { label: "Install", primary: true, run: () => done(true) }],
    onClose: () => done(false),
  }));
  if (!yes) return null;
  const task = startTask("twitch-install", "Installing the Twitch downloader", "twitch");
  const off = await listen<[string, number, number]>("twitch-progress", ({ payload: [stage, done, total] }) =>
    task.update(total ? done / total : null, `${stage}${total ? ` ${Math.round(done / 1048576)} / ${Math.round(total / 1048576)} MB` : ""}`));
  try {
    s = await invoke<Status>("twitch_install");
    updateChecked = true;
    return s;
  } catch (e) {
    banner({ id: "twitch", tone: "warn", icon: "alert", text: `Installing the Twitch downloader failed: ${esc(String(e))}` });
    return null;
  } finally {
    off();
    task.end();
  }
}

export function renderTwitch(view: HTMLElement) {
  clearers.set("twitch", () => { state.state.url = ""; state.state.moments = null; info = null; state.save(); });
  const p = state.state;
  const page = h(`<div class="page twitch">
    <div class="head">
      <div><h3>Twitch</h3><div class="sub">VODs (subscriber-only too), lives from the start, clips and hidden VODs. MP4 ready for Premiere, no conversion.</div></div>
      <div class="right"><span class="chip" id="tw-tool"><span class="dot"></span>twitch-dlp</span></div>
    </div>
    <form class="url" id="tw-form">
      <label class="field">${icon("link")}<input id="tw-url" placeholder="twitch.tv/videos/…, a channel (live), a clip or a TwitchTracker link" autocomplete="off" spellcheck="false"></label>
      <button class="btn" id="tw-check" type="submit">Check</button>
    </form>
    <div id="tw-live"></div>
    <div class="preview" id="tw-preview" hidden></div>
    <div class="opts">
      <div class="opt"><span class="field-label">From</span><label class="field" id="tw-from-box">${icon("clock")}<input id="tw-from" placeholder="Start, e.g. 1:25:00 (empty = beginning)" spellcheck="false"></label></div>
      <div class="opt"><span class="field-label">To</span><label class="field" id="tw-to-box">${icon("clock")}<input id="tw-to" placeholder="End, e.g. 1:40:00 (empty = end)" spellcheck="false"></label></div>
    </div>
    <div class="sub" id="tw-range"></div>
    <div class="opts">
      <div class="opt"><span class="field-label">Quality</span><select class="select" id="tw-quality"></select></div>
      <div class="opt"><span class="field-label">Muted parts</span><select class="select" id="tw-unmute">
        <option value="quality">Unmute when the best audio is available</option><option value="any">Unmute with any audio quality</option><option value="off">Leave muted</option></select></div>
    </div>
    <label class="check" id="tw-wait-box" title="Hermes checks every minute and starts the moment the channel goes live, from the start of the stream"><input type="checkbox" id="tw-wait"><span class="box">${icon("check")}</span>If the channel is offline, wait and download when it goes live</label>
    <div class="opts one" id="tw-dest"></div>
    <div class="row2"><button class="btn primary" id="tw-add" disabled>${icon("download")}Download</button></div>
    <div class="card" id="tw-chat" hidden>
      <div class="row"><div><div class="v"><b>Best moments</b></div><div class="sub" id="tw-moments-sub"></div></div>
        <div class="right"><button class="btn sm" id="tw-find">${icon("search")}Find best moments</button></div></div>
      <div id="tw-moments"></div>
      <div class="row"><div><div class="v"><b>Chat as a video</b></div><div class="sub" id="tw-chat-sub"></div></div>
        <div class="right"><select class="select" id="tw-chat-style"><option value="clear">Transparent (MOV)</option><option value="dark">Dark background (MP4)</option></select>
          <select class="select" id="tw-chat-size">${Object.entries(SIZES).map(([k, s]) => `<option value="${k}">${s.label}</option>`).join("")}</select>
          <button class="btn sm" id="tw-chat-go">${icon("captions")}Make chat video</button></div></div>
    </div>
  </div>`);
  const $ = <T extends HTMLElement>(s: string) => page.querySelector<T>(s)!;
  const urlInput = $<HTMLInputElement>("#tw-url");
  const from = $<HTMLInputElement>("#tw-from"), to = $<HTMLInputElement>("#tw-to");
  const quality = $<HTMLSelectElement>("#tw-quality"), unmute = $<HTMLSelectElement>("#tw-unmute"), wait = $<HTMLInputElement>("#tw-wait");
  const addBtn = $<HTMLButtonElement>("#tw-add");
  const live = liveStatus("twitch-read");
  $("#tw-live").append(live.el);
  $("#tw-dest").append(folderField(p, () => state.save(), "tw-folder"));

  invoke<Status>("twitch_status").then((s) => {
    $("#tw-tool").lastChild!.textContent = s.installed ? `twitch-dlp ${s.version}` : "twitch-dlp · installs on first use";
  });

  urlInput.value = p.url; from.value = p.from; to.value = p.to; unmute.value = p.unmute; wait.checked = p.wait;
  function renderQuality() {
    const list = info?.formats.length ? info.formats : ["1080p60", "720p60", "480p", "360p", "Audio_Only"];
    const label = (f: string) => (f === "Audio_Only" ? "Audio only" : f.replace(/p(\d+)$/, "p $1 fps"));
    quality.innerHTML = [`<option value="best">Best (source)</option>`, ...list.map((f) => `<option value="${esc(f)}">${esc(label(f))}</option>`)].join("");
    quality.value = list.includes(p.quality) ? p.quality : "best";
  }
  function renderRange() {
    const a = parseTime(from.value), b = parseTime(to.value);
    const bad = a === null || b === null || (a != null && b != null && b <= a);
    $("#tw-from-box").classList.toggle("bad", a === null); $("#tw-to-box").classList.toggle("bad", b === null);
    const len = info?.duration && !info.live ? info.duration : 0;
    $("#tw-range").textContent = bad ? "Times look like 1:25:00, 85:00 or 5100 (seconds); To must be after From."
      : a == null && b == null ? (info?.live ? "Whole stream from its start; it keeps downloading until the stream ends." : "Whole video. Fill From / To to download only a part (cut to the nearest ~10 s).")
      : `Only ${clock(a ?? 0)} to ${b == null ? (len ? clock(len) : "the end") : clock(b)}${b != null || len ? ` (${clock((b ?? len) - (a ?? 0))})` : ""}, cut to the nearest ~10 s.`;
    return !bad;
  }
  function sync() {
    const kind = twitchKind(urlInput.value.trim());
    $("#tw-wait-box").hidden = kind !== "channel";
    const checkedThis = info && infoUrl === urlInput.value.trim();
    const notDownloadable = checkedThis && info!.subOnly && !info!.downloadable;
    addBtn.disabled = !kind || !renderRange() || !!notDownloadable;
    renderChat();
  }
  function renderPreview() {
    const pv = $("#tw-preview");
    pv.hidden = !info;
    if (!info) return;
    const badge = info.offline ? `<span class="chip">Offline</span>` : info.live ? `<span class="chip bad">LIVE</span>`
      : info.subOnly ? `<span class="chip" title="The VOD is subscriber-only, but Hermes downloads it from the public stream — no subscription needed">Subscriber-only · bypassed</span>` : "";
    const warn = info.subOnly && !info.downloadable ? `<span class="chip bad">No public stream found</span>` : "";
    pv.innerHTML = `<div class="thumb">${info.thumb ? `<img src="${esc(info.thumb)}" alt="">` : ""}${info.duration && !info.live ? `<span class="dur">${clock(info.duration)}</span>` : ""}</div>
      <div class="meta"><div class="t">${esc(info.title || (info.kind === "clip" ? "Clip" : "Twitch VOD"))}</div><div class="c">${esc(info.channel)}</div><div class="facts">${badge}${warn}</div></div>`;
  }

  /** Title, length and qualities: public GraphQL for the metadata (reads subscriber-only VODs too),
   *  twitch-dlp -F for the exact formats it can pick once installed. */
  async function check() {
    const url = urlInput.value.trim();
    const kind = twitchKind(url);
    if (!kind) return;
    live.set("Reading the Twitch link");
    await binariesReady;
    try {
      const meta = await invoke<Meta>("twitch_meta", { url });
      let formats: string[] = [];
      const s = await invoke<Status>("twitch_status");
      if (s.installed && meta.downloadable && kind !== "channel") {
        const out = await invoke<string>("tool_text", { bin: s.node, args: [s.script, url, "-F"] }).catch(() => "");
        formats = [...out.matchAll(/'(\d+p\d*|Audio_Only)'/g)].map((m) => m[1]).reverse();
      }
      info = { ...meta, formats };
      infoUrl = url;
      if (meta.subOnly && !meta.downloadable) live.fail("This VOD is subscriber-only and no public copy is on Twitch's servers, so it can't be downloaded.");
      else live.done();
    } catch (e) {
      info = null;
      live.fail(`Could not read this link: ${String(e).replace(/^ERROR: /, "")}`);
    }
    renderPreview();
    renderQuality();
    sync();
  }

  $<HTMLFormElement>("#tw-form").onsubmit = (e) => { e.preventDefault(); check(); };
  urlInput.addEventListener("input", () => { p.url = urlInput.value; state.save(true); if (urlInput.value.trim() !== infoUrl) { info = null; renderPreview(); } sync(); });
  urlInput.addEventListener("change", () => { if (urlInput.value.trim() !== infoUrl) check(); });
  for (const [el, key] of [[from, "from"], [to, "to"]] as const) el.addEventListener("input", () => { p[key] = el.value; state.save(true); sync(); });
  quality.onchange = () => { p.quality = quality.value; state.save(); };
  unmute.onchange = () => { p.unmute = unmute.value; state.save(); };
  wait.onchange = () => { p.wait = wait.checked; state.save(); };

  // ----- chat -----
  const chatStyle = $<HTMLSelectElement>("#tw-chat-style"), chatSize = $<HTMLSelectElement>("#tw-chat-size");
  chatStyle.value = p.chatStyle; chatSize.value = p.chatSize;
  chatStyle.onchange = () => { p.chatStyle = chatStyle.value; state.save(); renderChat(); };
  chatSize.onchange = () => { p.chatSize = chatSize.value; state.save(); };
  /** The checked VOD, when its chat can be read by its id (tracker links are deleted VODs: their chat is gone). */
  const vod = () => (info?.kind === "vod" && twitchKind(infoUrl) === "vod" && /^\d+$/.test(info.id) && infoUrl === urlInput.value.trim() ? info : null);
  let jobs: Job[] = [];
  let reading = "";
  let unreadable = ""; // id whose chat file is gone or empty
  function renderChat() {
    const v = vod();
    $("#tw-chat").hidden = !v;
    if (!v) return;
    const job = jobs.filter((j) => j.source === `chat:${v.id}`).pop();
    const busy = !!job && ["queued", "running", "paused"].includes(job.state);
    const found = p.moments?.id === v.id ? p.moments.list : null;
    $<HTMLButtonElement>("#tw-find").disabled = busy;
    $("#tw-moments-sub").textContent = busy ? "Reading the chat: see the queue below. The moments show up here by themselves."
      : found ? found.length ? `${found.length} moments where the chat went wild. Watch opens Twitch at that point; Use fills From / To.` : "The chat never jumped above its usual pace in this VOD."
      : unreadable === v.id ? "This VOD has no chat to read." : "Reads the whole chat and finds where it suddenly speeds up. About 2-3 minutes for a long, busy stream.";
    $("#tw-moments").replaceChildren(...(found ?? []).map((m) => {
      const r = h(`<div class="row tw-moment"><div class="mono">${clock(m.t)}</div><div class="sub"></div>
        <div class="right"><button class="btn sm ghost" data-do="watch">${icon("eye")}Watch</button><button class="btn sm ghost" data-do="use">${icon("clock")}Use</button>
        <button class="btn sm" data-do="get">${icon("download")}Clip</button></div></div>`);
      r.querySelector(".sub")!.textContent = [`${m.n} messages in 15 s`, m.times >= 1.5 ? `${m.times.toFixed(m.times < 10 ? 1 : 0)}× the usual` : "", m.words > 1 ? `${m.word} ×${m.words}` : ""].filter(Boolean).join(" · ");
      r.onclick = (e) => {
        const act = (e.target as HTMLElement).closest<HTMLElement>("[data-do]")?.dataset.do;
        if (act === "watch") openUrl(`https://www.twitch.tv/videos/${v.id}?t=${m.from}s`);
        if (act === "use") { from.value = p.from = clock(m.from); to.value = p.to = clock(m.to); state.save(); sync(); }
        if (act === "get") download(m.from, m.to);
      };
      return r;
    }));
    const a = parseTime(from.value) ?? 0, b = parseTime(to.value) ?? v.duration;
    const long = p.chatStyle === "clear" && b - a > MAX_CLEAR;
    $<HTMLButtonElement>("#tw-chat-go").disabled = long || !renderRange();
    $("#tw-chat-sub").textContent = long ? "Transparent video is about 300 MB per minute: pick a part of up to 30 minutes with From / To, or the dark background."
      : `${p.chatStyle === "clear" ? "Put it on a track above the video in Premiere" : "Put it beside the video"}: same From / To as the download. If the video starts a few seconds early, slide the chat to match.`;
  }
  watchJobs((l) => {
    jobs = l;
    const v = vod();
    const done = v && p.moments?.id !== v.id && reading !== v.id && unreadable !== v.id && l.filter((j) => j.source === `chat:${v.id}` && j.state === "done").pop();
    if (v && done) {
      reading = v.id;
      invoke<ArrayBuffer>("read_file", { path: done.outputs[0] }).then((bytes) => {
        const chat = parseChat(new TextDecoder().decode(bytes));
        if (chat.length) { p.moments = { id: v.id, list: bestMoments(chat) }; state.save(); }
        else unreadable = v.id;
      }).catch(() => { unreadable = v.id; }).finally(() => { reading = ""; renderChat(); });
    }
    renderChat();
  }, () => page.isConnected || !view.childElementCount);
  $("#tw-find").onclick = async () => {
    const v = vod();
    if (!v || !(await chatTool())) return;
    const dir = `${(await paths).data}\\temp\\chat`;
    await invoke("make_dirs", { paths: [dir] });
    p.moments = null; unreadable = "";
    state.save();
    const file = `${dir}\\${v.id}.txt`;
    await addJobs([{ module: "twitch", title: `Best moments: ${v.title}`, pill: "Chat", source: `chat:${v.id}`, steps: [{ type: "run", label: "Reading the chat", bin: "TwitchDownloaderCLI.exe", parser: "percent",
      args: ["chatdownload", "--id", v.id, "-o", file, "-t", "8", "--collision", "Overwrite", "--banner", "false"], outputs: [file] }] }]);
  };
  $("#tw-chat-go").onclick = async () => {
    const v = vod();
    if (!v || !renderRange() || !(await chatTool())) return;
    const { data, bin } = await paths;
    const a = parseTime(from.value) ?? undefined, b = parseTime(to.value) ?? undefined;
    const clear = p.chatStyle === "clear", s = SIZES[p.chatSize];
    const json = `${data}\\temp\\chat\\${v.id}-${Date.now()}.json`;
    const output = `${p.folder}\\${safeName(v.title)} [${v.id}]${sectionTag(a, b)} chat.${clear ? "mov" : "mp4"}`;
    await invoke("make_dirs", { paths: [p.folder, `${data}\\temp\\chat`] });
    const run = (label: string, args: string[], outputs: string[]) => ({ type: "run" as const, label, bin: "TwitchDownloaderCLI.exe", parser: "percent" as const, args: [...args, "--collision", "Overwrite", "--banner", "false"], outputs });
    await addJobs([{ module: "twitch", title: `Chat: ${v.title}`, pill: clear ? "MOV" : "MP4", steps: [
      run("Reading the chat", ["chatdownload", "--id", v.id, "-o", json, "-t", "8", ...(a != null ? ["-b", `${a}s`] : []), ...(b != null ? ["-e", `${b}s`] : [])], []),
      run("Drawing the chat", ["chatrender", "-i", json, "-o", output, "-w", String(s.w), "-h", String(s.h), "--font-size", String(s.font), "--ffmpeg-path", `${bin}\\ffmpeg.exe`,
        ...(clear ? ["--background-color=#00000000", "--outline", '--output-args=-c:v prores_ks -profile:v 4444 -pix_fmt yuva444p10le -vendor apl0 "{save_path}"'] : [])], [output]),
      { type: "delete", paths: [json] },
    ] }]);
  };

  addBtn.onclick = () => { if (renderRange()) download(parseTime(from.value) ?? undefined, parseTime(to.value) ?? undefined); };
  async function download(a?: number, b?: number) {
    const url = urlInput.value.trim();
    const kind = twitchKind(url);
    if (!kind) return;
    const s = await ready();
    if (!s) return;
    $("#tw-tool").lastChild!.textContent = `twitch-dlp ${s.version}`;
    // not checked yet (or checked before twitch-dlp was installed): read title and qualities first
    if (infoUrl !== url || !info?.formats.length) {
      addBtn.disabled = true;
      await check();
      if (!addBtn.isConnected) return;
    }
    await invoke("make_dirs", { paths: [p.folder] });
    const id = url.match(/videos\/(\d+)/)?.[1] ?? url.match(/clip\/([\w-]+)/)?.[1] ?? url.match(/streams?\/(\d+)/)?.[1] ?? "";
    const channel = url.match(/(?:twitch\.tv|twitchtracker\.com|channels|channel)\/([^/?#]+)/)?.[1]?.replace(/^videos$/, "Twitch VOD") ?? "Twitch";
    const base = safeName(info && infoUrl === url && !info.offline ? info.title : kind === "channel" ? `${channel} live ${new Date().toISOString().slice(0, 10)}` : `${channel} ${id}`);
    const output = `${p.folder}\\${base}${id ? ` [${id}]` : ""}${sectionTag(a, b)}.mp4`;
    const args = [s.script, url, "-o", output, "--unmute", p.unmute];
    if (p.quality !== "best") args.push("-f", p.quality);
    if (a != null || b != null) args.push("--download-sections", sectionArg(a, b));
    if (kind === "channel") {
      args.push("--live-from-start");
      if (p.wait) args.push("--retry-streams", "60");
    }
    const subOnly = kind === "vod" && info?.subOnly && infoUrl === url;
    const waiting = kind === "channel" && p.wait && info?.offline;
    await addJobs([{
      module: "twitch", title: base, pill: kind === "channel" ? "LIVE" : kind === "clip" ? "Clip" : subOnly ? "Sub-only" : "VOD",
      steps: [{ type: "run", label: waiting ? "Waiting for the stream, then downloading" : "Downloading", bin: s.node, parser: "twitch", args, outputs: [output] }],
    }]);
    banner({ id: "twitch-added", icon: "check", text: kind === "channel" ? "Live download started from the beginning of the stream. It keeps going until the stream ends; stop it any time in the queue."
      : subOnly ? "Subscriber-only VOD: downloading from Twitch's public stream, no subscription needed." : "Download started in the queue below." });
  }

  renderQuality();
  renderPreview();
  sync();
  if (p.url && !info) check();
  mountQueue(page, "twitch");
  view.append(page);
}
