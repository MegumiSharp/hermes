// T37 test: video encoder choice (automatic / processor), even volume, sponsors cut out, notification when the queue
// ends. Needs network. Usage: node scripts/t37-test.mjs
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { check, launch, OUT } from "./smoke.mjs";

const DATA = resolve("release/hermes-data"), BIN = join(DATA, "bin"), W = join(OUT, "t37");
const SPONSORED = "https://www.youtube.com/watch?v=0e3GPea1Tyg"; // 1541 s, about 80 s marked on SponsorBlock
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
const file = join(DATA, "settings.json");
const s0 = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
delete s0.encoder; delete s0.notifyDone;
const src = join(W, "quiet talk.mp4");
writeFileSync(file, JSON.stringify({ ...s0, lastModule: "settings", anya: { on: false }, cookies: { ...s0.cookies, youtube: "none" },
  converter: { folder: W, preset: "h264", height: 0, fps: 0, quality: "high", tray: [{ path: src }] },
  video: { format: "mp3", folder: W, eagle: false, url: "", cover: false, lyrics: false } }));
let app = await launch();
let { page } = app;
const invoke = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
const ff = (exe, ...a) => execFileSync(join(BIN, exe), a, { stdio: ["ignore", "pipe", "pipe"] }).toString();
const last = async () => (await invoke("queue_get")).jobs.at(-1);
const finished = async (what, ms) => { const j = await until(async () => { const j = await last(); return ["done", "failed"].includes(j?.state) && j; }, what, ms); check(j.state === "done", `${what} ${j.error}`); return j; };

// ---- encoder ----
const sel = "#encoder";
await until(async () => (await page.$$eval(`${sel} option`, (o) => o.length)) === 5, "encoders tried", 120000);
const opts = await page.$$eval(`${sel} option`, (o) => o.map((x) => ({ id: x.value, text: x.textContent, off: x.disabled })));
console.log(`    ${opts.map((o) => o.text).join(" | ")} · ${await page.textContent("#encoder-pc")}`);
check(!opts.find((o) => o.id === "cpu").off && /^Automatic \(/.test(opts[0].text), "automatic names its choice, the processor always available");
await page.screenshot({ path: join(OUT, "t37-settings.png"), fullPage: true });
const best = opts.slice(1).find((o) => !o.off).id;
// a quiet voice-like track: about -40 LUFS
ff("ffmpeg.exe", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=6", "-f", "lavfi", "-i", "sine=300:d=6,volume=0.05", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", src);
const lufs = (f) => Number(spawnSync(join(BIN, "ffmpeg.exe"), ["-hide_banner", "-i", f, "-af", "ebur128", "-f", "null", "-"]).stderr.toString().match(/I:\s+(-?[\d.]+) LUFS\s+Threshold/g).at(-1).match(/-?[\d.]+/)[0]);
for (const [choice, codec, name] of [["auto", "h264", best === "cpu" ? "libx264" : `h264_${best}`], ["cpu", "h264", "libx264"], ["cpu", "hevc", "libx265"]]) {
  await page.click('.nav[data-id="settings"]');
  await until(async () => (await page.$$eval(`${sel} option`, (o) => o.length)) === 5, "encoder row");
  await page.selectOption(sel, choice);
  await page.click('.nav[data-id="converter"]');
  await page.selectOption("#c-preset", codec === "hevc" ? "h265" : "h264");
  if (choice === "cpu" && !(await page.isChecked("#c-loud"))) await page.click("#c-loud-box");
  await until(async () => /Encoded by/.test(await page.textContent("#c-hint")), "encoder named in the converter");
  check((choice === "cpu") === /processor/.test(await page.textContent("#c-hint")) || best === "cpu", `converter says it: ${await page.textContent("#c-hint")}`);
  await page.click("#c-go");
  await sleep(400);
  const j = await finished(`converted with ${name}`, 90000);
  const args = j.steps[0].args.join(" ");
  check(args.includes(name) && ff("ffprobe.exe", "-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_name", "-of", "csv=p=0", j.outputs[0]).trim() === codec, `${name} really used`);
  const level = lufs(j.outputs[0]);
  check(choice === "cpu" ? Math.abs(level + 14) < 2 : level < -30, `volume ${choice === "cpu" ? "evened out" : "untouched"}: ${level} LUFS`);
  await invoke("queue_clear_finished");
  await page.click('.nav[data-id="settings"]');
  await page.click('.nav[data-id="converter"]');
  await page.evaluate(() => document.querySelector("[data-clear-all]")?.click());
  // same file again
  const s = JSON.parse(readFileSync(file, "utf8"));
  if (choice !== "cpu" || codec !== "hevc") {
    await app.close();
    writeFileSync(file, JSON.stringify({ ...s, converter: { ...s.converter, tray: [{ path: src }] } }));
    app = await launch(); page = app.page;
  }
}
await page.selectOption("#c-preset", "audio");
check(!(await page.isVisible("#c-loud-box")), "no volume option for a copied track");

// ---- sponsors ----
await page.click('.nav[data-id="video"]');
await page.fill("#v-url", SPONSORED);
await page.click("#v-fetch");
await until(() => page.$("#v-preview:not([hidden]):not(.error) .t"), "preview", 120000);
await page.click("#v-sponsor-box");
await page.screenshot({ path: join(OUT, "t37-video.png") });
await page.fill("#v-from", "1:00");
check(!(await page.isVisible("#v-sponsor-box")), "not offered for clips");
await page.fill("#v-from", "");
await page.click("#v-add");
await sleep(500);
const v = await finished("video without sponsors", 240000);
const len = Number(ff("ffprobe.exe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", v.outputs[0]));
check(len > 1380 && len < 1500, `sponsors cut out: 1541 s became ${Math.round(len)} s`);

// ---- notification: sent when the queue ends and Hermes isn't in front ----
check((await invoke("notify", { title: "Hermes: all done", body: "Test notification" })) === true, "Windows accepted the notification");
const sent = []; // what the page really asks the backend to show
page.on("request", (r) => { if (/ipc\.localhost\/notify$/.test(r.url())) sent.push(r.postDataJSON()); });
await page.evaluate(() => { document.hasFocus = () => false; });
const job = (title, bin, args) => ({ module: "converter", title, steps: [{ type: "run", label: "x", bin, parser: "plain", args }] });
await invoke("queue_add", { jobs: [job("first", "ffmpeg.exe", ["-version"]), job("second", "ffmpeg.exe", ["-version"]), job("broken", "ffmpeg.exe", ["-i", "nope.mp4"])] });
await until(() => sent.length, "notification", 30000);
await sleep(3000);
check(sent.length === 1 && /failed/.test(sent[0].title) && sent[0].body === "2 finished\nFailed: broken", `one notification at the end, not per file: ${JSON.stringify(sent)}`);
check(app.errors.length === 0, `no console errors ${app.errors.join(" | ")}`);
await app.close();
const s = JSON.parse(readFileSync(file, "utf8"));
check(s.encoder === "cpu" && s.converter.loud === true && s.video.sponsor === true, "choices remembered");
delete s.encoder;
writeFileSync(file, JSON.stringify(s));
console.log("T37 TEST PASSED");
