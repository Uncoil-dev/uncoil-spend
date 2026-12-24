# uncoil-spend

See where your Claude Code and Codex money went, and why one session cost so much.

```bash
npx uncoil-spend
```

It reads the session logs already on your machine (`~/.claude/projects`, `~/.codex/sessions`). Nothing is uploaded, there is no account, and it has no dependencies.

```
Spend (list price): $1.84 across 1 session, 2 model calls

day         calls  tokens in  out   cost
2026-12-10      2       361k   2k  $1.84

claude s1  shop  $1.84
     $1.84  refactor the whole billing module
  ! big-context: $1.84 (2x). 2 model calls ran with over 150k tokens of context. ...
  ! cold-cache: $0.869 (1x). The prompt cache lapsed after idle time and the whole context was written again. ...
```

## What it adds to a usage table

Most tools stop at "you spent $X on Tuesday". This one also says what in a session was avoidable:

| Finding | What it means |
| --- | --- |
| `cold-cache` | Claude Code only. You came back after more than 5 idle minutes, the prompt cache had expired, and the whole context was written again. The cost shown is the extra over a cache read. |
| `big-context` | Calls that ran with over 150k tokens of context. Each one re-reads all of it. |
| `subagents` | Subagents made up a quarter or more of the session. |

It also lists the three prompts that cost the most in each of the top sessions, so you can see which ask was expensive. Prompt text is shown on your screen only.

## Options

```
--by day|repo|session|model|tool   how to group (default day)
--days N | --since YYYY-MM-DD      period (default 30 days)
--tool claude|codex|all
--top N                            rows to show
--no-waste                         skip the "why it cost that" part
--json                             machine-readable output
--send                             also send the spend to your Uncoil project
```

The repo is the folder that holds `.git` above the session's working folder.

## Prices

Costs use list prices per model, with cache reads at the cached price and cache writes at 1.25x the input price, or 2x when Claude keeps them for an hour. OpenAI models before GPT-5.6 have no extra charge for cache writes. Models that charge more for long prompts are priced that way. Claude calls in fast mode cost twice the normal rate, cached tokens included. On a subscription plan you pay less than shown. A model without a confirmed price shows as unknown, is named, and is left out of the total. Subagent calls are included, and so are the calls that summarize a conversation (`/compact`) when Claude Code recorded them. Some calls are not in the session logs, so they are missing: the one behind each Claude Code web search, with its search fee, and small ones it makes on its own, such as naming the session.

## Send to Uncoil (optional)

```bash
UNCOIL_API_KEY=uncoil_sk_live_... npx uncoil-spend --send --days 30
```

This sends model, token counts, timing, session id and the repo folder name, so your history shows on the [Costs page](https://www.uncoil.dev/docs/costs) split by repo and session. Prompts, answers and code are never sent. It uses the same ids and start times as the [Claude Code](https://github.com/Uncoil-dev/skill/tree/main/claude-code/uncoil-tracing) and [Codex](https://github.com/Uncoil-dev/skill/tree/main/codex/uncoil) tracing plugins, so a turn a plugin already sent shows once on the Costs page. A reply or Codex turn that is still being written is left out until it is finished.

Claude Code plugin 0.3.1 and older stored replies to background subagents, and history copied into a forked session, under other ids. The tool finds those in the plugin's own list of sent turns (`~/.claude/uncoil-state`) and leaves them out, also when you send to a different Uncoil project than the plugin used. Without that list, for example on another computer, they can be stored twice.

## Test

```bash
npm test
```
