// Real patients say numbers in words ("one hundred and eighty three pounds", "a fever of one hundred
// three", "June first two thousand and four" — MTS-Dialog, CC BY 4.0). The chart writes digits, so
// the number filter must see both: this appends the digit form after each run of number words.
const UNITS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const ORD: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, twelfth: 12, twentieth: 20, thirtieth: 30 };
const WORD = /^(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|and|point|half)$/i;

/** Parse one run of number words; returns the value(s) it can stand for. */
export function wordsToNumbers(words: string[]): number[] {
  const w = words.map((x) => x.toLowerCase()).filter((x) => x !== "and");
  const out = new Set<number>();
  let total = 0, cur = 0, seen = false, dec = "";
  let i = 0;
  for (; i < w.length; i++) {
    const t = w[i]!;
    if (t === "point") { dec = w.slice(i + 1).map((x) => UNITS[x] ?? "").join(""); break; }
    if (t in UNITS) { cur += UNITS[t]!; seen = true; }
    else if (t === "hundred") { cur = (cur || 1) * 100; seen = true; }
    else if (t === "thousand") { total += (cur || 1) * 1000; cur = 0; seen = true; }
  }
  if (!seen) return [];
  const n = total + cur;
  out.add(n);
  if (dec) out.add(Number(`${n}.${dec}`));
  // "one hundred three" said for 103, "nineteen ninety eight" said for 1998
  const pairs = w.slice(0, i).filter((x) => x in UNITS);
  if (pairs.length >= 2 && !w.includes("hundred") && !w.includes("thousand")) {
    const first = UNITS[pairs[0]!]!;
    const rest = pairs.slice(1).reduce((a, x) => a + UNITS[x]!, 0);
    if (first >= 11 && first <= 20 && rest < 100) out.add(first * 100 + rest); // years only
  }
  return [...out];
}

/** The text plus, after each run of number words (or an ordinal day), its digit forms in brackets. */
export function withDigits(text: string): string {
  const tokens = text.split(/(\s+|[-,.;:!?()"])/);
  const out: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length) { const nums = wordsToNumbers(run); out.push(...(nums.length ? [` [${nums.join(" ")}]`] : [])); run = []; }
  };
  for (const tok of tokens) {
    if (WORD.test(tok) && !(tok.toLowerCase() === "and" && run.length === 0)) { run.push(tok); out.push(tok); continue; }
    if (/^\s+$/.test(tok) || tok === "-") { out.push(tok); continue; }
    flush();
    const o = ORD[tok.toLowerCase()];
    out.push(tok);
    if (o) out.push(` [${o}]`);
  }
  flush();
  return out.join("");
}
