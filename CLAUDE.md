# Figmosha 2.0 — Claude Code instructions

Drive Figma by sending JS code through a local bridge that's connected to a custom plugin running inside Figma Desktop.

## How to send code

```bash
# Preferred — subcommand-style
python figmosha.py exec "return figma.currentPage.name"
python figmosha.py exec --file script.js

# Shorthand (auto-prepends `exec`)
python figmosha.py "return figma.currentPage.name"

# High-level commands (covered below) save tokens for common operations
python figmosha.py text 185:21880 "Привіт"
python figmosha.py variant 185:21883 "Property 1=Default"

# Quick HTTP (no Python needed)
curl -s -X POST http://localhost:8787/exec \
  -H 'Content-Type: application/json' \
  -d '{"code":"return figma.currentPage.id"}'

# Status
curl -s http://localhost:8787/status   # {"plugin_connected": ..., "files": [...], "pending": 0, "abandoned": []}
```

## Multiple files: targets (`-T`) — READ THIS FIRST

The bridge holds **one connection per open Figma file** that is running the plugin, not one globally.

```bash
python figmosha.py targets                      # list connected files: name / fileKey / conn
curl -s http://localhost:8787/targets

# -T is a per-subcommand flag — it goes AFTER the subcommand, never before it
python figmosha.py exec "return figma.root.name" -T "Component Library"
python figmosha.py tree 123:456 -T "Component Library"
curl -s -X POST http://localhost:8787/exec -d '{"code":"...","target":"Icons"}'
```

`target` matching (`resolve_target` in `bridge.py`): exact file name (case-insensitive) → exact
`fileKey` → unambiguous substring of the name.

- The name is `figma.root.name` as the plugin reports it, which is often not the name you remember —
  a trailing plural, a rename that never propagated. **Verify with `targets`, don't assume.**
- **`fileKey` targeting does not work for a local dev plugin** — it reports `fileKey: null` (shown as
  `-` in `targets`). A file key is still what `importComponentByKeyAsync` needs; it is just not usable
  as a `-T`. Match by name only.

- **No target + exactly 1 file connected** → routed there (the old default).
- **No target + 2 or more connected** → **HTTP 409** `"N files connected — specify a target"`.
  This is the #1 wasted call. **Always pass `-T`** with the file name from the project profile.
- Ambiguous substring → 409 listing the candidates. Nothing connected → 503.

### Concurrency

**The bridge serializes execs per file** (added 2026-08-10). Requests are multiplexed by request id,
and `/exec` takes a per-connection `asyncio.Lock` before sending — so two callers on the same file
(orchestrator + agent, or two agents) run **one after another, never interleaved**. Concurrent callers
on *different* files are unaffected.

Why the lock is needed: each file's plugin sandbox is a single-threaded async message handler over one
shared document and one shared undo stack. Without it, two scripts yield to each other at **every
`await`**, invalidating each other's `findAll` snapshots mid-run.

- **Writes: just fire them.** The lock makes concurrent writers safe. **One exec = one transaction** —
  a read-modify-write split across two calls still lets the other writer land in the gap.
- **Reads: pass `--parallel`** (`{"parallel": true}`) to bypass the lock and fan out. **Read-only
  scripts only** — a parallel writer interleaves exactly as before.
- Keep each exec short and chunk sweeps. A long script blocks that file, so other callers wait on
  the lock and can hit their own timeout — **and the file's Figma UI is frozen the whole time**
  (see §Why Figma freezes).

**A 504 does not mean the write didn't happen.** Nothing can kill a script already running in the
sandbox, so on timeout the bridge marks it **abandoned** and returns 504 with a `warning` and the `rid`.
While a file has an abandoned script, further execs on it return **409** rather than racing an invisible
writer. The interlock lifts by itself when the orphan finally replies (logged `[orphan]`), or manually:

```bash
python figmosha.py clear -T "Component Library"   # drop the interlock
curl -s -X POST http://localhost:8787/clear -d '{"target":"Component Library"}'
```

`{"force": true}` pushes past the interlock if you know the orphan is harmless. `GET /status` reports
`pending` (in-flight) and `abandoned` (`[{rid, conn, age_s}]`).

- **Cooperative cancellation:** chunked sweeps should call **`h.ck()`** each iteration — it throws once
  the bridge has given up on that run, so the loop stops instead of mutating under the next caller.
  (Requires the plugin re-Run after 2026-08-10; harmless on older builds, which ignore `abort`.)
- **The same file open twice is fine** (2026-08-27). Each tab/window gets its own slot; the plugin reports
  a `docSig` (hash of the page ids, since `figma.fileKey` is null for a dev plugin and `figma.root.id`
  is `"0:0"` everywhere), so the bridge can tell two **views of one document** from two **different
  files sharing a name**. Same signature → `-T` routes to the newest live view, and `/status` flags the
  extra with `sameDocAs`. Different signatures → 409, close one; the write would otherwise land in a
  file you did not pick.
- **A live connection is never evicted.** Before this, a `hello` kicked out any same-named connection,
  so one file open in two windows looped forever: each side kicked the other, the loser reconnected
  2s later and kicked back. Only a connection whose socket is already closed is dropped.

If you drive this bridge from several agents, keep your own rules about who may write where. Note the
lock makes concurrent writers **corruption-safe, not conflict-safe**: it orders writes, it cannot tell that
two agents meant to change the same node. Overlapping writers = last write wins, silently. Partition by
**ownership of mains / variants / variables — not by frame or screen**: a main-component or variable edit
propagates file-wide, into frames the other writer has already verified.

### Why Figma freezes while you drive it

**Plugin code runs on that file's main thread and never yields, so the Figma UI is frozen for
exactly as long as your script runs.** There is no way to hand a frame back mid-script: 200
`await`s cost 16ms total, and `setTimeout` is not a usable yield point (a `setTimeout`-based
yield loop hung past 40s on three runs). The only place Figma repaints is **between execs**.

The bridge itself adds nothing — a trivial exec round-trips in ~1ms. Every freeze is your script.

Measured 2026-08-31, and the numbers are not intuitive:

| | cost |
|---|---|
| `findAll` on a 2,394-node page + reading 8 properties on 1,000 nodes | 56ms + 180ms |
| 20x `setProperties` (variant swap) · 20x instance `clone` | 10ms · 16ms |
| **`figma.root.findAll()` on a 754,689-node file** | **97,838ms** |
| the same 754k nodes walked page by page instead | 18,000ms |
| `resize()` x300 outside auto-layout · inside it | 25ms · 850ms |

**Reads are cheap. Node count and auto-layout reflow are what cost you.** Three rules follow:

1. **Scope every sweep to a node id, never a page and never `figma.root`.**
   `(await h.node(frameId)).findAll(...)`. Under dynamic-page `figma.root.findAll` now throws
   instead of silently costing 98 seconds, but a page-level `findAll` is still yours to get wrong —
   a single page in a mature product file can be 438,560 nodes on its own.
2. **Chunk across `/exec` calls, not inside one.** Figma only repaints between execs. `h.ck()`
   chunking buys *cancellation*, not responsiveness.
3. **Wrap bulk edits in `h.batch`.** Every write to a child of an auto-layout frame reflows the
   whole sibling list, so editing N of N children is **O(N^2)** — the cost scales with sibling
   count, not nesting depth (50/200/800 siblings = 0.58/2.3/9.5ms *per write*). 800 writes into an
   800-child frame: **5,152ms straight in, 50ms wrapped (103x)**, geometry identical.

```js
// NOT this — 5.2s of frozen Figma
for (const row of table.children) row.resize(w, 32)

// this — 50ms, same result
await h.batch(table, async () => { for (const row of table.children) row.resize(w, 32) })
```

`h.batch` saves and restores only `layoutMode`; itemSpacing, padding, both sizing modes, both
alignments, `layoutWrap`, the frame size and every child's `layoutAlign` / `layoutGrow` /
`layoutPositioning` all survive the round trip untouched (verified). It restores on throw, and
is a no-op on a frame that has no auto-layout.

**The bridge logs anything over 1s** as `[slow] <rid> <file> froze the UI for Xs | <script>` in
`/tmp/figmosha-bridge.log`. Check it when Figma feels stuck.

> ⚠️ A separate 10s freeze exists that is **not** your script: when Figma Desktop loses its
> document-sync connection, a write blocks for exactly 10s and fails with *"Unable to establish
> connection to Figma after 10 seconds"*. Seen 4x in one window on 2026-08-31, then gone; the same
> call ran in 0-3ms afterwards. If a `[slow]` line shows ~10s on a trivial write, suspect this, not
> the script.

If the bridge isn't running: `bash start-bridge.sh` (runs in tmux `figmosha-bridge`; logs at `/tmp/figmosha-bridge.log`).

If the plugin isn't connected: tell the user — `Plugins → Development → Figmosha Bridge → Run`.

## Helpers (available as `h.*` in every exec)

The plugin runtime exposes a small helper namespace. Use these to keep scripts short:

| Helper | What |
|---|---|
| `await h.bF(node, idx, varOrId)` | Bind fill paint to variable (id or instance) |
| `await h.bS(node, idx, varOrId)` | Bind stroke paint to variable |
| `await h.bN(node, prop, varOrId)` | Bind numeric prop (radius, padding, size...) |
| `h.ck()` | Throws if the bridge abandoned this run — call it each loop iteration in a sweep |
| `await h.batch(parent, fn)` | **Suspend a frame's auto-layout for a bulk edit — 100x on a big frame** |
| `await h.gotoPage(nameOrId)` | Switch page (`figma.currentPage = p` throws under dynamic-page) |
| `h.findByName(root, name)` | First descendant by exact name |
| `h.findAllByName(root, name)` | All descendants by exact name |
| `h.dumpTree(node, {maxDepth, showSize, showText, showLayout})` | Indented tree string |
| `await h.withFonts(root, asyncFn)` | Loads every unique font in subtree, then runs `asyncFn` |
| `await h.setText(node, text)` | Set TEXT node chars with auto font load |
| `h.cloneNext(node, {direction, gap, name})` | Clone + place adjacent (`right`/`left`/`up`/`down`) |
| `await h.variant(instance, props)` | Wrapper around `instance.setProperties(...)` |
| `await h.variantsOf(instance)` | `{ current, groups, all }` for the component set |
| `h.sel()` | Currently selected nodes as `{id,name,type,w,h}` |
| `h.resolve(idOrAlias)` | Node by id, or the aliases `page` / `sel` |
| `h.hex("#1a2b3c")` | Hex to Figma's 0..1 `{r,g,b}` |
| `h.solid("#1a2b3c", opacity?)` | Ready-to-assign paint array |
| `h.frame(parent, opts)` | Frame with auto-layout applied in the right order |
| `await h.node(id)` | Shorthand for `figma.getNodeByIdAsync(id)` |
| `await h.var_(idOrKey)` | Resolve a variable from instance, local id, or library key |
| `await h.importComp(key)` | `figma.importComponentByKeyAsync(key)` |
| `await h.importVar(key)` | `figma.variables.importVariableByKeyAsync(key)` |

**Use them.** Compared to inline boilerplate, helpers save ~70% of the script and avoid common mistakes (frozen `node.fills`, missing `loadFontAsync`, etc.).

### Bad vs good

```js
// Bad — verbose, easy to miss
const f = JSON.parse(JSON.stringify(node.fills));
f[0] = figma.variables.setBoundVariableForPaint(f[0], "color", v);
node.fills = f;

// Good — helper handles freezing + setBoundVariableForPaint
await h.bF(node, 0, v);
```

```js
// Bad — must remember to load fonts first; mixed-font case is silent
await figma.loadFontAsync(node.fontName);
node.characters = "new";

// Good
await h.setText(node, "new");
```

```js
// Bad — manual font collection
const texts = root.findAll(n => n.type === "TEXT");
const fonts = [...new Set(texts.map(t => `${t.fontName.family}|${t.fontName.style}`))];
// ... load each ...

// Good
await h.withFonts(root, async () => {
  // bulk-edit text inside `root` here
});
```

## CLI subcommands (save tokens for common ops)

| Command | Equivalent JS | Use case |
|---|---|---|
| `figmosha doctor` | — | Diagnose bridge → plugin → Figma, with the fix for each break |
| `figmosha sel` | `h.sel()` | What the user has selected right now |
| `figmosha tree <id>` | `h.dumpTree(await h.node(id))` | Explore node structure |
| `figmosha find <id> name=Button` | `(await h.node(id)).findAll(n => n.name === "Button")` | Locate by name |
| `figmosha find <id> name~Btn` | `findAll(n => n.name.includes("Btn"))` | Substring name match |
| `figmosha find <id> type=INSTANCE` | `findAll(n => n.type === "INSTANCE")` | Filter by type |
| `figmosha find <id> text~Привіт` | `findAll(n => n.type === "TEXT" && n.characters.includes(...))` | Find by text |
| `figmosha text <id> "новий"` | `await h.setText(n, "новий")` | Edit text safely |
| `figmosha variant <id> "Property 1=Default"` | `await n.setProperties({...})` | Switch variant |
| `figmosha clone <id> --right --gap 100` | `h.cloneNext(n, {direction:'right',gap:100})` | Duplicate adjacent |
| `figmosha rm <id> [<id>…]` | `n.remove()` | Delete one or more |
| `figmosha icomp <key>` | `(await h.importComp(key)).createInstance()` | Pull from library |

Anywhere an id is taken, `page` and `sel` work too — `figmosha tree sel --layout`
dumps the selected subtree without hunting for its id first.

Use subcommands when the op fits one of these. Fall back to `exec` for anything else.

When the user says "this frame" or "the selected one", call `figmosha sel` — don't
ask them to find an id by hand.

## How exec evaluates code

```js
new Function("figma", "print", "h", `return (async () => { <YOUR CODE> })();`)(figma, print, HELPERS)
```

- `return ...` becomes the `result` field of the response (stringified + raw `value` if JSON-serializable).
- `await` works everywhere.
- `print(...)` collects log lines (returned in the `logs` array; also streamed to plugin UI).
- Exceptions → `{ok:false, error, hint?, stack, logs}` with HTTP 500.

The bridge **adds a `hint` field** when it recognizes a common error (fills/strokes binding, frozen array, font not loaded, missing permission, appendChild order, variant typo). Pay attention to it.

## Conventions

### Use async APIs — and only the current page is loaded

The manifest declares `"documentAccess": "dynamic-page"` (set 2026-08-31; before that it was
missing and the plugin silently ran in the legacy model, force-loading **all** pages of every
connected file — 754,689 nodes on the file this was found on — and holding them in memory for
the session).

Lookups are async:

```js
const node = await figma.getNodeByIdAsync(id)        // or: await h.node(id)
const main = await instance.getMainComponentAsync()
const cols = await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync()
const comp = await figma.importComponentByKeyAsync(key)  // or: await h.importComp(key)
```

Three things now throw instead of quietly costing seconds. All three are a *good* error — each
one used to be a freeze:

| what | error | do instead |
|---|---|---|
| `figma.root.findAll(...)` | `Cannot call with documentAccess: dynamic-page without calling figma.loadAllPagesAsync` | scope to a node: `(await h.node(id)).findAll(...)` |
| `otherPage.children` | `Cannot access property 'children' on a page that has not been explicitly loaded` | `await otherPage.loadAsync()`, or `await h.gotoPage(name)` |
| `figma.currentPage = page` | `Use figma.setCurrentPageAsync` | `await h.gotoPage(nameOrId)` |

A page's **`name` and `id` stay readable** without loading it, so enumerating pages is free.
`await figma.loadAllPagesAsync()` is the escape hatch for a genuinely document-wide job — it is
the 98-second path, so make it a deliberate choice, not a habit.

Verified unaffected by the switch: `getNodeByIdAsync`, `getMainComponentAsync`, `h.variantsOf`
(reads the component set's children), `setProperties`, `clone`, `h.frame`, `h.setText` + font
loading, `h.bF`/`h.bS` variable binding, and `teamLibrary`.

### Auto-layout: `h.frame` handles the order

`h.frame` applies layoutMode → size → sizing → spacing/padding for you — prefer it:

```js
const f = h.frame(parent, {
  layout: "V", spacing: 16, padding: [24, 16],
  fill: "#ffffff", radius: 8, name: "Card",
})
```

> **Corrected 2026-08-31.** This section used to say `parent.appendChild(f)` had to come *first* or
> the settings were silently dropped. That is not true: a fully detached frame accepts `layoutMode`,
> `resize`, both sizing modes, spacing, padding and radius, and every value reads back correctly
> after it is parented. Configuring before parenting is also marginally cheaper (281ms vs 309ms per
> 150 children), because it costs one reflow instead of several — but it is a 9% effect, not the
> ordering trap it was written up as. What *does* matter for order is `layoutMode` before the
> sizing/spacing properties that only exist once auto-layout is on.

### Two-stage workflow for big builds

For complex builds (component sets with many variants + variable binding): split into Step 1 = build structure with hardcoded RGB; Step 2 = walk nodes by `name` and bind via `h.bF`/`h.bS`/`h.bN`. Verify each step independently.

Name nodes in Step 1 so Step 2 can `h.findByName(root, "...")` them.

### Don't take screenshots for verification

The bridge returns the data you need. Verify by:

```js
return (await h.node("...")).width
return root.findAll(n => n.type === "TEXT").map(t => t.characters)
```

`node.exportAsync({format:"PNG"})` exists if you genuinely need pixels — returns bytes. Don't use it as "is the code working" check.

## When something looks wrong

- **`plugin not connected` (503)**: plugin window closed in Figma. Ask user to Run it again.
- **Timeout (504)**: probably infinite loop or unresolved `await`. Ask user to close & re-run plugin.
- **`teamlibrary permission not specified`** (or similar): manifest needs a new permission. Edit `~/figmosha2/plugin/manifest.json` in place (that is the file Figma loads — no copy step), then ask the user to **re-import** the plugin (Plugins → Development → Manage plugins → remove + Import again).
- **Result looks weird / undefined**: you forgot `return`. The wrapper expects a value.
- **Switch Figma tab → the plugin keeps running.** Each tab holds its own bridge connection, and a
  background tab still answers `exec` — **tabs in one window work; separate windows are not required**
  (verified 2026-08-27: 4 files answered while Figma itself was unfocused). What is still per-document:
  the plugin has to be **Run once in each tab** — `⌘⌥P` re-runs the last plugin in the current tab.
  If a tab stops answering, Run it again there; the bridge slot re-registers by file name on reconnect.

The error response includes a `hint` field for common cases — read it before debugging.

## Where things live (macOS, verified 2026-08-10)

Everything is **local to this Mac** — bridge, plugin and Figma Desktop are all on the same machine.
There is no WSL host, no Windows copy, and no ssh/rsync step. *(This section previously described a
WSL Ubuntu box at `192.168.31.105` with a `C:\Users\User\figmosha-plugin\` copy — obsolete, removed.)*

- Bridge: `~/figmosha2/bridge.py`, run by `./venv/bin/python` inside a detached tmux session
  `figmosha-bridge` (see `start-bridge.sh`)
- Log: `/tmp/figmosha-bridge.log`
- Plugin source **= what Figma loads**: `~/figmosha2/plugin/{manifest.json,code.js,ui.html}`.
  Figma Desktop references those exact paths (`~/Library/Application Support/Figma/settings.json` →
  `localFileExtensions`, plugin id `figmosha-…`), so an edit here is live after a re-Run — **no copy step**.
- Auto-start: a session-start hook that runs
  `curl -sf localhost:8787/status || bash ~/figmosha2/start-bridge.sh` keeps the bridge normally already
  up. The plugin itself must still be started by hand **once per open file (tab or window — either
  works)**; `⌘⌥P` re-runs it in the tab you are on.

```bash
bash ~/figmosha2/start-bridge.sh     # start or restart (kills the old tmux session first)
tmux attach -t figmosha-bridge       # watch it
tmux kill-session -t figmosha-bridge # stop it
```

After editing `plugin/code.js` or `plugin/ui.html`: ask the user to re-Run the plugin
(Plugins → Development → Figmosha Bridge). After editing `plugin/manifest.json` (e.g. adding a
permission): ask them to **re-import** it (Plugins → Development → Manage plugins → remove, then
Import from `~/figmosha2/plugin/manifest.json`).
