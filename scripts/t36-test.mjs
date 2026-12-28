// T36 test: the Hermes folder is the whole app. A fresh copy runs with a PATH without Deno, reads YouTube with its own,
// writes nothing in AppData; then the folder is moved: settings, files and queue follow, nothing is extracted again.
// Needs network and ~2 GB in test-output/t36 (removed at the end). Usage: node scripts/t36-test.mjs
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { check, launch, OUT } from "./smoke.mjs";

const W = join(OUT, "t36");
const A = join(W, "Hermes"), B = join(W, "Moved here è", "Hermes");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 60000) {
  for (const end = Date.now() + ms; ; await sleep(300)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`FAIL: timed out waiting for ${what}`);
  }
}
/** Newest change in the places Hermes and its tools used before v0.20. */
const { LOCALAPPDATA: L, APPDATA: R, USERPROFILE: U } = process.env;
const OUTSIDE = [join(L, "com.megumisharp.hermes"), join(L, "deno"), join(R, "gallery-dl"), join(U, ".spotdl"), join(U, ".cache", "yt-dlp")];
function newest(p) {
  if (!existsSync(p)) return 0;
  const s = statSync(p);
  return s.isDirectory() ? Math.max(s.mtimeMs, ...readdirSync(p).map((f) => { try { return newest(join(p, f)); } catch { return 0; } })) : s.mtimeMs;
}
const before = OUTSIDE.map(newest);

process.env.PATH = process.env.PATH.split(";").filter((d) => !existsSync(join(d, "deno.exe")) && !existsSync(join(d, "node.exe"))).join(";"); // like a PC without them
rmSync(W, { recursive: true, force: true });
mkdirSync(join(A, "hermes-data", "backdrops"), { recursive: true });
copyFileSync(resolve("release/Hermes.exe"), join(A, "Hermes.exe"));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
writeFileSync(join(A, "hermes-data", "backdrops", "video.png"), png);
const look = { file: join(A, "hermes-data", "backdrops", "video.png"), style: "color", opacity: 50, size: 80, detail: 50, blur: 0, pos: "right", tint: "accent", fade: true, flip: false };
writeFileSync(join(A, "hermes-data", "settings.json"), JSON.stringify({ lastModule: "video", anya: { on: false }, cookies: { youtube: "none" }, backdrops: { video: look },
  video: { format: "mp3", folder: join(A, "Downloads"), eagle: false, url: "", wav: true, from: "", to: "" }, upscale: { folder: "C:\\Users\\nobody-here-xyz\\Downloads" } }));

let app = await launch(join(A, "Hermes.exe"));
let { page } = app;
const invoke = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
const settings = (d) => JSON.parse(readFileSync(join(d, "hermes-data", "settings.json"), "utf8"));
await page.waitForSelector("#v-url");
check(existsSync(join(A, "hermes-data", "webview")), "browser profile inside hermes-data");
check(settings(A).upscale.folder === join(A, "Downloads"), "a Save to folder of another PC becomes Downloads in the Hermes folder");
await until(async () => /yt-dlp \d/.test((await page.textContent("#v-ytdlp", { timeout: 2000 }).catch(() => "")) ?? ""), "tools extracted", 120000).catch(async (e) => {
  await page.screenshot({ path: join(OUT, "t36-fail.png") }).catch((x) => console.log("no screenshot:", x.message));
  console.log("page:", page.url(), (await page.textContent("body").catch((x) => x.message)).slice(0, 300), app.errors.join(" | "));
  throw e;
});
check(existsSync(join(A, "hermes-data", "bin", "deno.exe")), "Deno comes with Hermes");
const verbose = await invoke("tool_text", { bin: "yt-dlp.exe", args: ["-v", "--simulate", "--print", "title", "https://www.youtube.com/watch?v=jNQXAC9IVRw"] });
check(/Me at the zoo/.test(verbose) && /deno[^\n]*hermes-data/i.test(verbose), "yt-dlp reads YouTube with the bundled Deno, nothing installed on the PC");
await page.fill("#v-url", "https://www.youtube.com/watch?v=jNQXAC9IVRw");
await page.click("#v-fetch");
await until(async () => (await page.textContent("#v-preview .t").catch(() => "")) === "Me at the zoo", "preview", 90000);
await page.click("#v-add");
const job = await until(async () => (await invoke("queue_get")).jobs.find((j) => ["done", "failed"].includes(j.state)), "download", 120000);
check(job.state === "done" && existsSync(job.outputs[0]), `downloaded in the Hermes folder: ${job.outputs[0]} ${job.error}`);
await invoke("tool_text", { bin: "gallery-dl.exe", args: ["--clear-cache", "nosuch"] }).catch(() => {});
await invoke("tool_text", { bin: "spotdl.exe", args: ["--version"] });
check(existsSync(join(A, "hermes-data", "cache", "spotdl", ".spotdl")), "spotDL's files inside hermes-data");
check(app.errors.length === 0, `no console errors ${app.errors.join(" | ")}`);
await page.click("#wc-close").catch(() => {});
await sleep(2500);
await app.close();

// ---- move it ----
const deno = statSync(join(A, "hermes-data", "bin", "deno.exe")).mtimeMs;
mkdirSync(join(W, "Moved here è"));
for (let i = 0; ; i++) try { renameSync(A, B); break; } catch (e) { if (i > 20) throw e; await sleep(500); } // WebView2 is still closing
app = await launch(join(B, "Hermes.exe"));
page = app.page;
await page.waitForSelector("#v-url");
await until(async () => /yt-dlp \d/.test(await page.textContent("#v-ytdlp")), "tools ready after the move", 60000);
const s = settings(B);
check(s.backdrops.video.file === join(B, "hermes-data", "backdrops", "video.png") && s.video.folder === join(B, "Downloads") && s.video.wav === true, "settings kept, their paths follow the folder");
check(await page.isVisible(".backdrop"), "backdrop still drawn");
const q = (await invoke("queue_get")).jobs[0];
check(q.outputs[0].startsWith(B) && existsSync(q.outputs[0]), `queue follows: ${q.outputs[0]}`);
check(statSync(join(B, "hermes-data", "bin", "deno.exe")).mtimeMs === deno, "tools not extracted again");
check(!existsSync(A), "nothing recreated in the old place");
check(app.errors.length === 0, `no console errors after the move ${app.errors.join(" | ")}`);
await page.click("#wc-close").catch(() => {});
await sleep(2000);
await app.close();
OUTSIDE.forEach((p, i) => check(newest(p) === before[i], `untouched: ${p}`));
for (let i = 0; i < 20; i++) try { rmSync(W, { recursive: true, force: true }); break; } catch { await sleep(500); }
console.log("T36 TEST PASSED");
