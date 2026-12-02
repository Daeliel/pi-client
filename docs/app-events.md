# App events

pi-client sends structured events for graphical apps that run Pi in RPC mode (`pi --mode rpc`). The terminal looks the same as before; these events are extra.

Schema version: **1**. Source: [`extensions/shared/app-events.ts`](../extensions/shared/app-events.ts).

## Transport

Each event is a Pi session entry made with `pi.appendEntry("pi-client.app", event)`. An RPC client receives it on stdout as:

```json
{"type":"entry_appended","entry":{"type":"custom","customType":"pi-client.app","data":{ "v":1, "at":1796204400993, "kind":"mode", "...": "..." },"id":"8b0fa355","parentId":"d30caead","timestamp":"2026-12-02T09:40:00.993Z"}}
```

- The entries are saved in the session file, so an app can replay a session (`get_entries`, `get_tree`). They are never sent to the model.
- `data.v` is the schema version and `data.at` is milliseconds since 1970.
- Ignore kinds and fields you don't know. New ones may be added without a version bump. A breaking change bumps `v`.

## Two layers of text

Every event that a person reads carries:

| Field | For | Rules |
|---|---|---|
| `say` | Someone who doesn't code | One sentence. No paths, commands, slash commands or jargon. First person ("I'd like to…") or neutral. Never a name: the app decides what the agent is called. |
| `detail` | The technical side (optional) | The same text the terminal shows. |

## Kinds

### `activity`: what the agent is doing now

Sent only while an app is attached (`ctx.mode === "rpc"`), only when it changes. It needs the status extension to be on.

| Field | Type | Notes |
|---|---|---|
| `phase` | `"thinking"`, `"reading"`, `"changing"`, `"running"`, `"checking"`, `"researching"`, `"working"`, `"idle"` | `idle`: the run is over and the line clears |
| `step` | string? | The model's own words for its step |
| `percent` | number? | 0–100 |
| `estimated` | boolean? | `true` = the model's guess; `false` = counted from the plan |
| `changed` | number? | Files changed so far in this task |
| `say` | string | The step, or a plain phrase for the phase ("Making changes"); empty when idle |
| `detail` | string? | The terminal's status line |

### `mode`: how the agent is working

Sent when a session starts and whenever a mode changes.

| Field | Type | Notes |
|---|---|---|
| `playtest` | boolean | The user tries each change and says good / not right |
| `strict` | boolean | The agent asks before every command that can change something |
| `strictPaused` | boolean | Strict mode is paused while autopilot runs |
| `autopilot` | boolean | The agent is building the plan on its own |
| `say` | string | e.g. "You try each change and tell me if it's right." |

### `ask`: a question for the user

Sent **immediately before** a dialog (`extension_ui_request` with method `select` or `input`).

How an app uses it:

1. Pair the `ask` with the next `extension_ui_request` whose `title` equals `dialogTitle`.
2. Show your own card instead of the plain dialog.
3. Answer the request with the chosen option's `value`:

   ```json
   {"type":"extension_ui_response","id":"<the request's id>","value":"<option.value>"}
   ```

   For `type: "tell"`, answer with the typed text as `value`.

If no matching dialog follows, show nothing. If a dialog arrives without an `ask`, show it as a plain question.

| Field | Type | Notes |
|---|---|---|
| `askId` | string | Unique per ask |
| `type` | `"permission"`, `"handover"`, `"tell"` | `tell` = free text (an `input` dialog) |
| `say` | string | The question in plain words |
| `why` | string? | Why it asks, in plain words |
| `options` | `{ id, label, value }[]` | `id` is stable for styling, `label` is for the button, `value` goes back to Pi. Empty for `tell`. |
| `risk` | `"low"`, `"medium"`, `"high"`? | `permission` only |
| `handover` | `{ did: string[], tryIt: string[], watchFor: string[] }`? | `handover` only: what was done, the steps to try it, what to watch |
| `placeholder` | string? | `tell` only: an example answer |
| `dialogTitle` | string | The dialog's title exactly as Pi sends it |
| `detail` | string? | The technical side (e.g. the exact command) |

Option ids:
- `permission`: `allow-once`, `allow-session`, `block`
- `handover`: `good`, `not-right` (after `not-right` a `tell` follows: "What's not right?")

### `edge`: the project's boundary

Something the agent wanted to do was allowed or stopped by the guard.

| Field | Type | Notes |
|---|---|---|
| `decision` | `"allowed"`, `"blocked"` | |
| `by` | `"you"`, `"rule"` | `rule`: nobody was there to ask (autopilot, no UI), so it was blocked |
| `forSession` | boolean? | Allowed for the rest of the session |
| `say` | string | e.g. "You stopped me: I won't delete files outside your project." |
| `detail` | string? | What exactly, with the command or path |

## Other behaviour while an app is attached

- **Desktop notifications** from the notify extension are off. The app sends its own.

## Planned

These kinds are planned:
- `plan`: the plan and its moments
- `proof`: what was checked and passed
- `stuck`: the agent needs something it can't see
- `checkpoint`: points to rewind to
- `note`: plain messages instead of terminal notices
- `settings`

An `audience` setting will also make the model's own replies plain for apps aimed at people who don't code.
