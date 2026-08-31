# Changelog

Notable changes, newest first. Versions follow [semver](https://semver.org/):
the bridge's HTTP contract and the `h.*` helper surface are what's being
versioned, since those are what scripts depend on.

After upgrading, **re-run the plugin in Figma** — a running plugin keeps the
code it started with, so new helpers won't exist until you do. If
`plugin/manifest.json` changed, re-*import* it rather than just re-running.

## [2.3.0] — 2026-08-31

Everything here comes from tracking down "figmosha freezes Figma for ~10 seconds".
The bridge was never the cause — a trivial exec round-trips in ~1ms. Plugin code
runs on the Figma file's main thread and never yields, so **the UI is frozen for
exactly as long as the script runs**, and the scripts were slow for three reasons.

### Fixed

- **`plugin/manifest.json` was missing `"documentAccess": "dynamic-page"`**, so the
  plugin ran in the legacy full-document model: opening it force-loaded *every* page
  of the file and pinned them in memory for the session — 754,689 nodes across 14
  pages on the product file this was found on, 21 pages on its design-system file.
  It also made `figma.root.findAll()` silently possible — measured at **97,838ms**
  of frozen UI on that file. Now it throws in 1ms. `CLAUDE.md` had claimed
  dynamic-page for months while the manifest said otherwise.
- **`tests/helpers.test.js` could not run** — the stubbed `figma` had no `root`, which
  `postIdentity()` reads at load time. Fixed, and the suite covers the new helpers.

### Added

- **`await h.batch(parent, fn)`** — suspends a frame's auto-layout around a bulk edit.
  Every write to a child of an auto-layout frame reflows the whole sibling list, so
  editing N of N children is **O(N²)**; the cost scales with sibling count, not nesting
  depth (50/200/800 siblings = 0.58/2.3/9.5ms *per write*). 800 writes into an
  800-child frame: **5,152ms → 50ms (103×)**, geometry identical. Only `layoutMode` is
  saved and restored — spacing, padding, both sizing modes, both alignments,
  `layoutWrap`, frame size and every child's `layoutAlign`/`layoutGrow`/
  `layoutPositioning` survive the round trip untouched. Restores on throw; no-op on a
  frame without auto-layout.
- **`await h.gotoPage(nameOrId)`** — dynamic-page rejects `figma.currentPage = page`.
- **Slow-exec logging.** Any exec over `SLOW_EXEC_S` (1s) logs
  `[slow] <rid> <file> froze the UI for Xs | <script>`, so a freeze is attributable
  instead of mysterious.

### Changed

- `CLAUDE.md` gains a **§Why Figma freezes** with the measured cost table, and the
  rule that follows from it: scope every sweep to a node id, chunk across execs (Figma
  only repaints *between* them — `h.ck()` buys cancellation, not responsiveness), and
  wrap bulk edits in `h.batch`.
- **Corrected a documented gotcha that was wrong.** "`appendChild` before `layoutMode`
  or the settings are silently dropped" is not true — a detached frame accepts
  `layoutMode`, `resize`, both sizing modes, spacing, padding and radius, and all of it
  reads back correctly once parented. Configuring before parenting is 9% cheaper
  (281ms vs 309ms per 150 children), not the trap it was written up as.

### Notes

- `setTimeout` exists in the sandbox but is **not** a usable yield point — a
  `setTimeout`-based yield loop hung past 40s on three consecutive runs. There is no
  way to hand a frame back mid-script; between execs is the only place Figma repaints.
- Each Figma tab has its own main thread: a 4s burn in one file left execs on two other
  connected files at 0.0s. A freeze is confined to the file being driven.
- Unrelated 10s stall worth knowing: when Figma Desktop loses document sync, a write
  blocks for exactly 10s and fails with *"Unable to establish connection to Figma after
  10 seconds"*. Seen 4× in one window, then gone; the same call ran in 0–3ms after.

## [2.2.0] — 2026-08-28

### Added

- **Multiple Figma files at once.** The bridge keeps one connection per open
  file running the plugin instead of one globally. The plugin reports its
  identity and `/exec` routes by a `target` (CLI `-T` / `--target`), resolved as
  exact name → `fileKey` → unambiguous substring. `GET /targets` and
  `figmosha targets` list what's connected. One file connected with no target
  behaves exactly as before, so existing scripts don't change.
- **Per-file exec lock.** A file's plugin sandbox is a single-threaded async
  handler over one document and one undo stack, so two concurrent scripts
  interleave at every `await` and invalidate each other's `findAll` snapshots.
  `/exec` now takes a per-connection lock; callers on different files never wait
  on each other. Read-only scripts can pass `parallel: true` (`--parallel`) to
  bypass it and fan out.
- **Abandoned-run interlock.** A script that outlives its `timeout` can't be
  killed, and the next caller used to mutate the file underneath it. The `504`
  now carries a `warning` and the request id, further execs on that file return
  `409` until the orphan replies, and `POST /clear` (`figmosha clear -T <file>`)
  lifts it. `force: true` pushes past.
- **Cooperative cancellation.** `h.ck()` throws once the bridge has abandoned
  the run, so a chunked sweep stops instead of mutating under the next caller.
  `h.aborted()` is the non-throwing form. Older plugin builds ignore the signal.
- **The same document open in several tabs or windows.** Each view registers its
  own connection and `-T` routes to the newest live one; `/status` flags the
  extra views with `sameDocAs`.

### Fixed

- **One file open in two tabs looped forever.** Any second `hello` for a known
  file name evicted the incumbent, so each side kicked the other out and the
  loser reconnected 2s later and kicked back. A live connection is now never
  evicted: `hello` replaces an older same-file registration only when its socket
  is already closed or it fails a 1s liveness ping.
- **Two different files sharing a name are still refused**, and now for the
  right reason. The plugin sends a `docSig` — a hash of its page node ids, since
  `figma.fileKey` is null for a local dev plugin and `figma.root.id` is `"0:0"`
  everywhere — so the bridge distinguishes two views of one document from two
  documents, instead of treating both as ambiguous.
- **Connections registered unnamed, so `-T` could not find them.** The plugin
  UI's identity handler wrote to a `#server` element that no longer exists; it
  threw before `sendHello()` ran.
- **The bridge log stayed empty.** `start-bridge.sh` piped `bridge.py` into
  `tee` without `-u`, so Python block-buffered stdout and plugin
  connect/disconnect events were invisible exactly when they were needed.
- In-flight requests routed to a dead connection fail fast instead of hanging,
  and a dead connection drops its abandoned interlock with it.

### Removed

- The single-slot `1008` rejection and its `Slot busy` UI state, with the 15s
  backoff. The bridge no longer turns away a second connection for a file, and a
  tab that becomes visible again reconnects immediately.

## [2.1.0] — 2026-08-18

### Security

- **The bridge now refuses requests that come from a web page.** It executes
  arbitrary JS inside your open Figma file, so any tab you have open was part of
  the threat model: a page could `fetch` `localhost:8787` as a `text/plain`
  "simple request", dodge the CORS preflight, and silently edit or delete your
  work. Requests carrying an `Origin` header are now rejected, and `Host` is
  pinned to the loopback names actually served, which closes DNS rebinding.
  Local clients (curl, the CLI) are unaffected — they never send `Origin`.

### Added

- `h.sel()` and `figmosha sel` — read the current selection. Closes the gap
  between "this frame here", which you point at with a mouse, and a node id.
- `page` and `sel` work anywhere a node id is taken: `figmosha tree sel --layout`,
  `figmosha rm sel`.
- `figmosha doctor` — walks bridge → plugin → round trip → which file is open,
  naming the fix at whichever link is broken.
- `h.hex()` and `h.solid()` — hex strings instead of hand-rolled `/255` maths.
- `h.frame(parent, opts)` — creates a frame and applies auto-layout in the order
  Figma requires. Getting that order wrong fails silently, which is why it was
  worth encoding in a helper rather than documenting for a third time.
- `h.resolve(idOrAlias)` — one lookup that also understands `page` and `sel`.
- `--layout` flag on `figmosha tree` — shows layoutMode, gap, padding and sizing.
- `figmosha rm` takes several ids at once.
- `FIGMOSHA_HOST` / `FIGMOSHA_PORT` environment variables.
- `start-bridge.ps1` — detached launcher for native Windows, with `-Restart` and
  `-Stop`. `start-bridge.sh` needs bash and tmux, which a plain Windows box has
  neither of.
- Tests: the bridge is driven by a fake plugin over a real WebSocket (guard,
  exec round trip, timeouts, disconnect cleanup, slot handover, hints), and the
  pure helpers run against a stubbed Figma (hex maths, auto-layout ordering).
  Neither needs Figma.

### Fixed

- **The CLI crashed on any layer name outside cp1252** — which on a default
  Windows console means most non-English names. Output is now forced to UTF-8.
- **A reconnecting plugin could be locked out for ~20s.** A half-open socket
  (laptop slept, network changed) stayed "open" until the heartbeat gave up, and
  every 2s retry was rejected meanwhile. The bridge now pings the incumbent: no
  answer within a second and the newcomer takes over. A plugin that *is* alive
  still keeps the slot, so two Figma windows no longer evict each other forever.
  A rejected plugin shows `Slot busy` and backs off 15s instead of hammering.
- `--timeout` was ignored: the client socket deadline was hardcoded to 65s, so
  long runs died client-side while the bridge was still waiting, losing its
  error payload and hint.
- `h.var_` could not resolve a library key. `getVariableByIdAsync` rejects a
  malformed id by throwing, so the unguarded call swallowed control flow before
  the import fallback ran — the documented behaviour never worked.
- `h.bF`/`h.bS` threw an opaque `SyntaxError` from `JSON.parse(undefined)` on
  nodes with mixed fills; they now say what's wrong and which node.
- `h.withFonts` silently skipped mixed-font text nodes, so editing them failed
  later and far from the cause. It now reports what it skipped.
- Requests left in flight when the plugin disconnects are failed immediately
  rather than hanging until timeout.

### Changed

- **Plugin window is a 220×28 status bar.** Was 360×260 with a log panel. The
  background carries the state — green `Connected`, amber `Connecting…` with a
  spinner, red `Error` — using [Solar](https://www.figma.com/community/file/1166831539721848736)
  icons (CC BY 4.0). Logs moved to the plugin console.
- README rewritten: what the tool can and can't do, an HTTP API reference, a
  security section, a Mermaid architecture diagram, and installation reduced to
  handing the repo URL to Claude Code.
- Machine-specific paths and hosts moved out of `CLAUDE.md` into a gitignored
  `CLAUDE.local.md`. They had no business in a public repo that invites
  strangers to point their agent at it.

## [2.0.0] — 2026-05-20

- Replaced the Playwright + Scripter approach with the WebSocket bridge: a
  custom plugin holds a socket open to a local Python server, so Plugin API
  calls are milliseconds rather than browser automation.
- `h.*` helpers, high-level CLI subcommands, and `hint` fields on recognised
  errors.

[2.2.0]: https://github.com/denysosadchyi/figmosha2/releases/tag/v2.2.0
[2.1.0]: https://github.com/denysosadchyi/figmosha2/releases/tag/v2.1.0
