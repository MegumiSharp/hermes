// T15 test: Spotify official sources (a song spotDL matches to an osu! upload), live feedback while
// reading a link, gradual progress bar. Needs network. Usage: node scripts/t15-test.mjs
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { check, launch, OUT } from "./smoke.mjs";

const EXE = resolve("release/Hermes.exe");
const DATA = resolve("release/hermes-data");
const W = join(OUT, "t15");
const only = (s) => !process.env.ONLY || process.env.ONLY.split(",").includes(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const invoke = (page, cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
const jobs = async (page) => (await invoke(page, "queue_get")).jobs;
const settingsFile = () => JSON.parse(readFileSync(join(DATA, "settings.json"), "utf8"));
async function until(fn, what, ms = 60000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`FAIL: timed out waiting for ${what}`);
    await sleep(300);
  }
}
/** Waits for the next top-level spotify job; returns it with every progress value seen while running. */
async function watchJob(page, seen, ms = 600000) {
  const id = await until(async () => (await jobs(page)).find((j) => j.module === "spotify" && !j.parent && !seen.has(j.id))?.id, "spotify job queued", 30000);
  seen.add(id);
  const progress = new Set();
  const j = await until(async () => {
    const x = (await jobs(page)).find((y) => y.id === id);
    if (x.state === "running") progress.add(Math.round(x.progress * 100));
    return ["done", "failed"].includes(x.state) ? x : null;
  }, "spotify job", ms);
  return { j, progress };
}
const BIRDBRAIN = "https://open.spotify.com/track/2DAZakhs7RRCoM6pvLpUEz"; // spotDL picks an osu! upload for it

rmSync(W, { recursive: true, force: true });
mkdirSync(W, { recursive: true });
rmSync(join(DATA, "queue.json"), { force: true });
const S = join(W, "spotify");
writeFileSync(join(DATA, "settings.json"), JSON.stringify({ lastModule: "spotify", autoUpdateYtdlp: false, cookies: { youtube: "none" }, spotify: { folder: S, format: "opus" } }));
execFileSync("node", ["scripts/spotify-match-test.mjs"], { stdio: "inherit" });

const app = await launch(EXE);
const { page } = app;
const seen = new Set();
await page.waitForSelector("#s-url");

if (only("source")) {
  await page.fill("#s-url", BIRDBRAIN);
  await page.click("#s-fetch");
  await until(() => page.isVisible(".live"), "live feedback while reading", 5000);
  check((await page.textContent(".live .live-t")).length > 0, `says what it is doing: "${await page.textContent(".live .live-t")}"`);
  await until(async () => /\d+ s/.test(await page.textContent(".live .live-time")), "elapsed time shown", 5000);
  await page.click(".live-more");
  await until(async () => (await page.textContent(".live-log")).length > 0, "Details shows the tool's output", 60000);
  await page.screenshot({ path: join(OUT, "t15-reading.png") });
  await until(async () => (await page.textContent("#s-list").catch(() => "")).includes("BIRDBRAIN"), "song listed before the check ends", 120000);
  await until(() => page.$eval("#s-add", (b) => !b.disabled), "sources checked", 300000);
  check(!(await page.isVisible(".live")), "feedback gone when done");
  const song = settingsFile().spotify.songs[0];
  check(["ok", "fixed"].includes(song.src?.status), `reliable source found (${song.src?.status}: "${song.src?.title}" by ${song.src?.channel})`);
  check(!/osu|Yinchiko|VinCent/i.test(`${song.src.title} ${song.src.channel}`), "not a fan / osu! upload");
  check(/Jamie Paige/i.test(song.src.channel), "official artist source");
  const shown = async () => (await page.textContent(".s-row .s-q")).trim();
  const opus = await shown();
  check(/^OPUS \d{2,3} kbps$/.test(opus), `format and bitrate per song: ${opus}`);
  check((await page.textContent(".s-head")).includes(opus), "and for the whole list");
  await page.screenshot({ path: join(OUT, "t15-checked.png") });
  await page.selectOption("#s-format", "m4a");
  check(/^M4A \d{2,3} kbps$/.test(await shown()), `follows the chosen format: ${await shown()}`);
  await page.selectOption("#s-format", "mp3");
  check((await shown()) === "MP3 320 kbps", "MP3 320 kbps");
  await page.selectOption("#s-format", "opus");
  await page.click("#s-add");
  const { j, progress } = await watchJob(page, seen);
  check(j.state === "done", `download done${j.error ? ": " + j.error : ""}`);
  check([...progress].some((p) => p > 0 && p < 100), `progress moves before the song is finished (${[...progress].join(", ")}%)`);
  const log = await invoke(page, "queue_log", { id: j.id });
  check(!log.some((l) => l.includes("Searching for song")), "spotDL used the checked source (no search of its own)");
  check(readdirSync(S).some((f) => /BIRDBRAIN.*\.opus$/i.test(f)), `saved as Opus: ${readdirSync(S).join(", ")}`);
  const file = join(S, readdirSync(S).find((f) => /BIRDBRAIN.*\.opus$/i.test(f)));
  const info = JSON.parse(execFileSync(join(DATA, "bin", "ffprobe.exe"), ["-v", "error", "-select_streams", "a:0", "-show_entries", "packet=size:stream=codec_name:format=duration", "-of", "json", file], { maxBuffer: 1e9 }));
  const real = info.packets.reduce((a, p) => a + Number(p.size), 0) * 8 / Number(info.format.duration) / 1000;
  check(info.streams[0].codec_name === "opus" && Math.abs(real - parseInt(opus.slice(5))) <= 6, `the saved file really is Opus at ${real.toFixed(0)} kbps (shown: ${opus})`);
}

if (only("lost")) {
  // one good song and one whose video doesn't exist: spotDL exits with 0, Hermes must not say "done"
  const good = settingsFile().spotify.songs[0];
  const { src, use, ...song } = good;
  const list = [{ ...song, download_url: src.url }, { ...song, name: "Gone", song_id: "0000000000000000000000", url: "https://open.spotify.com/track/0000000000000000000000", download_url: "https://music.youtube.com/watch?v=AAAAAAAAAAA" }];
  const listFile = await invoke(page, "write_job_file", { name: "lost-test.spotdl", text: JSON.stringify(list) });
  const L = join(W, "lost");
  await invoke(page, "queue_add", { jobs: [{ module: "spotify", title: "lost", pill: "OPUS", steps: [{ type: "run", label: "Downloading", bin: "spotdl.exe", parser: "spotDl", duration: 2,
    args: ["download", listFile, "--output", `${L}\\{artists} - {title}.{output-ext}`, "--format", "opus", "--bitrate", "disable", "--print-errors", "--simple-tui"] }] }] });
  const { j } = await watchJob(page, seen);
  check(j.state === "failed" && j.error.startsWith("1 of 2 songs not downloaded: Jamie Paige - Gone."), `missing song reported: ${j.state} "${j.error}"`);
  check(readdirSync(L).length === 1, "the other song is saved");
  const log = await invoke(page, "queue_log", { id: j.id });
  check(log.filter((l) => l.startsWith("> Downloading")).length === 2, "tried twice on its own");
  // YouTube may refuse the good song too on the first try (that is why there is a second one)
  check(log.filter((l) => l.startsWith("Downloaded ")).length === 1, `the good song is downloaded once (${log.some((l) => l.startsWith("Skipping")) ? "second try skipped it" : "saved by the second try"})`);
  await page.screenshot({ path: join(OUT, "t15-lost.png") });
}

check(app.errors.length === 0, `no console errors ${app.errors.join(" | ")}`);
await app.close();
console.log("T15 TEST PASSED");
