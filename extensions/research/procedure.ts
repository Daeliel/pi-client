export const RESEARCH_PROCEDURE = `
## Lane C — Web research (docs & facts)

Use when the repo and your training are not enough — **not** for proving this app works.

| Tool | Use for |
|------|---------|
| **web_search** | Find official docs, API behavior, error messages, framework how-tos |
| **fetch_web_page** | Read a specific URL (from search, AGENTS.md, or an error link) |
| **browse_page** | Read a page in a real browser — when fetch_web_page gets little or no text |
| **browse_follow** | On that page: follow a link (L3), click show more / a tab (B2), scroll, back |

### When to use

- Unknown API / framework behavior (Flutter, Dart, npm package, etc.)
- Error message you cannot resolve from local code alone
- "What does X parameter do?" — search, then apply **one** fix in the repo

### When NOT to use

- Proving UI flows → **run_scenarios** (Lane A)
- Localhost runtime / console → **browser_*** (Lane B)
- Re-checking old chat screenshots — re-run scenarios or capture fresh

### Workflow

1. **web_search** with a precise query (include framework + symbol names).
2. Pick the best official doc link; use **fetch_web_page** if you need more than the snippet.
   Little or no text back → **browse_page**; the answer is deeper in the site → **browse_follow**. Stop once you have it and name the URLs.
   An API URL (JSON) works with **fetch_web_page** too. Do not read the web with curl or scripts in the shell.
3. **One search → one hypothesis → one code change → verify / run_scenarios.**
4. Do not search in a loop without editing or testing.

If tools return a setup message, tell the user to run **/research setup** (API key once per PC).
`.trim();

/** The guide for one /research deep run: explore properly, then write the brief. */
export function deepProcedure(topic: string, briefPath: string, steps: number, canSee: boolean): string {
  return `
## Deep research (this run)

The user asked for deep research: **${topic}**

Take your time and look properly — you have up to ${steps} browser steps for this run. Do not change the project's code in this run.

**Tools**
- **web_search** finds pages; **fetch_web_page** reads them, and reads API URLs (JSON) directly.
- **browse_page** / **browse_follow** for pages built by JavaScript, for following links, show more, tabs, and a site's own search box (\`S1\` with text).
${canSee ? '- **browse_follow "screenshot"** when the look matters (a web app\'s layout, a design). Screenshots are saved next to the brief.\n' : ""}
**Sites with a better way in**
- Reddit: \`https://old.reddit.com/...\` pages are simple to read; adding \`.json\` to a thread URL gives the whole thread as data.
- Hugging Face: \`https://huggingface.co/api/models?search=<words>&sort=downloads&limit=20\` lists models; a model's card is \`https://huggingface.co/<id>/raw/main/README.md\`; \`https://huggingface.co/api/models/<id>\` lists its files.
- GitHub: \`https://api.github.com/search/issues?q=<words>\`, \`https://api.github.com/repos/<owner>/<repo>\`; files at \`https://raw.githubusercontent.com/<owner>/<repo>/<branch>/<path>\`.
- Stack Overflow: \`https://api.stackexchange.com/2.3/search/advanced?q=<words>&site=stackoverflow&sort=votes&filter=withbody\`.

**When you have enough, write the brief** with the write tool to \`${briefPath}\`:
1. **Question** — what was asked.
2. **Answer** — the short version, in a few lines.
3. **Findings** — what you found, each with its source URL. For a web app: what it looks like and how it flows, step by step${canSee ? " (link the screenshots)" : ""}.
4. **Options** — when there are choices (libraries, models, approaches): a short table with what matters (size, license, maintained, fit).
5. **For this project** — what you would use or build, and why.
6. **Sources** — every URL you used.

Then tell the user in two or three lines what you found and where the brief is. Stop when the question is answered — do not keep browsing for completeness.
`.trim();
}
