// Pure: links out of pasted text (checked under node by scripts/t35-test.mjs).

/** Every link in the text once, in order; "youtu.be/x" gets https://. Other words are ignored. */
export function parseLinks(text: string): string[] {
  const out = text.split(/[\s<>"]+/).map((w) => w.replace(/[,;]+$/, "")).flatMap((w) =>
    /^https?:\/\/\S+/i.test(w) ? [w] : /^([\w-]+\.)+[a-z]{2,}\/\S+$/i.test(w) ? [`https://${w}`] : []);
  return [...new Set(out)];
}
