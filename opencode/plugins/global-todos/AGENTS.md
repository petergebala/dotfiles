# global-todos — notes for agents

User-facing behaviour is in [README.md](./README.md). The original design spec
is at `~/.opencode/plan/global-todos.md`; the HTML sidebar mock-up sits next to it.
This file covers how the code fits together and the pitfalls already hit.

## Layout

| File           | Role                                                                     |
| -------------- | ------------------------------------------------------------------------ |
| `package.json` | `exports` for `.` (server), `./tui`, `./rpc`. **No dependencies.**        |
| `rpc.ts`       | Shared `Todo`/`Status` types + `Rpc.define` contract (`global-todos`)     |
| `shared.ts`    | Icons, labels, status order, `STALE_MS`, `ago()` — used by both parts     |
| `db.ts`        | `TodoStore` on `bun:sqlite`. **All status rules live here.**              |
| `index.ts`     | Server part: agent tools, RPC handlers, `changed` events, external-write poll |
| `tui.tsx`      | TUI part: `sidebar.content` slot, `/todo`, `/todo-edit`, `/todo-add`      |
| `db.test.ts`   | `bun:test` tests for the store                                           |
| `check.sh`     | typecheck + tests in a scratch dir                                       |

Data flow: TUI → `context.client.rpc(Todos)` → server → SQLite. After each write
the server emits `changed`; the TUI re-lists (100 ms debounce, plus a 60 s tick).
Writes from other processes are detected with `PRAGMA data_version`, polled
every 2 s.

## Invariants (keep them)

- No agent tool can set `done`. Only RPC `markDone`, called from the TUI, can.
- `blocked` requires `blockedReason`. `in_progress` requires an existing claim.
  Setting `open` clears the claim.
- Claim = one conditional `UPDATE`, so racing sessions can't both win. Taking
  over another session's claim needs `force`.
- The TUI never shows `done`. The agent lists it via `todo_list({status:["done"], sinceDays})`.
- The agent acts only on explicit requests. The rule text is in `RULES` in `index.ts`.

## Loading / runtime

- `~/.config/opencode` is a symlink to `~/dotfiles/opencode`. Global `plugins/` is
  **auto-discovered**. Do not add this plugin to `opencode.jsonc` (it would load twice).
- `@opencode/plugin`, `effect`, `solid-js` and `@opentui/*` are provided by the host
  at runtime. **Never install deps / create `node_modules` here**: a second
  `solid-js` copy makes slots render once and never update (upstream #39986).
- The server part hot-reloads on save, and each save loads immediately. If an
  edit spans several files or steps, the in-between state gets loaded too: once
  a cleanup crashed with `timer is not defined`. Keep each saved step valid.
- The TUI part may need a TUI restart to pick up changes.
- No `node`/`bun` on PATH. The opencode binary is Bun: `BUN_BE_BUN=1 opencode <bun args>`.
- Logs: `~/.local/share/opencode/log/opencode.log` (`grep global-todos`; `role=server` / `role=cli`).
- Check the plugin is active: `opencode api get /api/plugin` (look for `global-todos`).

## Pitfalls already hit

- **RPC output must be strict JSON.** A key holding `undefined` fails with
  `rpc.invalid_output: Expected JSON value`. `toTodo` omits absent optionals, and
  RPC handlers wrap output in `plain()`.
- RPC over HTTP: `POST /api/rpc/global-todos/<method>` with body `{"input": {...}}`.
  Declared errors come back as HTTP 400 `{type:"failed", ...}`.
- Every RPC method that calls `context.error("failed", …)` must declare `errors` in `rpc.ts`.
- OpenTUI `<span>` takes `style={{ fg, attributes }}`, not `fg=` props. `<text>`
  takes `fg` directly.
- Inside `<text>`, use `<span>` with computed strings. Avoid `<Show>`, fragments
  or bare conditionals as children.
- OpenTUI `truncate` cuts in the **middle**. Use `fit()` (end ellipsis, measured
  with `Bun.stringWidth`). The sidebar width comes from the box `ref` and `onSizeChange`.
- `dialog.prompt` is single-line. Multi-line input uses `promptNotes()`
  (`<textarea>` in `dialog.show`).
- Agent tools use `options: { codemode: false }` so they're direct tools, not hidden behind Code Mode search.

## API reference

Docs: <https://opencode.ai/docs/build/plugins> (and `/server`, `/cli`, `/rpc`).
The exact types are best read from the packages `check.sh` installs:
`/tmp/opencode/global-todos-check/node_modules/@opencode/plugin/dist/{promise,tui}/*.d.ts`,
`@opencode/schema/dist/tool.d.ts`, `@opentui/core/renderables/*.d.ts`.

## Verify after changes

```sh
./check.sh                                                     # tsc + bun test
opencode api post /api/rpc/global-todos/list --data '{"input":{}}'   # live server
```

Do not write test data into the real DB. Tests use a temp file, or set `GLOBAL_TODOS_DB`.
