// Best moments of a VOD from its chat (pure, checked by scripts/t38-test.mjs under node). Chat explodes when something
// happens: a moment is a burst far above what chat was doing in the minutes around it, so it works on huge and small channels.
export type Message = { t: number; text: string };
/** `from`/`to` = the clip to download, `n` = messages in the burst, `times` = how many times the usual chat, `word` = what they wrote. */
export type Moment = { t: number; from: number; to: number; n: number; times: number; word: string; words: number };

const STEP = 5, WINDOW = 3, AROUND = 60; // 5 s slots, 15 s bursts, compared with 5 minutes on each side

/** "[1:02:03] user: text" lines, as TwitchDownloader writes them. */
export function parseChat(text: string): Message[] {
  return text.split(/\r?\n/).flatMap((l) => {
    const m = l.match(/^\[(?:(\d+):)?(\d+):(\d+)\] [^:]+: (.*)$/);
    return m ? [{ t: Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]), text: m[4] }] : [];
  });
}

const median = (l: number[]) => [...l].sort((a, b) => a - b)[l.length >> 1] ?? 0;
const wordsOf = (m: Message) => new Set(m.text.split(/\s+/).filter((w) => w && !w.startsWith("@")).map((w) => w.toLowerCase()));

export function bestMoments(chat: Message[], max = 12): Moment[] {
  if (!chat.length) return [];
  const slots = new Array<number>(Math.floor(chat[chat.length - 1].t / STEP) + 1).fill(0);
  for (const m of chat) slots[Math.floor(m.t / STEP)]++;
  const burst = slots.map((_, i) => slots.slice(i, i + WINDOW).reduce((a, b) => a + b, 0));
  const usual = burst.map((_, i) => median(burst.slice(Math.max(0, i - AROUND), i + AROUND + 1)));
  // standard deviations above the usual (messages arrive like a Poisson process)
  const score = burst.map((n, i) => (n >= 5 ? (n - usual[i]) / Math.sqrt(usual[i] + 1) : 0));
  const picked: number[] = [];
  for (const i of score.map((_, i) => i).filter((i) => score[i] >= 4).sort((a, b) => score[b] - score[a])) {
    if (picked.length === max) break;
    if (picked.every((p) => Math.abs(p - i) * STEP >= 60)) picked.push(i);
  }
  const all = new Map<string, number>();
  for (const m of chat) for (const w of wordsOf(m)) all.set(w, (all.get(w) ?? 0) + 1);
  return picked.sort((a, b) => a - b).map((i) => {
    const t = i * STEP;
    const here = chat.filter((m) => m.t >= t && m.t < t + WINDOW * STEP);
    const seen = new Map<string, number>();
    for (const m of here) for (const w of wordsOf(m)) seen.set(w, (seen.get(w) ?? 0) + 1);
    // the word typical of this burst: frequent here, rare in the rest of the chat
    const [word, words] = [...seen].filter(([, n]) => n > 1)
      .sort((a, b) => b[1] * Math.log((b[1] / all.get(b[0])!) * chat.length) - a[1] * Math.log((a[1] / all.get(a[0])!) * chat.length))[0] ?? ["", 0];
    // as written in chat (emotes are case-sensitive); chat reacts a few seconds late, and Twitch cuts every 10 s
    const shown = word && here.flatMap((m) => m.text.split(/\s+/)).find((w) => w.toLowerCase() === word)!;
    return { t, from: Math.max(0, Math.floor((t - 25) / 10) * 10), to: Math.ceil((t + 20) / 10) * 10, n: burst[i], times: burst[i] / Math.max(usual[i], 1), word: shown, words };
  });
}
