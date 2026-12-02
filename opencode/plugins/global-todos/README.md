# global-todos

OpenCode V2 plugin: one todo list shared by every session and OpenCode instance,
shown in the session sidebar and usable by the agent on request.

```
Todos
1 review · 1 active · 2 open
#7 🟡 [api] Add retry to webhook sender
   ↳ "webhooks" · ses_3m9xq · 40m
#6 🔵 [ci] Migrate CI to orbs
   ↳ this session · 2m
#5 ⚪ [mngt] Management repo and tasks per d…
   ▸ notes
```

## Statuses

| Icon | Status        | Meaning                                         |
| ---- | ------------- | ----------------------------------------------- |
| ⚪   | `open`        | waiting to be picked up                         |
| ⛔   | `blocked`     | blocked or parked (always has a reason)         |
| 🔵   | `in_progress` | claimed by a session                            |
| 🟡   | `review`      | agent finished, waiting for you to confirm      |
| ✅   | `done`        | confirmed by you; hidden from the sidebar       |

Rules:

- **Only you mark `done`** (TUI). The agent goes up to `review` at most.
- The agent touches todos **only when asked**, except moving its own claimed todo
  to `review` when it finishes.
- A claim belongs to one session; another session needs `force` to take over.
- A claim whose session has been inactive for 24h shows `stale Nd`. It is never
  released automatically.

## TUI

Sidebar (session view): one line per todo, `#id icon [labels] title…`, ordered
review → in progress → open → blocked, max 10. Click `▸ notes` to expand, click
the session line to jump to the claiming session.

| Command              | What it does                                              |
| -------------------- | --------------------------------------------------------- |
| `/todo [#id]`        | pick a todo (or jump to `#id`) → action menu              |
| `/todo-edit [#id]`   | edit title → labels → notes, saved at the end             |
| `/todo-add`          | add: title → labels (comma separated) → notes             |

The action menu holds **Mark done**, block/park, unblock, release claim,
open claiming session, and edits. Notes use a multi-line editor:
enter = new line, ctrl+s / alt+enter = save, esc = cancel.

## Agent

Ask in plain words: "show todos", "add a todo …", "pick up #12",
"what did we finish in the last 7 days?". Tools: `todo_list`, `todo_add`,
`todo_claim`, `todo_update`, `todo_release`.

## Data

SQLite (WAL) at `~/.local/share/opencode/global-todos.db` (override with
`GLOBAL_TODOS_DB`). Done todos are kept with `done_at`; nothing is deleted.

```sh
sqlite3 ~/.local/share/opencode/global-todos.db "select id, status, title from todos"
```

Over HTTP (same API the TUI uses):

```sh
opencode api post /api/rpc/global-todos/list --data '{"input":{}}'
opencode api post /api/rpc/global-todos/update --data '{"input":{"id":1,"title":"New title"}}'
opencode api post /api/rpc/global-todos/reopen --data '{"input":{"id":1}}'
```

## Development

See [AGENTS.md](./AGENTS.md). Run `./check.sh` (typecheck + tests).
