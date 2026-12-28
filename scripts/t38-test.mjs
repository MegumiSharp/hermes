// T38 test: Twitch chat. Moments found in a made-up chat (under node), then on a real VOD: chat read, moments listed,
// Use fills From / To, 30 s of chat drawn as a transparent and as a dark video. Needs network.
// Usage: node scripts/t38-test.mjs
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bestMoments, parseChat } from "../src/modules/twitch-chat.ts";
import { check, launch, OUT } from "./smoke.mjs";

// ---- the finder ----
const stamp = (t) => `[${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}]`;
function madeUp(every, bursts) {
  const lines = [];
  for (let t = 0; t < 7200; t++) {
    if (t % every === 0) lines.push(`${stamp(t)} user${t % 7}: hello chat number ${t}`);
    for (const [at, n, word] of bursts) if (t >= at && t < at + 10) for (let i = 0; i < n; i++) lines.push(`${stamp(t)} fan${i}: ${word} what`);
  }
  return parseChat(lines.join("\r\n"));
}
for (const [size, every, n] of [["small", 20, 1], ["busy", 1, 5]]) {
  const m = bestMoments(madeUp(every, [[1800, n, "KEKW"], [5400, n, "Clip:it"]]));
  check(m.length === 2 && Math.abs(m[0].t - 1800) <= 15 && Math.abs(m[1].t - 5400) <= 15 && m[0].word === "KEKW", `${size} channel: both bursts found, nothing else (${m.map((x) => `${x.t}s ${x.word} ×${x.words}`).join(", ")})`);
  check(m[0].from <= 1790 && m[0].to >= 1810 && m[0].from % 10 === 0, `clip around it: ${m[0].from}-${m[0].to}`);
}
check(bestMoments(madeUp(3, [])).length === 0 && bestMoments([]).length === 0, "steady or empty chat: no moments");
check(parseChat("[12:03] a: b: c")[0].t === 723 && parseChat("garbage").length === 0, "times without hours, lines that aren't messages");

const DATA = resolve("release/hermes-data"), BIN = join(DATA, "bin"), W = join(OUT, "t38");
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
if (!process.env.KEEP) rmSync(join(BIN, "TwitchDownloaderCLI.exe"), { force: true });
const file = join(DATA, "settings.json");
const s0 = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
writeFileSync(file, JSON.stringify({ ...s0, lastModule: "twitch", anya: { on: false }, twitch: { folder: W } }));
let app = await launch();
let { page } = app;
const invoke = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
const probe = (f, e) => execFileSync(join(BIN, "ffprobe.exe"), ["-v", "error", "-show_entries", e, "-of", "csv=p=0", f]).toString().trim();
await until(() => existsSync(join(BIN, "yt-dlp.exe")) && existsSync(join(BIN, "ffprobe.exe")), "tools extracted", 120000);
await invoke("binaries_init");
// a VOD of a normal length: 20 minutes to 3 hours
const list = JSON.parse(execFileSync(join(BIN, "yt-dlp.exe"), ["-J", "--flat-playlist", "--playlist-end", "30", "https://www.twitch.tv/gamesdonequick/videos?filter=highlights&sort=time"], { maxBuffer: 1e8 }));
const vod = list.entries.filter((e) => e.duration > 1200 && e.duration < 7200).sort((a, b) => (b.view_count ?? 0) - (a.view_count ?? 0))[0];
console.log(`    ${vod.url} ${vod.title} ${Math.round(vod.duration / 60)} min`);
check(!(await page.isVisible("#tw-chat")), "chat tools hidden without a VOD");
await page.fill("#tw-url", vod.url);
await page.click("#tw-check");
await until(() => page.isVisible("#tw-chat"), "chat tools", 60000);
await page.click("#tw-find");
if (!process.env.KEEP) {
  check(/TwitchDownloader/.test(await until(() => page.textContent(".modal"), "question")), "asks before downloading the chat tool");
  await page.click('.modal .btn.primary');
}
const t0 = Date.now();
await until(async () => (await invoke("queue_get")).jobs.length, "chat job", 120000);
check(await page.isDisabled("#tw-find"), "busy while the chat is read");
await until(async () => { const j = (await invoke("queue_get")).jobs[0]; if (j.state === "failed") throw new Error(`FAIL: ${j.error}`); return j.state === "done"; }, "chat read", 400000);
await until(async () => /moments where|never jumped/.test(await page.textContent("#tw-moments-sub")), "moments shown", 20000);
const rows = await page.$$eval(".tw-moment", (r) => r.map((x) => `${x.querySelector(".mono").textContent} ${x.querySelector(".sub").textContent}`));
console.log(`    read in ${Math.round((Date.now() - t0) / 1000)} s\n    ${rows.join("\n    ")}`);
check(rows.length > 0 && rows.length <= 12, `${rows.length} moments in a real chat`);
await page.screenshot({ path: join(OUT, "t38-moments.png"), fullPage: true });
await page.click('.tw-moment [data-do="use"]');
check(/^\d+:\d\d:\d\d$/.test(await page.inputValue("#tw-from")) && /Only/.test(await page.textContent("#tw-range")), `Use fills From / To: ${await page.textContent("#tw-range")}`);

// ---- chat video ----
await page.fill("#tw-from", ""); await page.fill("#tw-to", "");
await page.fill("#tw-to", "0:31:00");
check(await page.isDisabled("#tw-chat-go") || vod.duration <= 1800, "transparent video refused above 30 minutes, with the reason");
const at = await page.textContent(".tw-moment .mono");
const [h, m, s] = at.split(":").map(Number);
const from = h * 3600 + m * 60 + s;
await page.fill("#tw-from", String(from)); await page.fill("#tw-to", String(from + 30));
await page.selectOption("#tw-chat-size", "s");
await invoke("queue_clear_finished");
await page.click("#tw-chat-go");
await until(async () => (await invoke("queue_get")).jobs.length === 1, "first chat video");
await page.selectOption("#tw-chat-style", "dark");
await page.click("#tw-chat-go");
const jobs = await until(async () => { const { jobs } = await invoke("queue_get"); return jobs.length === 2 && jobs.every((j) => ["done", "failed"].includes(j.state)) && jobs; }, "chat videos", 240000);
check(jobs.every((j) => j.state === "done"), `both drawn ${jobs.map((j) => j.error).join(" ")}`);
for (const [j, codec, pix] of [[jobs[0], "prores", /^yuva/], [jobs[1], "h264", /^yuv420p/]]) {
  const [c, w, hh, p] = probe(j.outputs[0], "stream=codec_name,width,height,pix_fmt").split(",");
  const d = Number(probe(j.outputs[0], "format=duration"));
  check(c === codec && w === "350" && hh === "500" && pix.test(p) && Math.abs(d - 30) < 1.5, `${codec} ${w}×${hh} ${p}, ${d.toFixed(1)} s`);
}
// something is really drawn, and the rest really is see-through
const alpha = execFileSync(join(BIN, "ffmpeg.exe"), ["-v", "error", "-ss", "25", "-i", jobs[0].outputs[0], "-frames:v", "1", "-vf", "alphaextract,format=gray", "-f", "rawvideo", "-"], { maxBuffer: 1e8 });
const solid = alpha.filter((x) => x > 200).length / alpha.length;
check(solid > 0.01 && solid < 0.7, `${Math.round(solid * 100)}% of the picture is chat, the rest transparent`);
execFileSync(join(BIN, "ffmpeg.exe"), ["-y", "-v", "error", "-f", "lavfi", "-i", "color=0x3060a0:s=350x500", "-ss", "25", "-i", jobs[0].outputs[0], "-filter_complex", "overlay", "-frames:v", "1", join(OUT, "t38-chat.png")]);
check(!readdirSync(join(DATA, "temp", "chat")).some((f) => f.endsWith(".json")), "chat data deleted afterwards");

await app.close();
app = await launch(); page = app.page;
await until(async () => (await page.$$(".tw-moment")).length === rows.length, "moments after a restart", 60000);
check((await page.inputValue("#tw-chat-style")) === "dark", "moments and choices survive a restart");
check(app.errors.length === 0, `no console errors ${app.errors.join(" | ")}`);
await app.close();
console.log("T38 TEST PASSED");
