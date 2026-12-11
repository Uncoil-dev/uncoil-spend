import { readAll } from "./read.mjs";
import { json, render } from "./report.mjs";
import { hostFor, send, spansFor } from "./send.mjs";

const HELP = `uncoil-spend: where your Claude Code and Codex money went

Usage: npx uncoil-spend [options]

  --by day|repo|session|model|tool   how to group (default day)
  --days N                           look back N days (default 30)
  --since YYYY-MM-DD                 start date, instead of --days
  --tool claude|codex|all            which agent (default all)
  --top N                            rows to show (default 15)
  --no-waste                         skip the "why it cost that" section
  --json                             machine-readable output
  --send                             also send the spend to your Uncoil project (needs UNCOIL_API_KEY)

Reads ~/.claude/projects and ~/.codex/sessions. Prices are list prices. Nothing is sent unless you pass --send,
and then only models, token counts, timing, session id and repo folder name, never prompts or code.`;

export function parseArgs(argv) {
  const o = { by: "day", days: 30, tool: "all", top: 15, waste: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => {
      if (argv[i + 1] === undefined) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--by") o.by = v();
    else if (a === "--days") o.days = Number(v());
    else if (a === "--since") o.since = v();
    else if (a === "--tool") o.tool = v();
    else if (a === "--top") o.top = Number(v());
    else if (a === "--no-waste") o.waste = false;
    else if (a === "--json") o.json = true;
    else if (a === "--send") o.send = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error(`Unknown option ${a}. Try --help.`);
  }
  if (!["claude", "codex", "all"].includes(o.tool)) throw new Error("--tool must be claude, codex or all");
  if (!(o.days > 0) || !(o.top > 0)) throw new Error("--days and --top must be positive numbers");
  return o;
}

export async function main(argv, { out = (s) => console.log(s), env = process.env, home } = {}) {
  const o = parseArgs(argv);
  if (o.help) return out(HELP);
  const since = o.since ? Date.parse(o.since) : Date.now() - o.days * 864e5;
  if (Number.isNaN(since)) throw new Error("--since must look like 2026-12-01");
  const calls = readAll({ home, tool: o.tool, since });
  out(o.json ? json(calls) : render(calls, o));
  if (o.send) {
    if (!env.UNCOIL_API_KEY) throw new Error("--send needs UNCOIL_API_KEY (a project key from your Uncoil project).");
    const host = hostFor(env);
    out(`\nSending ${spansFor(calls).length} records to ${host} ...`);
    const r = await send(calls, { apiKey: env.UNCOIL_API_KEY, host });
    out(`Sent ${r.sent}${r.failed ? `, ${r.failed} failed` : ""}. See them on your Costs page.`);
    if (r.failed) process.exitCode = 1;
  }
}
