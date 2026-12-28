// T39 test: Silence Cutter. Preview, Premiere timeline (valid, points at the original), shorter file, silent file, a
// dropped file copied next to its timeline, restart. Network only for the first download. Usage: node scripts/t39-test.mjs
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { check, launch, OUT } from "./smoke.mjs";

const DATA = resolve("release/hermes-data"), BIN = join(DATA, "bin"), W = join(OUT, "t39"), OUTDIR = join(W, "out");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 60000) {
  for (const end = Date.now() + ms; ; await sleep(200)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`FAIL: timed out waiting for ${what}`);
  }
}
rmSync(W, { recursive: true, force: true });
mkdirSync(W, { recursive: true });
mkdirSync(DATA, { recursive: true });
rmSync(join(DATA, "queue.json"), { force: true });
if (!process.env.KEEP) rmSync(join(BIN, "auto-editor.exe"), { force: true });
const file = join(DATA, "settings.json");
const s0 = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const talk = join(W, "perché no.mp4"), silent = join(W, "silent.wav");
writeFileSync(file, JSON.stringify({ ...s0, lastModule: "silence", hiddenTools: [], anya: { on: false }, silence: { folder: OUTDIR, tray: [{ path: talk }, { path: silent }] } }));
let app = await launch();
let { page } = app;
const invoke = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
await until(() => existsSync(join(BIN, "ffprobe.exe")), "tools extracted", 120000);
await invoke("binaries_init");
const ffmpeg = (...a) => execFileSync(join(BIN, "ffmpeg.exe"), ["-y", "-v", "error", ...a]);
const length = (f) => Number(execFileSync(join(BIN, "ffprobe.exe"), ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]));
// 60 s: 5 s of sound, 5 s of pause, six times; and a 0.6 s hiccup inside the first sound
ffmpeg("-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=60", "-f", "lavfi", "-i", "sine=440:d=60,volume='if(lt(mod(t,10),5)*(1-between(t,2,2.6)),0.5,0)':eval=frame", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", talk);
ffmpeg("-f", "lavfi", "-i", "anullsrc", "-t", "5", silent);

const done = async () => until(async () => { const { jobs } = await invoke("queue_get"); return jobs.length && jobs.every((j) => ["done", "failed"].includes(j.state)) && jobs; }, "jobs", 120000);
await page.click("#sl-try");
if (!process.env.KEEP) {
  check(/auto-editor/.test(await until(() => page.textContent(".modal"), "question")), "asks before downloading auto-editor");
  await page.click(".modal .btn.primary");
}
await until(() => page.isVisible("#sl-preview"), "preview", 180000);
const said = await page.$$eval("#sl-preview .sub", (l) => l.map((x) => x.textContent));
check(/^1:00 becomes 0?:?3[1-4]: 6 pauses, 4\d% shorter$/.test(said[0]), `preview: ${said[0]}`);
check(/Nothing but silence/.test(said[1]), `silent file: ${said[1]}`);
await page.screenshot({ path: join(OUT, "t39-preview.png"), fullPage: true });
await page.selectOption("#sl-pause", "0.5");
check(!(await page.isVisible("#sl-preview")), "changing an option drops the old preview");
await page.click("#sl-try");
await until(() => page.isVisible("#sl-preview"), "second preview", 60000);
check(/7 pauses/.test(await page.textContent("#sl-preview .sub")), "0.6 s hiccup cut only when shorter pauses are asked for");
await page.selectOption("#sl-pause", "0.8");

await page.click("#sl-go");
await sleep(300);
let jobs = await done();
const xml = jobs[0].outputs[0];
check(jobs[0].state === "done" && xml.endsWith("perché no (no silence).xml"), "timeline written");
check(jobs[1].state === "failed" && /empty/i.test(jobs[1].error), `silent file fails with a reason: ${jobs[1].error}`);
const t = readFileSync(xml, "utf8");
const parsed = await page.evaluate((x) => { const d = new DOMParser().parseFromString(x, "text/xml"); return { bad: !!d.querySelector("parsererror"), root: d.documentElement.tagName, clips: d.querySelectorAll("video clipitem").length, url: d.querySelector("pathurl")?.textContent, end: Number(d.querySelector("sequence > duration").textContent) }; }, t);
check(!parsed.bad && parsed.root === "xmeml" && parsed.clips === 6 && resolve(parsed.url) === talk && parsed.end > 900 && parsed.end < 1020, `Premiere timeline: ${parsed.clips} clips, ${parsed.end} frames, from ${parsed.url}`);
const log = await invoke("queue_log", { id: jobs[0].id });
check(log.length < 8, `console without progress noise (${log.length} lines)`);

// ---- shorter file ----
await invoke("queue_clear_module", { module: "silence" });
await app.close();
let s = JSON.parse(readFileSync(file, "utf8"));
writeFileSync(file, JSON.stringify({ ...s, silence: { ...s.silence, result: "file", tray: [{ path: talk }] } }));
app = await launch(); page = app.page;
await page.click("#sl-go");
await sleep(300);
jobs = await done();
check(jobs[0].state === "done", `file cut ${jobs[0].error}`);
const cut = length(jobs[0].outputs[0]);
check(cut > 31 && cut < 35 && Math.abs(length(talk) - 60) < 0.5, `60 s became ${cut.toFixed(1)} s, original untouched`);

// ---- dropped file: the timeline can't depend on Hermes's own copy ----
await invoke("queue_clear_module", { module: "silence" });
await page.evaluate(() => document.querySelector("[data-clear-all]").click());
await page.selectOption("#sl-result", "premiere");
const copy = join(DATA, "uploads", "1", "dropped.mp4");
mkdirSync(join(copy, ".."), { recursive: true });
execFileSync("cmd", ["/c", "copy", "/y", talk, copy]);
await app.close();
s = JSON.parse(readFileSync(file, "utf8"));
writeFileSync(file, JSON.stringify({ ...s, silence: { ...s.silence, tray: [{ path: copy }] } }));
app = await launch(); page = app.page;
await page.click("#sl-go");
await sleep(500);
jobs = await done();
const kept = join(OUTDIR, "dropped.mp4");
check(jobs[0].state === "done" && statSync(kept).size === statSync(copy).size && readFileSync(jobs[0].outputs[0], "utf8").includes(kept.replaceAll("\\", "/")), "dropped file copied next to its timeline");
check((await page.inputValue("#sl-result")) === "premiere", "choices survive a restart");
check(app.errors.length === 0, `no console errors ${app.errors.join(" | ")}`);
await app.close();
console.log("T39 TEST PASSED");
