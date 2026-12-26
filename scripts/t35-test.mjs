// T35 test: From / To in the Video Downloader. Times checked in the page, then real clips of one YouTube video queued
// together: precise (exact seconds, H.264 + AAC MP4), keyframe cut (original codecs), MP3; fields survive a restart.
// Needs network. Usage: node scripts/t35-test.mjs
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseLinks } from "../src/modules/links.ts";
import { check, launch, OUT } from "./smoke.mjs";

check(JSON.stringify(parseLinks("1. https://a.com/x, youtu.be/abc\r\nhttps://a.com/x some words e.g. this\nhttps://b.com/?u=https://c.com/1;")) ===
  JSON.stringify(["https://a.com/x", "https://youtu.be/abc", "https://b.com/?u=https://c.com/1"]), "links read from messy text, once each");

const EXE = resolve("release/Hermes.exe");
const DATA = resolve("release/hermes-data");
const BIN = join(DATA, "bin");
const W = join(OUT, "t35");
const URL = "https://www.youtube.com/watch?v=aqz-KE-bpKQ"; // Big Buck Bunny, 10:35
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 60000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`FAIL: timed out waiting for ${what}`);
    await sleep(200);
  }
}
rmSync(W, { recursive: true, force: true });
mkdirSync(W, { recursive: true });
rmSync(join(DATA, "queue.json"), { force: true });
const s0 = JSON.parse(readFileSync(join(DATA, "settings.json"), "utf8"));
writeFileSync(join(DATA, "settings.json"), JSON.stringify({ ...s0, lastModule: "video", anya: { on: false }, cookies: { ...s0.cookies, youtube: "none" },
  video: { format: "1080", folder: W, eagle: false, url: "", premiere: false, wholeList: false, cover: true, lyrics: true, wav: false } }));
let app = await launch(EXE);
let { page } = app;
const invoke = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
const text = (s) => page.textContent(s);
const ready = () => until(() => page.$("#v-preview:not([hidden]):not(.error) .t"), "preview", 90000);
await page.waitForSelector("#v-url");
// an outdated yt-dlp can't read YouTube links properly: wait for the automatic update
const latest = (await invoke("binaries_latest")).versions["yt-dlp"];
await until(async () => { const v = execFileSync(join(BIN, "yt-dlp.exe"), ["--version"]).toString().trim(); return !latest || JSON.stringify(latest).includes(v); }, `yt-dlp ${JSON.stringify(latest)}`, 90000).catch((e) => console.log(`note: ${e.message}`));

async function add({ from, to, format, precise }) {
  await page.fill("#v-url", URL);
  await page.click("#v-fetch");
  await sleep(300);
  await ready();
  await page.click("#v-format");
  await page.click(`[data-format="${format}"]`);
  await page.fill("#v-from", from);
  await page.fill("#v-to", to);
  if (precise != null && (await page.isChecked("#v-precise")) !== precise) await page.click("#v-precise-box");
  return text("#v-container");
}

// ---- the fields ----
await page.fill("#v-url", URL);
await page.click("#v-fetch");
await sleep(300);
await ready();
check(/Whole video/.test(await text("#v-range")) && !(await page.isVisible("#v-precise-box")), "empty times = whole video, no Precise cut");
for (const [a, b, why] of [["2:00", "1:00", /To must be after From/], ["abc", "", /Times look like/], ["20:00", "", /past the end/]]) {
  await page.fill("#v-from", a); await page.fill("#v-to", b);
  check((await page.isDisabled("#v-add")) && why.test(await text("#v-range")), `"${a}" to "${b}" refused: ${await text("#v-range")}`);
}
await page.fill("#v-from", ""); await page.fill("#v-to", "0");
check(await page.isDisabled("#v-add"), "To = 0 refused");

// ---- three clips at once ----
const precise = await add({ from: "1:03", to: "1:25", format: "1080", precise: true });
check(/Only 1:03 to 1:25 \(0:22\)/.test(await text("#v-range")) && /exact second.*MP4/.test(precise), `announced: ${await text("#v-range")} ${precise}`);
await page.screenshot({ path: join(OUT, "t35-clip.png") });
await page.click("#v-add");
await until(async () => (await page.inputValue("#v-url")) === "", "form cleared");
check((await page.inputValue("#v-from")) === "" && (await page.inputValue("#v-to")) === "", "From / To cleared, the next video isn't cut by mistake");
const fast = await add({ from: "2:03", to: "2:25", format: "1080", precise: false });
check(/few seconds before From/.test(fast), `keyframe cut announced: ${fast}`);
await page.click("#v-add");
await until(async () => (await page.inputValue("#v-url")) === "", "form cleared");
await add({ from: "1:03", to: "1:25", format: "mp3" });
check(!(await page.isVisible("#v-precise-box")), "audio is always exact: no Precise cut");
await page.click("#v-add");

const seen = {}; // progress must move, not jump from 0 to 100
const jobs = await until(async () => {
  const all = (await invoke("queue_get")).jobs.filter((x) => x.module === "video");
  for (const j of all) if (j.progress > 0.02 && j.progress < 0.98) (seen[j.id] ??= new Set()).add(Math.round(j.progress * 100));
  return all.length === 3 && all.every((j) => ["done", "failed"].includes(j.state)) && all;
}, "3 clips", 180000);
for (const j of jobs) check(j.state === "done", `${j.pill} ${j.title}: ${j.state} ${j.error}`);
const probe = (f) => JSON.parse(execFileSync(join(BIN, "ffprobe.exe"), ["-v", "error", "-show_entries", "stream=codec_name,height,start_time:format=duration", "-of", "json", f]).toString());
const file = (re) => jobs.flatMap((j) => j.outputs).find((o) => re.test(o) && existsSync(o));
const p = probe(file(/\(0h01m03-0h01m25\)\.mp4$/));
check(Math.abs(p.format.duration - 22) < 0.15 && p.streams[0].codec_name === "h264" && p.streams[0].height === 1080 && p.streams[1].codec_name === "aac" && Number(p.streams[0].start_time) < 0.05, `precise clip: ${p.format.duration} s, H.264 1080p + AAC`);
const q = probe(file(/\(0h02m03-0h02m25\)\.\w+$/));
check(q.format.duration > 21 && q.format.duration < 35, `keyframe clip: ${q.format.duration} s, ${q.streams.map((s) => s.codec_name).join(" + ")}`);
const m = probe(file(/\(0h01m03-0h01m25\)\.mp3$/));
check(Math.abs(m.format.duration - 22) < 0.15, `MP3 clip: ${m.format.duration} s`);
check(Object.values(seen).some((s) => s.size >= 2), `progress moves: ${Object.values(seen).map((s) => [...s].join(",")).join(" | ")}`);
const log = (await invoke("queue_log", { id: jobs[0].id }));
check(!log.some((l) => /^(out_time|frame|speed|bitrate)/.test(l)), "FFmpeg's progress lines stay out of the console");

// ---- several links: 19 videos and a dead one ----
const ids = JSON.parse(execFileSync(join(BIN, "yt-dlp.exe"), ["-J", "--flat-playlist", "--playlist-end", "19", "https://www.youtube.com/@BlenderStudio/videos"], { maxBuffer: 1e8 }).toString()).entries.map((e) => `https://www.youtube.com/watch?v=${e.id}`);
const DEAD = "https://www.youtube.com/watch?v=xxxxxxxxxxx";
const list = [...ids.slice(0, 10), DEAD, ...ids.slice(10)];
await invoke("queue_clear_module", { module: "video" });
await invoke("queue_pause_all", { paused: true }); // only the reading is tested: don't download 19 whole videos
await page.evaluate((text) => {
  const data = new DataTransfer(); data.setData("text", text);
  document.querySelector("#v-url").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
}, list.join("\r\n"));
check((await page.isVisible("#v-links")) && !(await page.isVisible("#v-url")) && !(await page.isVisible("#v-clip")), "pasting several links in the one-link field switches to Several links");
check(new RegExp(`^${list.length} links`).test(await text("#v-links-n")), `counted: ${await text("#v-links-n")}`);
await page.screenshot({ path: join(OUT, "t35-links.png") });
const t0 = Date.now();
await page.click("#v-add");
await until(() => page.isVisible("#v-links-live .live"), "progress shown");
await page.click('.nav[data-id="converter"]'); // reading goes on while another tool is open
await sleep(1500);
await page.click('.nav[data-id="video"]');
await until(() => page.isVisible("#v-links-bad"), "all links read", 150000);
const queued = (await invoke("queue_get")).jobs.filter((x) => x.module === "video");
check(queued.length === ids.length && new Set(queued.map((j) => j.title)).size > ids.length * 0.8, `${queued.length} videos queued with their titles in ${Math.round((Date.now() - t0) / 1000)} s`);
check((await page.inputValue("#v-links")).trim() === DEAD && (await text("#v-links-bad")).includes(DEAD), `only the dead link is left, with the reason: ${await text("#v-links-bad")}`);
await page.screenshot({ path: join(OUT, "t35-links-done.png") });
await invoke("queue_clear_module", { module: "video" });
for (const j of (await invoke("queue_get")).jobs.filter((x) => x.module === "video")) await invoke("queue_action", { id: j.id, action: "remove" });
await invoke("queue_pause_all", { paused: false });
await page.click('[data-multi="0"]');

// ---- restart, and Premiere clips ----
await add({ from: "0:10", to: "0:20", format: "1080" });
await page.click("#v-premiere-box");
check(!(await page.isVisible("#v-precise-box")) && /exact second.*Premiere-ready/.test(await text("#v-container")), "Premiere clips are always exact");
check(app.errors.length === 0, `no console errors ${app.errors.join(" | ")}`);
await page.click("#wc-close").catch(() => {});
await sleep(1500);
app = await launch(EXE);
page = app.page;
await page.waitForSelector("#v-url");
check((await page.inputValue("#v-from")) === "0:10" && (await page.inputValue("#v-to")) === "0:20" && !(await page.isChecked("#v-precise")) && (await page.isChecked("#v-premiere")), "From, To, Precise cut and Premiere remembered");
await page.click('[data-multi="1"]');
check((await page.inputValue("#v-links")).trim() === DEAD, "the links left are remembered too");
await app.close();
console.log("T35 TEST PASSED");
