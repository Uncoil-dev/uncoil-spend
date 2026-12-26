import { cacheWriteCost, priceOf } from "./prices.mjs";

const CACHE_TTL_MS = 5 * 60 * 1000;
export const BIG_CONTEXT = 150_000;
const COLD_MIN_WRITE = 10_000;

const sum = (list, f) => list.reduce((n, c) => n + f(c), 0);
export const contextOf = (c) => c.input + c.cacheRead + c.cacheWrite;
const dayOf = (at) => new Date(at).toISOString().slice(0, 10);

export function groupBy(calls, by) {
  const key = { day: (c) => dayOf(c.at), repo: (c) => c.repo, model: (c) => c.model, session: (c) => `${c.tool}:${c.sessionId}`, tool: (c) => c.tool }[by];
  if (!key) throw new Error(`Cannot group by "${by}". Use day, repo, session, model or tool.`);
  const rows = new Map();
  for (const c of calls) {
    const k = key(c);
    const r = rows.get(k) ?? { key: k, cost: 0, calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, unpriced: 0, first: c.at, last: c.at, repo: c.repo, tool: c.tool };
    r.cost += c.cost ?? 0;
    r.unpriced += c.cost === undefined ? 1 : 0;
    r.calls += 1;
    for (const f of ["input", "cacheRead", "cacheWrite", "output"]) r[f] += c[f];
    r.first = Math.min(r.first, c.at);
    r.last = Math.max(r.last, c.at);
    rows.set(k, r);
  }
  const list = [...rows.values()];
  return by === "day" ? list.sort((a, b) => (a.key < b.key ? -1 : 1)) : list.sort((a, b) => b.cost - a.cost);
}

/** Why one session cost what it did: the parts of its bill that a different habit would have saved or avoided. */
export function autopsy(calls) {
  const mine = calls.filter((c) => !c.agent).sort((a, b) => a.at - b.at);
  const total = sum(calls, (c) => c.cost ?? 0);
  const findings = [];

  // Cache rebuilds: Claude's prompt cache expires after about five idle minutes, then the whole context is written again. OpenAI keeps its cache longer.
  const cold = [];
  mine.forEach((c, i) => {
    const gap = i ? c.at - mine[i - 1].at : 0;
    const price = priceOf(c.model, contextOf(c), c.fast);
    if (c.tool === "codex" || !price || gap <= CACHE_TTL_MS || c.cacheWrite < COLD_MIN_WRITE) return;
    const wasted = cacheWriteCost(c.model, price[0], c) - (c.cacheWrite * price[2]) / 1e6;
    cold.push({ at: c.at, gapMin: Math.round(gap / 60000), tokens: c.cacheWrite, wasted });
  });
  if (cold.length) findings.push({ kind: "cold-cache", cost: sum(cold, (c) => c.wasted), count: cold.length, detail: cold, advice: "The prompt cache lapsed after idle time and the whole context was written again. Come back within 5 minutes, or start a fresh session instead of resuming a big one." });

  const big = calls.filter((c) => contextOf(c) > BIG_CONTEXT);
  if (big.length) findings.push({ kind: "big-context", cost: sum(big, (c) => c.cost ?? 0), count: big.length, advice: `${big.length} model calls ran with over ${BIG_CONTEXT / 1000}k tokens of context. Every call re-reads all of it. Compact or start a new session when a task is done.` });

  const agents = calls.filter((c) => c.agent);
  if (agents.length && total > 0) {
    const cost = sum(agents, (c) => c.cost ?? 0);
    if (cost / total >= 0.25) findings.push({ kind: "subagents", cost, count: agents.length, advice: `Subagents made up ${Math.round((cost / total) * 100)}% of this session. Check that the work they do needs the model they run on.` });
  }

  // Turns: what the person asked, and what that ask cost.
  const turns = new Map();
  for (const c of calls) {
    const k = c.turnId ?? "(before first prompt)";
    const t = turns.get(k) ?? { prompt: c.turn || "(no prompt)", cost: 0, calls: 0, unpriced: 0 };
    t.unpriced += c.cost === undefined ? 1 : 0;
    t.cost += c.cost ?? 0;
    t.calls += 1;
    turns.set(k, t);
  }
  const topTurns = [...turns.values()].sort((a, b) => b.cost - a.cost).slice(0, 3);
  return { total, findings: findings.sort((a, b) => b.cost - a.cost), topTurns };
}

export function sessions(calls) {
  const by = new Map();
  for (const c of calls) {
    const k = `${c.tool}:${c.sessionId}`;
    by.set(k, [...(by.get(k) ?? []), c]);
  }
  return [...by.entries()].map(([key, list]) => ({ key, calls: list, ...autopsy(list), repo: list[0].repo, tool: list[0].tool, first: list[0].at })).sort((a, b) => b.total - a.total);
}
