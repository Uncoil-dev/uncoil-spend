import { autopsy, groupBy, sessions } from "./analyze.mjs";

export const usd = (n) => (n >= 100 ? `$${n.toFixed(0)}` : n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(3)}`);
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** A sum in which no call has a known price is unknown, not zero. */
const money = (cost, calls, unpriced) => (calls && unpriced === calls ? "unknown" : usd(cost));
const tok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const pad = (s, n, right) => (right ? String(s).padStart(n) : String(s).padEnd(n));

export function table(rows, head) {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (r) => r.map((cell, i) => pad(cell, widths[i], i > 0)).join("  ");
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

export function render(calls, { by = "day", top = 15, waste = true, color = false } = {}) {
  if (!calls.length) return "No Claude Code or Codex sessions found for that period.";
  const total = calls.reduce((n, c) => n + (c.cost ?? 0), 0);
  const unpriced = calls.filter((c) => c.cost === undefined);
  const out = [`Spend (list price): ${money(total, calls.length, unpriced.length)} across ${count(new Set(calls.map((c) => c.sessionId)).size, "session")}, ${count(calls.length, "model call")}`];
  if (unpriced.length) out.push(`Not in the total, no known price: ${[...new Set(unpriced.map((c) => c.model))].join(", ")} (${count(unpriced.length, "call")}).`);
  const rows = groupBy(calls, by);
  const shown = by === "day" ? rows.slice(-top) : rows.slice(0, top);
  const name = (r) => (by === "session" ? `${r.tool}  ${r.key.split(":")[1].slice(0, 8)}  ${r.repo}` : r.key);
  out.push("", table(shown.map((r) => [name(r), r.calls, tok(r.input + r.cacheRead + r.cacheWrite), tok(r.output), money(r.cost, r.calls, r.unpriced)]), [by, "calls", "tokens in", "out", "cost"]));
  if (rows.length > shown.length) out.push(`(${rows.length - shown.length} more, use --top)`);

  if (waste) {
    const leaks = sessions(calls).slice(0, 3);
    out.push("", "Why the top sessions cost what they did");
    for (const s of leaks) {
      out.push("", `${s.tool} ${s.key.split(":")[1].slice(0, 8)}  ${s.repo}  ${money(s.total, s.calls.length, s.calls.filter((c) => c.cost === undefined).length)}`);
      for (const t of s.topTurns) out.push(`  ${pad(money(t.cost, t.calls, t.unpriced), 8, true)}  ${t.prompt}`);
      if (!s.findings.length) out.push("  nothing stands out");
      for (const f of s.findings) out.push(`  ! ${f.kind}: ${usd(f.cost)} (${f.count}x). ${f.advice}`);
    }
  }
  return out.join("\n");
}

export const json = (calls) => JSON.stringify({ total: calls.reduce((n, c) => n + (c.cost ?? 0), 0), days: groupBy(calls, "day"), repos: groupBy(calls, "repo"), sessions: sessions(calls).map(({ calls: _c, ...s }) => s) }, null, 2);
export { autopsy };
