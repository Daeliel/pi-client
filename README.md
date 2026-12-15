# pi-client — guardrails that make small local models actually finish coding tasks

> ⚠️ **Heavily work-in-progress.** This is an evolving personal toolkit that I'm opening up because it already makes a real difference for local-model coding agents. Expect rough edges, breaking changes, and opinionated defaults. Ideas, issue reports, and PRs are very welcome.

**pi-client** is a foundation package for the [Pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) (`@earendil-works/pi-coding-agent`). It targets a specific, underserved setup: **Pi running against a small local model** (LAN GPU box or your own machine, any OpenAI-compatible server — llama.cpp / llama-server, LM Studio, Ollama, vLLM…).

Small models are cheap and private, but they thrash: they repeat the same tool call ten times, "think" in circles, hallucinate `<tool_call>` XML that never executes, claim work is done while tests fail, and declare a UI fixed without ever looking at it. pi-client wraps Pi in a set of **hard gates and recovery steers** that push a small model through the loop: *change code → verify → prove the behaviour → only then finish*.

## Model support status

Tested day-to-day against these models on a LAN GPU box:

- **`qwen3.8-flash-next-iq3_s` (Qwen 3.8 Flash, 3-bit IQ3_S): works well today.** What I run day to day now; every recent feature was tried on it in real sessions.
- **`qwen3.6-27b-q6-dflash` (Qwen 3.6 27B, Q6 + DFlash, served by Beellama): works well today.** The setup the toolkit was first developed against, and the current gates + anti-loop steering measurably improve task completion — the model gets caught when it loops, gets a failing test report instead of silently stopping, and gets screenshots pushed into context for visual claims.
- **`ternary-bonsai-27b` (Ternary Bonsai 27B, served by Prism): not where it needs to be yet.** Support is in active development — ternary models thrash differently and need tighter steering than the current heuristics provide. I'm working hard on extending this, and I'll gladly take ideas and PRs from anyone experimenting with ternary inference.

Any OpenAI-compatible server works; these are simply what the guardrails are tuned against right now.

**Small windows and text-only models** are supported on purpose, not just tolerated: a model with a 32K KV cache works through long, tool-heavy runs (context-budget, compaction), and a model that cannot see images is never asked for screenshots as proof (see vision-relay). This part is developed against a 1-bit DeepSeek V4.1 Flash on llama.cpp and is newer than the rest — reports welcome.

## What's in the box

Nineteen Pi extensions, three skills, four prompt templates, and a config layering system.

### Extensions

| Extension | What it does |
|---|---|
| **guard** | Asks you before the few things a model must not do on its own: delete outside the project (or the whole project), use admin rights (`sudo`, RunAs), run a script straight from the internet (`curl … | sh`, `iwr … | iex`), wipe or format a disk, shut the computer down, install or remove packages for the whole computer (`npm i -g`), stop programs by name (`taskkill /IM node.exe`, `Stop-Process -Name node`, `pkill node` — that stops Pi itself, every other Pi window and every dev server; the model is told to stop just its own process by PID instead; searching a whole drive — `find /`, `dir /s C:\`, `Get-ChildItem C:\ -Recurse` — is blocked the same way, with the model sent to search inside the project), read or print keys (`.env`, `~/.ssh`, cloud credentials, `$…_TOKEN`), or change files outside the project. Answer *Allow once*, *Allow for this session* or *Block*; with nobody there to ask (autopilot, no UI) it blocks and tells the model not to look for another way. Web text from the research tools is labelled untrusted, and after the model has read a page, commands that reach the network ask too. Ordinary work (`rm -rf node_modules`, installs into the project, builds, temp files) never asks. **Strict mode** (`/guard strict`, or `"strict": true` for every session) asks before every shell command that can change something: read-only ones (`ls`, `cat`, `git status`, `--version`) and edits inside the project don't ask, and *Allow for this session* covers that kind of command (`npm test`, `git commit` — not `git push`). Autopilot can't answer questions, so before a run you confirm that strict mode pauses for it; the usual rules still apply and every command is logged. Everything the guard does goes to `.pi/guard-log.jsonl` (keys and tokens masked) for a post-mortem: `/guard log`. Settings only from `~/.pi/guard.config.json` — a project cannot switch its own guard off. `/guard`, `/guard off|on`, `/guard strict on|off` (this session), `/guard log [n]` |
| **anti-loop** | Breaks weak-model thrash. Blocks a tool call repeated 3 times with the same result and no edit in between — a regenerated screenshot or a flaky test run brings back something new, so it is not a loop (also when calls alternate, A,B,A,B,A), aborts mid-stream when the thinking channel cycles the same plan lines, stops a **runaway reply** — the same symbol, phrase or passage over and over — and cuts the repeated part from what the model sees next (judged by the output's shape, so it works for any model, any thinking-tag style, any language), auto-continues on max-output-token truncation (but never tells a runaway to "continue", and a reply cut off because the context is full gets room made by compaction instead), recovers "ghost" tool calls written as text (Hermes `<tool_call>`, `<function_call>`, `[TOOL_CALLS]`, bare JSON), and hard-stops the agent after 2 recoveries without progress so a stuck model can't pin your GPU. A successful edit counts as progress and resets the budget. `/anti-loop on\|off\|status\|reset` · **User-help** mode: when the model is going in circles — or you type while it is visibly thrashing — it stops investigating and asks you for what it cannot observe (where it broke, console output, the exact click). Ordinary steering while it works is delivered as-is. Also entered after a hard stop. `/stuck`, `/stuck off` Shell commands get a time limit when the model gives none (`shellTimeoutSec`, 10 min by default) — Pi has no default, so one stuck command could hold a session for half an hour; the model is told how to pass a longer one for a real long job. |
| **verify** | Blocking lint/build/test gate. Lints changed files inline after every edit; at the end of each turn runs the full check suite and, if it fails, re-triggers a fix turn with a classified failure report (max 5 attempts, then it gives up cleanly). Python (ruff/pytest), Node (eslint/tsc/npm test), C# (dotnet) out of the box; any language via config. When Playwright tests in the test command fail, just those are rerun alone: ones that pass alone are reported as load-dependent, so a timing flake is not mistaken for a broken feature. Checks run in the project the change belongs to: the nearest project folder or repository, but not a parent whose git ignores the folder (a ComfyUI custom node is checked on its own, not with ComfyUI's suite). Python runs with the project's own interpreter when it has one (`.venv`, `venv`, a portable build's `python_embeded`), else PATH Python. **Only the model's failures block:** a failing check is run again with the change taken out; failures that are there either way were already in the project, so they do not block, the model is told to leave them alone, and you get one line naming them (`/verify project` shows everything). `/verify`, `/doctor` |
| **scenarios** | Acceptance-test gate. The model must *define* user-visible flows (`define_scenarios`), write runnable specs (Playwright for web, pytest for API, scripts otherwise), and *pass* them (`run_scenarios`) before finishing. Includes spec-quality auditing (catches "weak proof" specs that pass without actually testing the flow), failure screenshots fed back as vision input, an optional visual-QA screenshot gate (model- or human-approved), and spec housekeeping. When no model can see images, none of that is put to the model: specs prove layout by measuring it (`boundingBox()`, computed styles, state read from the page), the screenshot tools and `play` are not offered, and the visual-QA shot goes to you. Two levels: **thorough** (default — every spec on every change, edge cases asked for) and **standard** (this task's, smoke and affected specs, full run before a milestone); at both, rules go in unit tests and specs are grouped one file per area. A per-project **result bar** says what done means — `product` (a person can use everything; gaps filled; main flows proven by real-input `@journey` specs) or `spec` (only what is written) — and specs that do the user's actions through the app's own functions instead of its UI are blocked (setup hooks a journey uses are declared with a reason — `// @hooks: setShield — start at 3 shield` — and listed in the report). **Play mode** lets the model use the app like a user first — `play` clicks, presses keys and types one step at a time with a screenshot after each, in the same browser as the specs — and `play_save_spec` turns a path that worked into a spec (offered only when a model can see the screenshots). **Motion**, which a screenshot cannot show, is measured: every `play` step warns when the screen shook or flashed with nothing pressed, and `play` with `watch: {}` reports in words what moves — shaking (how far, how often), panning, flashes, and areas that change once, blink (with the rate) or travel (direction, speed) — plus a map of what changed. Specs get `helpers/motion.ts` (`expectNoShake`, `expectStill`, `watchMotion`) with the same analysis. Runs report live progress (`Scenario 3/10: login (2 passed, 0 failed)`); a failed web spec keeps its evidence (screenshot, Playwright's error context) in `.pi/scenarios/failures/<id>/` — Playwright empties its results folder on every run, so the next spec used to delete it — and the report points there and includes the error context; a spec that was renamed or deleted drops out of the registry instead of failing as "missing" forever. Housekeeping deletes throwaway `__*.spec.ts` probes once the gate passes, flags real duplicates (rewritten copies like `login-v2`, identical test titles), and only nags above a per-project spec cap (`/scenarios cap <n>`). Optional **model review** (`housekeeping.modelReview`, or `/scenarios review` on demand): the model proposes specs to scrap — or a higher cap for a broad project — with a reason for each; you confirm in a dialog, and only the extension deletes. **Light changes:** a small, low-risk edit the model calls light (`light_change`) skips the specs — lint, typecheck and unit tests still run — and the reply ends with "Not verified by specs — how to check" steps; the extension measures the change and runs the specs anyway if it is bigger than the setting allows (`/scenarios light strict|standard|loose|off`: 10 lines in 1 file · 30 lines in 3 files (default) · 100 lines in 6 files with 1 new file · never). **Ask the user:** after the same failure 2 times in a row (`/scenarios ask-after <n>`, 0 = never), for things a person judges at a glance (colour, look, feel), the model may ask you to look — yes passes the check as "verified by user", no sends your note back. `/scenarios …` |
| **browser-console** | In a project with a web UI, attaches to a live Chrome/Edge via CDP (auto-launches a debug profile if needed, opened at the app's dev-server address). Console errors after web edits come back inline in the edit result; remaining errors block the finish. Only the app's own tab is reloaded and judged — one whose address matches `urlMatch` (local addresses by default); any other tab is left alone. Also: network failure reports, live-tab screenshots with Playwright fallback, navigate/reload tools. `/browser …` |
| **project-context** | Auto-scaffolds an `AGENTS.md` at the repo root on first session (never overwrites) and injects it into the first turn. `/agents-init` |
| **research** | `web_search` + `fetch_web_page` via the Brave Search API (free tier works) so the model can look up real docs instead of hallucinating APIs. When a page comes back empty (built by JavaScript, or refusing plain downloads), `browse_page` reads it in a headless Chrome/Edge and `browse_follow` follows its links, show-more buttons and tabs. Read-only, never your own browser, no local-network access. A CAPTCHA can be handed to you to solve in a window, or skipped (`/research checks ask|skip`); nothing solves one automatically. Optional logins (`/research logins on`, `/research login <site>`): a separate research profile you sign in to once per site. `/research deep <topic>`: a longer look (an app, Reddit threads, Hugging Face models) with site search and screenshots, ending in a brief in `.pi/research/`. `/research setup` |
| **release** | Flutter Android release lane: `release_doctor` (toolchain preflight) and `release_build` (APK/AAB with artifact verification). `/release doctor`, `/release build apk` |
| **polish** | Asks "is it good?" where the gates ask "is it broken?". A level knob (`off` / `basic` / `standard` / `showcase` / `ultimate`, or `auto`) decides how many "name the three weakest things and fix them" passes each UI surface gets. Surfaces are tracked in `.pi/polish/inventory.json`; scope follows the request, and loop guards stop a surface that keeps naming the same weakness. Optional separate vision-model critic at `showcase`+. `/polish <level>`, `/polish status`, `/polish critic <provider/model>` |
| **expand** | Polish's sibling for depth: gap analysis over what already exists (content pools, mechanics, entity types, workflows). `/expand map` records a systems map, `/expand pillars` sets design pillars, `/expand ideas` proposes ideas along four axes (`more`, `deeper`, `wider`, `tension`) that must each name the system they build on and the gap they fill. Then it stops for you to `/expand build <n>` or `/expand reject <n>`. Builds end with a fit check (reachable, explained, integrated, sane numbers). State lives in `.pi/expand/ledger.json`. |
| **plan** | Turns one line, a screenshot or a long design doc into a plan that stays faithful to it and makes sense to the person using the result. Sources are kept as given; every point they make is quoted word for word (checked against the source) and either built or listed as not covered; long sources get a second, fresh read. The plan's Reading records interpretations and additions; its Walkthrough describes each moment of the experience — what is on screen, what the person decides and needs to see, what they do, what happens next. Items are built with their moment and the source's words in view; when a moment is built it is checked — narrated from the code, then a screenshot judged by a look that sees only the screen (skipped when no model can see images): it describes the screen first and looks for each thing in plain visual words; movement and timing are asked about only when there is a recording of the moment. Summarised in every prompt; offered when work grows plan-sized. `/blueprint` |
| **autopilot** | Carries a build through to completion without you saying "continue". `/blueprint <what to build>` writes a **blueprint** — goal, tiers (`v1` smallest usable version, then `v2`, `later`), one checkable item per line naming what proves it (a spec, `verify`, or `manual`) — from your prompt, a design doc, your images, or image search. When you ask for the whole thing, the model calls `start_autopilot`; you approve once (scope, optional time budget that shapes the plan), then it builds item by item. An item is done only when its evidence passes; failing items are retried, then marked blocked so the run moves on; an item that gets nowhere (stops with nothing changed and failing evidence) is blocked after `stallStops` tries, and only three such items in a row pause the run; an item still unproven after `budgetCeiling` × the time budget is blocked and the run stops; a done item that keeps failing the final re-check is blocked after two reopens instead of being rebuilt for ever; work done through any tool, bash included, counts once the evidence passes; questions become recorded assumptions; an early "done" is checked. Status marks are set by the extension from evidence, never by hand. With git, each item is a commit on an `autopilot/<goal>` branch (`/autopilot rollback <id>`). Restarting Pi pauses a run; the model is told it is paused, and "resume autopilot" continues it after you confirm (`resume_autopilot`). A resumed or restarted run first proves items left in progress, so finished work is recorded rather than built again. `/autopilot pause\|resume\|status\|off` **Effort** (asked once at the start: Draft · Basic · Standard · Best · Ultra, or each side separately from Basic up; config `effort` when nobody is there; `/autopilot effort ultra` changes a run under way, from the next item). **Draft** builds the whole thing as fast as it can with no checks — an item is done when the model says so, no tests, moment checks or design passes — then starts the app once (fixing it until it starts) and hands it over in playtest mode, which stays on so you try it and say what to change; the report lists the parts not checked. Above Draft: *how it works* — at Best/Ultra items a person uses name the deeper cases their specs test (`cases:`), and each finished moment is tried as a real user would, fixing only gaps seen in the running app; *how it looks* — a design pass (polish) on the screens changed in that moment. Items are proven again after each round. **Nothing stops to ask during a run:** every question an extension would ask (Playwright install, visual QA, cleanup, permissions) takes its nobody-there path — Playwright is installed into the project, the rest is blocked or skipped and said so. |
| **status** | One line above the editor while the agent works: `Implementing colour change · editing (2 files) · ~50%` — the step from the model (`status` tool), the phase from what it is doing, and the percentage from the plan when a plan item is being built, otherwise the model's estimate (marked `~`). Modes come first: `playtest mode`, and `strict guard` (`strict guard paused (autopilot)` while an autopilot run has it paused). On by default; `/status off\|on` |
| **playtest** | You are the test. With `/playtest on` (or `/once playtest <prompt>`) the gates, specs and their tools step aside; the model builds, then `hand_over` tells you what it did, how to try it and what to watch. **Good** = completed (plan item ticked as tested by user); **Not right** + your note = the next task, then it hands over again. For looks and feel it asks you instead of tuning alone through rounds of screenshots. Test runs through the shell (`npm test`, `npx playwright`…) are blocked too, unless you ask for tests. Helpers (anti-loop, vision relay, research, status line) stay on. Starting autopilot turns it off. After you've turned it on in three sessions, Pi offers once to make it the default — in this project or all of them. `/playtest on\|off`, `/playtest default on\|off` |
| **notify** | A desktop notification when Pi needs you: a run of 30 s or more has ended ("Done: …", "Has a question: …", "Stopped with an error: …"), or a dialog has waited 15 s ("Waiting for you: Ready to test"). A run that ends in a dialog sends one notification naming it; Esc-aborted runs stay quiet. Windows: a toast in any terminal (allow Windows PowerShell under Settings → System → Notifications); clicking it brings Pi's window to the front, also later from the notification centre (a per-user link handler, `HKCU\Software\Classes\pi-focus`, runs a small program built on the first notification from `~/.pi/notify-focus-v1.cs` with the .NET compiler Windows already has; no admin rights; remove with `reg delete HKCU\Software\Classes\pi-focus /f` and the `notify-focus-*` files in `~/.pi`); elsewhere OSC 777 / Kitty OSC 99. `/notify on\|off\|test` |
| **complaints** | The model can report that a check or gate looks wrong — verify failing work that is right, a scenario demanding something impossible, unclear instructions, a flaky or stuck check — with `report_check_problem`. Reports go to `.pi/complaints.jsonl` and you get a one-line note. A report never passes a check: the model keeps doing what the check asks, or stops and tells you why it can't. At most 3 per run; the same problem again raises its count. `/complaints`, `/complaints all`, `/complaints done <n…\|all>` |
| **live-models** | Live model lists for your own OpenAI-compatible servers (llama.cpp, vLLM, LM Studio, Ollama, a gateway). Add `"liveModels": true` to a provider in `~/.pi/agent/models.json` and Pi lists what the server's `/models` reports at startup and whenever you open `/model`, so a newly loaded model needs no editing. Each served model takes thinking levels, sampling and the output limit from the closest listed model by name; the window the server is actually running and its image support win, read from wherever that kind of server reports them. If the model in use is no longer served and the server has exactly one, Pi switches to it. Offline, the last list seen is shown. **Ask them all:** `/ask-models <question>` puts the same question to every loaded model and shows the answers side by side (no question: what is loaded); the model gets `ask_models` once a request is about other models answering. Setup: [Point Pi at your model server](#point-pi-at-your-model-server). `/live-models`, `/ask-models` |
| **compaction** | Compaction that fits. Before Pi summarizes a long session, checks that the summary request fits the model's window, allowing for Pi's token estimate running ~10% short of the real tokenizer. On a big window with a big output limit it would not, and compaction would fail every time with "exceeds the model's maximum context length"; the summary is then asked for less output and succeeds. Pi's own summary, prompt and format are kept. If compaction fails anyway, Pi says why, and a running autopilot pauses with that reason instead of blocking items for "no progress". |
| **context-budget** | Keeps every request inside the model's window, so small windows (a 32K KV cache) work through long, tool-heavy runs. No single tool output takes more than 8% of the window: a longer one is sent as its start and end, with the full text saved to a file the model can read. Above 70% of the window, the oldest tool outputs are sent as a one-line stub (what ran, how much output, ok or failed, where the full text is) until the request is back under 45% — successful outputs first, failed ones (errors, failing tests) last, since they are what the model is working on. The newest three outputs and everything you or the model wrote stay whole; the session keeps every output in full. For windows up to 64K, Pi's compaction defaults leave nothing to summarize, so it asks once whether to add compaction settings sized to the window to `settings.json` (no is remembered); an entry it added follows the window if that changes, and one you wrote is never touched. Saved full outputs are deleted after a week. Big windows are left to compaction. `/context` shows how full the window is. |
| **once** | One-shot modifiers for a single prompt: `/once <modifier> [<modifier> ...] <prompt>`. Polish registers its levels, expand its axes; other extensions can register more via `extensions/shared/once.ts`. `/once` alone lists what is available. |
| **vision-relay** | Lets text-only session models "see". When the session model has no image input, screenshots and pasted images go to a separate vision model and the session gets its description instead; models declaring `input: ["text", "image"]` still get images attached directly. **`/vision` is a picker** listing every model that can see images, from any server, with where it runs (this PC, your network, or which cloud host) and whether it answers; pick one, Auto, or Off, and whether it reads images only for models that cannot see or **always**, also in place of a seeing model's own vision. Auto prefers a vision model on the session's own server, skips servers that do not answer, and never picks a cloud host on its own — a key that happens to be in your environment is not a choice (`allowCloudAuto` changes that; a cloud model you pick by name is always used). Anyone running two models gets this — LM Studio or Ollama with a vision model loaded, a second llama.cpp server, or a cloud model. **Blind models:** when nothing can see images — no image input and no vision model that answers — you are told when you pick the model, and every gate stops asking it for screenshots (see scenarios). An **image budget** (`maxImageBytesPerRequest`, default 32 MiB) keeps each request under the server's size limit: once past it, the oldest screenshots go in one batch down to half the limit and stay out, so the start of the conversation rarely changes and a server that reuses what it already read (llama.cpp, LM Studio, Ollama, vLLM) does not re-read the whole session for every new screenshot; the session keeps them all. **WebP** images are sent as PNG — llama.cpp cannot decode WebP and fails the whole request (and every one after it) — whether they come from `read`, another tool, pasting, or earlier in the session. `/vision` (picker), `/vision status`, `/vision model <provider/id>`, `/vision always\|only-blind`, `/vision off` |
| **video** | `watch_video`: ask a model that can watch video about a local video file (mp4, mov, webm, mkv…) and get its answer as text. The video goes as a `video_url` part in an OpenAI-style request (vLLM and SGLang read those); a server that refuses it gets 16 frames as images instead, with their times, so any model that can see images can answer. Before sending, the server's `/models` is checked: a server that answers with whatever model is loaded would otherwise give the video to the wrong one — Pi stops and tells you to load the model first. A video too big for one request (`maxRequestBytes`, default 32 MiB, base64 included) is shrunk with ffmpeg (1280 px, 2 frames a second, no sound), then cut if still too big; the answer says what was shrunk or cut and how to ask for the next part (`start`, `seconds`). The server's own error message comes back word for word, without the base64. Temp copies are deleted. Uses the session model, or `model` in `video.config.json`. Needs ffmpeg only to shrink, cut or take frames. Offered once a request mentions a video. See `video.config.example.json`. `analyze_motion`: measure motion in a video (a `record_screen` recording of any app, or `record_demo`) — shake, flashes, blinking and moving areas with their rates and speeds, and a map of what changed; needs ffmpeg, offered when a request talks about shaking, flicker or animation. |
| **show** | Simple mode and showing. `/simple on|off` (`/simple default on|off [all]` for new sessions): short, plain replies for people who build but do not code — no code or jargon unless asked — that show instead of explain; "it works" comes with a picture or a recording. `show_user` puts screenshots and recordings in the chat (inline in terminals that draw images — Kitty, Ghostty, WezTerm, Warp, iTerm2 — a clickable link elsewhere), copies kept in `.pi/show`. `record_demo` records the web app being used (play's actions plus on-screen captions, a visible pointer, a pace a person can follow) as an mp4. `record_screen` records an app window by title (Windows) or the whole screen (asked first): start, do the steps, stop. Check a recording with `watch_video`. Needs ffmpeg for screen recording and mp4s. |
| **worker** | Lets another agent give Pi tasks: Claude Code, Codex, or anything that speaks MCP. `/worker` prints the one line to add (`claude mcp add pi-worker -- node <path>/worker/pi-worker.mjs`). Tools: `start_task` (returns an id at once), `task_status` (waits up to 50 s for news), `answer`, `task_result`, `stop_task`, `list_tasks`. Each task runs in its own git worktree and branch (`pi/task-<id>`, next to the project in `<name>.pi-tasks/`, or `PI_WORKER_DIR`); nothing is committed or merged. The result says **done**, **failed** or **needs_person**, and why: done only when Pi reported done, no check gave up, no check still wanted a fix, and anti-loop did not stop it. It also gives Pi's report, what the checks did, and the diff. **Who answers:** questions Pi marks for the owner (`ask_task_owner`) go to the agent; every other question, the guard's permission questions above all, opens a window on this computer that only a mouse click answers. The agent only sees "waiting for a person"; it has no way to answer it. **Modes:** `/worker mode careful|unattended|yolo`, for every worker or one (`/worker mode yolo claude`). **careful** (default): risky things ask you in a window, and "Always allow for this worker" is remembered. **unattended**: nobody is asked; what would ask is blocked and listed in the result. **yolo**: nobody is asked; anything inside the task's own copy (and the temp folder) is allowed, anything reaching outside it is blocked, by file tools or by shell commands (redirects, copies, moves, deletes); what a script does inside `node -e` or `python -c` is not read, so it is a guard, not a sandbox. You confirm it once, and the status line shows it while it is on. In every mode workers may commit on their task branch but never push, publish, use admin rights or run a script from the internet. Only you change the mode, in Pi; the agent has no tool for it. Plain Node, no dependencies. |
| **claude-worker** | The other way round: Pi hands a task to Claude Code (your own `claude` CLI and subscription). `delegate_to_claude` is offered once you mention Claude; the task runs in its own git worktree (`claude/task-<id>`), and Pi gets Claude's reply, what was blocked, the cost and the diff. Nothing is merged. `continue_claude_task` answers Claude's question or asks for a fix in the same conversation. Claude's permission questions follow the same rules and `/worker mode` as Pi workers (set Claude's own with `/worker mode <mode> claude`); when something needs asking, you are asked in Pi, never the model. Each run costs Claude usage (about $0.40 to start on the default model; pass `model: "sonnet"` or `"haiku"` for small tasks). |

A shared **gate orchestrator** ensures only one gate sends a fix follow-up per turn (order: verify → scenarios → browser → QA), so the model gets one clear instruction instead of three competing ones. A **stack detector** (Node, Python, Flutter, C#, static HTML…) tunes the injected procedures and Playwright scaffolds per project.

### Why gates instead of prompting?

Small models ignore polite instructions. Everything here is enforced *mechanically*:

- Failing checks send a **follow-up turn** with the failure report — the model cannot settle idle while checks fail.
- A change is a change **however it was made**: an edit tool, `sed` in the shell, a generator script, a deleted or moved file. The gates look at what differs in the project, not only at what the edit tools reported.
- Repeated tool calls are **blocked at the harness level** with a steering message, not just discouraged.
- Screenshots are **attached as images** to the conversation, so "the layout looks right" claims are grounded in pixels — and when no model can see them, the proof switches to what can be measured, and visual checks come to you instead.
- Every gate has a **max-attempt cap** and a hard stop, so a model that can't fix something fails loudly instead of burning your GPU overnight.
- While a gate runs, the working indicator shows **what it is doing and for how long** (`Verifying (lint/tests) — python test · 0:08`), so a long Playwright run doesn't look like a hang.

### Skills & prompts

- **skills/visual-ui-debug** — workflow for layout/wrong-screen bugs: reproduce the user's steps in a Playwright spec, screenshot, assert on the named screen. No proxy checks. Includes the measured-proof version for models that cannot see images.
- **skills/gotchas** — common correctness traps (mutable defaults, pytest state leaks, concurrency, etc.) the model should actively check for.
- **skills/flutter-android-release** — human setup checklist + agent workflow for Android store builds.
- **prompts/** — `/plan-first` (declare cross-file interfaces before coding), `/review` (independent audit of the changes), `/visual-debug` (forced Playwright repro), `/research` (doc lookup workflow).

## Install

### Prerequisites

- Node.js LTS (with npm)
- An OpenAI-compatible inference server for your model (llama.cpp / llama-server, LM Studio, Ollama, vLLM, …)
- Windows for the install script (the package itself is cross-platform — manual steps below)

### Windows (scripted)

```powershell
git clone https://github.com/Daeliel/pi-client.git
cd pi-client
.\install-on-client.bat
```

The script:

1. `git pull`s the clone
2. Installs the `pi` CLI globally if missing
3. Installs Playwright + browsers globally (needed for web acceptance scenarios)
4. Creates `~/.pi/agent/models.json` from `bootstrap/models.json` **only if you don't have one**. Then **set `baseUrl` to your server**; the model list comes from the server (see [Point Pi at your model server](#point-pi-at-your-model-server))
5. Makes **Ctrl+Backspace** delete a whole word in Pi's editor (next to Pi's own Ctrl+W and Alt+Backspace), in `~/.pi/agent/keybindings.json`. If you already set that action yourself, it is left alone
6. Registers this repo as a Pi package (from your clone's git `origin`, falling back to the local path)
7. Runs `pi update --extensions`

Then start `pi` in any project. Re-run `install-on-client.bat` any time to update. Restart Pi after updating.

### Manual (any platform)

```bash
npm install -g @earendil-works/pi-coding-agent
npm install -g @playwright/test && playwright install

git clone https://github.com/Daeliel/pi-client.git
pi install /path/to/pi-client   # or the git URL

# point Pi at your inference server:
#   copy bootstrap/models.json to ~/.pi/agent/models.json and set baseUrl
#   ("liveModels": true lists what the server serves; see "Point Pi at your model server")
pi update --extensions
```

### Optional: web research key

Free Brave Search key: <https://api-dashboard.search.brave.com/register>, then in Pi: `/research key YOUR_KEY` (saved to `~/.pi/research.config.json`, never committed).

### Point Pi at your model server

Pi reads its providers from `~/.pi/agent/models.json` (the installer creates it from [`bootstrap/models.json`](bootstrap/models.json) if you have none). For a server of your own, usually only `baseUrl` needs changing:

```json
{
  "providers": {
    "local-gpu": {
      "baseUrl": "http://localhost:8080/v1",
      "api": "openai-completions",
      "apiKey": "local",
      "liveModels": true,
      "models": [
        { "id": "qwen3.6-27b-q6-dflash", "name": "Qwen 3.6 27B", "reasoning": true, "input": ["text", "image"],
          "contextWindow": 131072, "maxTokens": 32768, "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 } }
      ]
    }
  }
}
```

**`"liveModels": true`** (pi-client's live-models extension): Pi lists the models the server reports at `<baseUrl>/models`, so a model you load or swap on the server appears in `/model` without editing this file. It works with any OpenAI-compatible server: llama.cpp's `llama-server`, LM Studio, Ollama, vLLM, or a gateway in front of them.

- **When:** at startup (Pi waits up to 2.5 s for the server) and each time you open `/model`. `/live-models` checks on demand. `/ask-models <question>` asks every loaded model the same question and shows their answers side by side (no question: what is loaded). A model the server lists only to read images (`role: "eyes"`) counts as loaded when you pick it yourself.
- **The `models` you list are templates.** A served model takes `reasoning`, `thinkingLevelMap`, `samplingParams`, `compat` and `maxTokens` from the listed model whose id it shares the most parts with (`qwen3.6-27b-q4` takes the settings of `qwen3.6-27b-q6-dflash`). A served model with no similar listed model gets plain defaults (no reasoning, text only), so list one entry per model family you use.
- **The server's facts win.** Pi uses the window the server is running and its image support, from wherever that server reports them:

  | Server | Window | Image support |
  |---|---|---|
  | llama.cpp (`llama-server`) | `/props` (the window one request gets after slots split it), else `meta.n_ctx` in `/models` | `architecture.input_modalities`, `/props` `modalities.vision` |
  | vLLM | `max_model_len` in `/models` | from the template |
  | LM Studio | `loaded_context_length` from `/api/v0/models` | `type: "vlm"` |
  | Ollama | `context_length` of a loaded model from `/api/ps` | `capabilities` from `/api/show` |
  | a gateway | `context_window` / `context_length` in `/models` | `capabilities` with `vision` / `image` |

  A server that lists a model only to read images for another one can mark it `"role": "eyes"`: Pi offers it under `/vision` and never switches to it as the main model.

  llama.cpp is checked against a real server; the LM Studio and Ollama paths follow their documented APIs and are not yet. An Ollama model that is not loaded, or a server that reports nothing, takes the template's values, or 131072 tokens — set `contextWindow` in the template if your server runs less, or the context budget cannot help.
- **Your model changed on the server:** when the model in use, or your default model, is no longer served and the server serves exactly one model, Pi switches to it and tells you — at startup, when you continue a session (`-c`, `-r`), and before each message, so a model swapped on the server mid-session needs no `/model`. When it serves several, Pi says which; pick one in `/model` (Ctrl+S makes it the default). A model you chose on another provider is left alone.
- **Server off:** the last list seen is shown (kept in `~/.pi/live-models.cache.json`). If the model in use, or your default, is on that server, Pi says it could not reach it.
- **Keys:** `apiKey` takes a literal, an environment variable (`"${MY_SERVER_KEY}"`, so the key stays out of the file), or `"!command"`.
- **Off:** remove `"liveModels"` (or set it to `false`); Pi then shows exactly the models you list.

Several servers can each have their own provider entry; mark the ones whose models change.

## Configuration

Every extension reads JSON config in layers (later wins):

```
~/.pi/<name>.config.json          # user-global
<project>/.pi/<name>.config.json  # per project
<project>/<name>.config.json      # legacy project root
```

Copy any `*.config.example.json` from this repo as a starting point: `verify`, `scenarios`, `browser-console`, `anti-loop`, `research`, `release`, `polish`, `expand`, `plan`, `autopilot`, `vision`. Sensible defaults apply when no file exists — the gates are **on by default**.

Frequently used toggles:

- `/guard off` — stop the guard asking for the rest of this session (`~/.pi/guard.config.json` turns parts of it off for good)
- `/anti-loop off` — disable thrash protection (e.g. when driving a big cloud model)
- `/skip` (or `/skip scenarios|verify|browser|qa`) — move on for now: stops a running check and drops the pending checks for the current changes; the model is told they are unverified, and the next code change runs the gates again
- `/scenarios qa on` — enable the visual-QA screenshot gate (`model` or `human` approve mode)
- `/scenarios level thorough|standard` — thorough (default) runs every spec on every change; standard runs this task's, smoke and affected specs (`// @covers:` header or file name), with a full run on request (`run_scenarios` `all: true`)
- `/scenarios cap <n>` — how many specs a project may have before housekeeping hints start (default 10)
- `"housekeeping": { "modelReview": true }` in `scenarios` config — let the model propose spec cleanup after a green gate (you confirm each removal)
- `"blocking": false` in `verify`/`scenarios`/`browser-console` config — advisory mode instead of hard gates
- `"installPlaywright": "ask" | "always" | "never"` in `scenarios` config — web specs import `@playwright/test` from the project. pi-client gets it once: the package as a dev dependency (with a minimal `package.json` when the project has none, e.g. when the app lives in a subfolder) and the browser that matches its version (Playwright's shared browser folder, one copy per version, downloaded only when missing). By default it asks first and remembers a no; during autopilot it does not ask, since a question would stop the run. Already in `node_modules` or listed in `package.json` (a fresh clone gets `npm install`) is never asked about. A failure is told to the model once per session, not retried, and the model is told not to work around it with a global copy or a link.
- `"urlMatch": [...]` in `browser-console` config — which tab addresses count as the app (add your dev host if it is not a local address)

### What leaves your machine, and what is written

- **Images** go to the session model, or to the vision model you chose. Auto only picks models on this PC, your network, or the session model's own provider.
- **Web research** (`web_search`, `fetch_web_page`, `browse_page`) reads public http(s) pages only — never this machine or your local network unless you set `"browseAllowPrivateHosts": true` — and `fetch_web_page` reads at most 2 MB of one. The research browser never submits forms or downloads files; sign-ins it keeps (only with `/research logins on`) stay in `~/.pi/research-browser`.
- **Nothing outside the project** is deleted or changed, no admin rights are used and no key files are read without your OK (guard).
- **Full tool outputs** that were shortened for a small window are kept for a week under `~/.pi/tool-output`, readable by you only.
- **Your project** gets `AGENTS.md` (first session, never overwritten) and a `.pi/` folder; dependencies are only added after asking; autopilot commits to its own branch and its default `.gitignore` keeps `.env` and key files out.

## Per-project notes (AGENTS.md)

pi-client's procedures are global; anything specific to one app (dev-server command, port, folder conventions, "do not touch" areas) belongs in that repo's `AGENTS.md` (or `CLAUDE.md`). On first session pi-client creates it from what it can detect (stack, package scripts, dev-server hint) — only true facts, no example text, because small models treat everything in it as fact. Add your rules under **Rules**; [`templates/AGENTS.md.example`](templates/AGENTS.md.example) lists sections worth considering. Keep it short — it's loaded into context every turn.

Each web project also gets `.pi/playwright.config.ts` (auto-scaffolded) — make sure its `webServer.command` and `baseURL` match how the app actually starts, it's the #1 cause of failing captures.

## Development

```bash
npm install
npm run typecheck        # extensions and tests
npm test                 # unit tests + integration tests
npm run test:it          # integration tests only
npm run measure:prompt -- "build a settings page"   # prompt sections + active tools a model gets
```

Integration tests (`test/*.it.ts`) run a real Pi session against Pi's scripted "faux" model in a temp project with its own HOME, so gate loops, anti-loop recovery, tool activation and the vision relay are tested end to end — no GPU or API key needed.

Repo layout: `extensions/*/index.ts` is each extension's entry point; `extensions/shared/` holds the gate orchestrator, stack detection, and failure classification; `skills/`, `prompts/`, `templates/` are content; `bootstrap/` + `scripts/` are install plumbing.

## Contributing

This project is young and moving fast. Especially welcome:

- **Ternary/Bonsai model reports** — what loops/failure modes do you see? Transcripts are gold.
- New anti-loop detectors (every model family thrashes in its own way)
- Language support for the verifier (Go and Rust configs exist but are lightly tested)
- Non-Windows install scripting
- Better spec-quality heuristics for the scenarios auditor

MIT licensed.
