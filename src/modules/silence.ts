// Silence Cutter: auto-editor (optional tool) finds the pauses and either writes a Premiere timeline (the original
// file with the cuts already made, every cut still adjustable) or a new, shorter file.
import { invoke } from "@tauri-apps/api/core";
import { binariesReady, ensureTool } from "../binaries";
import { banner, clearers, h, memory } from "../core";
import { icon } from "../icons";
import { addJobs, mountQueue, NewJob } from "../queue";
import { fileName, fileTray, folderField, liveStatus, paths, stem, TrayItem } from "./common";

const EXTS = ["mp4", "mkv", "mov", "webm", "m4v", "mp3", "wav", "m4a", "flac"];
const LEVELS = { "-45": "Only near-total silence", "-35": "Normal", "-27": "Strong: quiet background noise too", "-20": "Very strong: noisy recordings" };
const PAUSES = [0.5, 0.8, 1.2, 2];
const MARGINS = { "0.1": "Tight (0.1 s)", "0.2": "Natural (0.2 s)", "0.4": "Relaxed (0.4 s)" };

const ensure = () => ensureTool("auto-editor", "Pauses are found and cut by <b>auto-editor</b> (44 MB).");
const clock = (s: string) => s.replace(/^0:0?/, "").replace(/\.\d+$/, "");

export function renderSilence(view: HTMLElement) {
  const { state, save } = memory("silence", { folder: "", result: "premiere", level: "-35", pause: "0.8", margin: "0.2", tray: [] as TrayItem[] });
  clearers.set("silence", () => { state.tray = []; save(); });
  const options = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `<option value="${k}">${v}</option>`).join("");

  const page = h(`<div class="page silence">
    <div class="head"><div><h3>Silence Cutter</h3><div class="sub">Removes the pauses from a recording: as a Premiere timeline, or straight into a new file</div></div></div>
    <div class="sl-files"></div>
    <div class="opts">
      <div class="opt"><span class="field-label">Result</span><select class="select" id="sl-result">
        <option value="premiere">Premiere timeline: every cut stays adjustable</option><option value="file">New file without the pauses</option></select></div>
      <div class="opt"><span class="field-label">What counts as silence</span><select class="select" id="sl-level">${options(LEVELS)}</select></div></div>
    <div class="opts">
      <div class="opt"><span class="field-label">Cut pauses longer than</span><select class="select" id="sl-pause">${PAUSES.map((p) => `<option value="${p}">${p} seconds</option>`).join("")}</select></div>
      <div class="opt"><span class="field-label">Air left around speech</span><select class="select" id="sl-margin">${options(MARGINS)}</select></div></div>
    <div class="sub" id="sl-hint"></div>
    <div id="sl-live"></div>
    <div class="card" id="sl-preview" hidden></div>
    <div class="opts one" id="sl-dest"></div>
    <div class="row2"><button class="btn" id="sl-try" disabled>${icon("eye")}Preview the cut</button><button class="btn primary" id="sl-go" disabled>${icon("scissors")}Cut silences</button></div>
  </div>`);
  const $ = <T extends HTMLElement>(s: string) => page.querySelector<T>(s)!;
  const go = $<HTMLButtonElement>("#sl-go"), tryIt = $<HTMLButtonElement>("#sl-try");
  const live = liveStatus("silence-preview");
  $("#sl-live").append(live.el);
  $("#sl-dest").append(folderField(state, save, "sl-folder"));
  for (const key of ["result", "level", "pause", "margin"] as const) {
    const s = $<HTMLSelectElement>(`#sl-${key}`);
    s.value = state[key];
    s.onchange = () => { state[key] = s.value; save(); $("#sl-preview").hidden = true; hint(); };
  }
  const hint = () => ($("#sl-hint").textContent = state.result === "premiere"
    ? "In Premiere: File > Import, pick the .xml and open the sequence. It uses your original file, so don't move it afterwards."
    : "Same format as the original. Only the frames around each cut are encoded again.");
  hint();

  const tray = fileTray({ id: "sl-drop", label: "Drop recordings here", exts: EXTS, multiple: true },
    () => state.tray, (l) => { state.tray = l; save(); }, () => update());
  $(".sl-files").append(tray.el);
  let previewing = false;
  function update() {
    const n = tray.pending().length;
    go.disabled = !n;
    tryIt.disabled = !n || previewing;
    go.lastChild!.textContent = n > 1 ? `Cut silences in ${n} files` : "Cut silences";
  }

  /** A pause is cut when it is longer than `pause`; what is left of it is the air on each side. */
  const edit = () => ["--edit", `audio:${state.level}dB`, "--margin", `${state.margin}s`,
    "--smooth", `${Math.max(0.1, Number(state.pause) - 2 * Number(state.margin)).toFixed(2)}s,0.1s`];

  tryIt.onclick = async () => {
    if (!(await ensure())) return;
    previewing = true;
    update();
    const rows: HTMLElement[] = [];
    const todo = tray.pending();
    for (const [i, it] of todo.entries()) {
      live.set(`Listening to ${fileName(it.path)}`, todo.length > 1 ? i / todo.length : undefined);
      let text: string;
      try {
        const out = await invoke<string>("tool_stream", { id: live.stream(), bin: "auto-editor.exe", args: [it.path, ...edit(), "--stats", "--progress", "none"] });
        const len = (k: string) => out.match(new RegExp(`- ${k}:\\s+([\\d:.]+)`))?.[1];
        const left = out.match(/- output:.*?([\d.]+)%/)?.[1], cuts = out.split("cuts:")[1]?.match(/amount:\s+(\d+)/)?.[1] ?? "0";
        text = len("input") && len("output") ? `${clock(len("input")!)} becomes ${clock(len("output")!)}: ${cuts} pauses, ${Math.round(100 - Number(left))}% shorter` : "Nothing but silence at this level";
      } catch (e) {
        text = /empty/i.test(String(e)) ? "Nothing but silence at this level" : String(e);
      }
      const r = h(`<div class="row"><div><div class="v"></div><div class="sub"></div></div></div>`);
      r.querySelector(".v")!.textContent = fileName(it.path);
      r.querySelector(".sub")!.textContent = text;
      rows.push(r);
    }
    live.done();
    previewing = false;
    $("#sl-preview").replaceChildren(...rows);
    $("#sl-preview").hidden = false;
    update();
  };

  go.onclick = async () => {
    if (!(await ensure())) return;
    go.disabled = true;
    await binariesReady;
    await invoke("make_dirs", { paths: [state.folder] });
    const { data } = await paths;
    const todo = tray.pending();
    try {
      const jobs: NewJob[] = [];
      for (const { path } of todo) {
        let input = path;
        const timeline = state.result === "premiere";
        // a dropped file is only a copy inside hermes-data: the timeline needs one that stays, next to it
        if (timeline && path.startsWith(`${data}\\uploads\\`)) {
          input = `${state.folder}\\${fileName(path)}`;
          live.set(`Copying ${fileName(path)} next to the timeline`);
          await invoke("copy_file", { from: path, to: input });
        }
        const output = `${state.folder}\\${stem(input)} (no silence).${timeline ? "xml" : input.split(".").pop()}`;
        jobs.push({ module: "silence", title: fileName(input), pill: timeline ? "Premiere" : "No silence", source: path, steps: [{
          type: "run", label: "Cutting silences", bin: "auto-editor.exe", parser: "percent", outputs: [output],
          args: [input, ...edit(), ...(timeline ? ["--export", "premiere"] : []), "--progress", "ascii", "--no-open", "-o", output] }] });
      }
      tray.assign(todo, await addJobs(jobs));
    } catch (e) {
      const text = document.createElement("span");
      text.textContent = String(e);
      banner({ id: "silence", tone: "warn", icon: "alert", text: `Could not start: ${text.innerHTML}` });
    }
    live.done();
    update();
  };

  update();
  mountQueue(page, "silence");
  view.append(page);
}
