// Windows notification when the queue finishes while you are in another app (Settings > Notify). Once at the end, not
// per file: a playlist would ring a hundred times.
import { invoke } from "@tauri-apps/api/core";
import { settings } from "./core";
import { Job, watchJobs } from "./queue";

export function startNotifications() {
  const ran = new Set<string>(); // jobs that ran since the last notification
  watchJobs((jobs: Job[]) => {
    const units = jobs.filter((j) => !j.group);
    units.filter((j) => j.state === "running").forEach((j) => ran.add(j.id));
    if (!ran.size || units.some((j) => j.state === "running" || j.state === "queued")) return;
    const mine = units.filter((j) => ran.has(j.id));
    ran.clear();
    const done = mine.filter((j) => j.state === "done"), failed = mine.filter((j) => j.state === "failed");
    if (document.hasFocus() || settings.notifyDone === false || !(done.length + failed.length)) return;
    const one = (l: Job[], what: string) => (l.length === 1 ? `${what}: ${l[0].title}` : l.length ? `${l.length} ${what.toLowerCase()}` : "");
    invoke("notify", { title: failed.length ? "Hermes: something failed" : "Hermes: all done", body: [one(done, "Finished"), one(failed, "Failed")].filter(Boolean).join("\n") }).catch(() => {});
  }, () => true);
}
