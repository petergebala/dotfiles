/**
 * SQLite store for global todos. One file shared by every OpenCode process
 * (shared service, `--standalone`, other terminals); WAL + busy_timeout make
 * concurrent writers safe. All status rules live here so tools and RPC agree.
 */
import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Status, Todo } from "./rpc.ts"
import { ACTIVE_STATUSES } from "./shared.ts"

/** Expected, user-facing failure (bad transition, missing todo, claim conflict). */
export class TodoError extends Error {}

const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")

/** Override with GLOBAL_TODOS_DB (tests, experiments). */
export const DB_PATH = process.env.GLOBAL_TODOS_DB || path.join(dataHome, "opencode", "global-todos.db")

interface Row {
  id: number
  title: string
  notes: string | null
  labels: string
  status: Status
  blocked_reason: string | null
  claim_session_id: string | null
  claim_session_title: string | null
  claim_directory: string | null
  claimed_at: number | null
  last_seen_at: number | null
  created_at: number
  updated_at: number
  done_at: number | null
}

export interface ClaimInput {
  sessionID: string
  sessionTitle?: string
  directory?: string
  /** Take over a todo claimed by another session. */
  force?: boolean
}

export interface UpdateInput {
  title?: string
  /** Replaces notes; empty string clears them. */
  notes?: string
  /** Replaces labels. */
  labels?: string[]
  /** `done` is deliberately excluded: only `markDone` (user, via TUI) can finish a todo. */
  status?: Exclude<Status, "done">
  blockedReason?: string
}

export interface ListFilter {
  /** Defaults to every status except `done`. */
  status?: Status[]
  /** Case-insensitive; matches todos having any of these labels. */
  labels?: string[]
  /** Only todos finished (or, if not done, updated) in the last N days. */
  sinceDays?: number
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    notes TEXT,
    labels TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'blocked', 'in_progress', 'review', 'done')),
    blocked_reason TEXT,
    claim_session_id TEXT,
    claim_session_title TEXT,
    claim_directory TEXT,
    claimed_at INTEGER,
    last_seen_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    done_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS todos_status ON todos (status);
  CREATE INDEX IF NOT EXISTS todos_done_at ON todos (done_at);
`

const CLEAR_CLAIM = `
  claim_session_id = NULL, claim_session_title = NULL, claim_directory = NULL,
  claimed_at = NULL, last_seen_at = NULL`

/** Maps a row to the wire shape, omitting absent optionals (RPC rejects `undefined`). */
function toTodo(row: Row): Todo {
  const todo: Todo = {
    id: row.id,
    title: row.title,
    labels: JSON.parse(row.labels) as string[],
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  if (row.notes) todo.notes = row.notes
  if (row.blocked_reason) todo.blockedReason = row.blocked_reason
  if (row.done_at) todo.doneAt = row.done_at
  if (row.claim_session_id) {
    todo.claim = {
      sessionID: row.claim_session_id,
      claimedAt: row.claimed_at ?? row.updated_at,
      lastActiveAt: row.last_seen_at ?? row.claimed_at ?? row.updated_at,
    }
    if (row.claim_session_title) todo.claim.sessionTitle = row.claim_session_title
    if (row.claim_directory) todo.claim.directory = row.claim_directory
  }
  return todo
}

function cleanLabels(labels: string[] | undefined) {
  return [...new Set((labels ?? []).map((label) => label.trim()).filter(Boolean))]
}

export class TodoStore {
  readonly db: Database

  constructor(file = DB_PATH) {
    mkdirSync(path.dirname(file), { recursive: true })
    this.db = new Database(file, { create: true })
    this.db.exec("PRAGMA journal_mode = WAL")
    this.db.exec("PRAGMA busy_timeout = 5000")
    this.db.exec(SCHEMA)
  }

  close() {
    this.db.close()
  }

  /** Changes only when *another* connection commits; used to detect external writers. */
  dataVersion() {
    return (this.db.query("PRAGMA data_version").get() as { data_version: number }).data_version
  }

  get(id: number): Todo {
    const row = this.db.query("SELECT * FROM todos WHERE id = ?").get(id) as Row | null
    if (!row) throw new TodoError(`Todo #${id} not found`)
    return toTodo(row)
  }

  /** Newest first (by done/updated time). */
  list(filter: ListFilter = {}): Todo[] {
    const status = filter.status?.length ? filter.status : ACTIVE_STATUSES
    const where = [`status IN (${status.map(() => "?").join(", ")})`]
    const params: (string | number)[] = [...status]
    if (filter.sinceDays !== undefined) {
      where.push("COALESCE(done_at, updated_at) >= ?")
      params.push(Date.now() - filter.sinceDays * 86_400_000)
    }
    const rows = this.db
      .query(`SELECT * FROM todos WHERE ${where.join(" AND ")} ORDER BY COALESCE(done_at, updated_at) DESC, id DESC`)
      .all(...params) as Row[]
    const todos = rows.map(toTodo)
    const labels = cleanLabels(filter.labels).map((label) => label.toLowerCase())
    if (!labels.length) return todos
    return todos.filter((todo) => todo.labels.some((label) => labels.includes(label.toLowerCase())))
  }

  add(input: { title: string; notes?: string; labels?: string[] }): Todo {
    const title = input.title.trim()
    if (!title) throw new TodoError("Title is required")
    const now = Date.now()
    const row = this.db
      .query(
        "INSERT INTO todos (title, notes, labels, status, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?) RETURNING *",
      )
      .get(title, input.notes?.trim() || null, JSON.stringify(cleanLabels(input.labels)), now, now) as Row
    return toTodo(row)
  }

  /**
   * Claims a todo for a session and sets it to `in_progress`. A single conditional
   * UPDATE, so two sessions racing for the same todo cannot both win.
   */
  claim(id: number, input: ClaimInput): Todo {
    const now = Date.now()
    const row = this.db
      .query(
        `UPDATE todos SET
           status = 'in_progress', blocked_reason = NULL,
           claim_session_id = $session, claim_session_title = $title, claim_directory = $directory,
           claimed_at = CASE WHEN claim_session_id = $session THEN COALESCE(claimed_at, $now) ELSE $now END,
           last_seen_at = $now, updated_at = $now
         WHERE id = $id AND status != 'done'
           AND (claim_session_id IS NULL OR claim_session_id = $session OR $force = 1)
         RETURNING *`,
      )
      .get({
        $id: id,
        $session: input.sessionID,
        $title: input.sessionTitle ?? null,
        $directory: input.directory ?? null,
        $now: now,
        $force: input.force ? 1 : 0,
      }) as Row | null
    if (row) return toTodo(row)

    const current = this.get(id)
    if (current.status === "done") throw new TodoError(`Todo #${id} is already done`)
    const claim = current.claim!
    const by = claim.sessionTitle ? `"${claim.sessionTitle}" (${claim.sessionID})` : claim.sessionID
    throw new TodoError(`Todo #${id} is already claimed by ${by}. Pass force: true to take it over.`)
  }

  /**
   * Drops the claim; `in_progress`/`review` go back to `open`. When `sessionID` is
   * given (agent call), releasing another session's claim requires `force`.
   */
  release(id: number, opts: { sessionID?: string; force?: boolean } = {}): Todo {
    const current = this.get(id)
    if (current.status === "done") throw new TodoError(`Todo #${id} is already done`)
    if (opts.sessionID && current.claim && current.claim.sessionID !== opts.sessionID && !opts.force)
      throw new TodoError(`Todo #${id} is claimed by another session (${current.claim.sessionID}). Pass force: true.`)
    const row = this.db
      .query(
        `UPDATE todos SET ${CLEAR_CLAIM},
           status = CASE WHEN status IN ('in_progress', 'review') THEN 'open' ELSE status END,
           updated_at = ?
         WHERE id = ? RETURNING *`,
      )
      .get(Date.now(), id) as Row
    return toTodo(row)
  }

  /**
   * Edits fields and/or status. Rules: never `done`; `blocked` needs a reason;
   * `in_progress` only for claimed todos; `open` clears the claim.
   * `sessionID` (agent call) refreshes the claim's activity time.
   */
  update(id: number, input: UpdateInput, opts: { sessionID?: string } = {}): Todo {
    const current = this.get(id)
    if (current.status === "done") throw new TodoError(`Todo #${id} is done; reopen it first`)
    if ((input.status as string) === "done") throw new TodoError("Only the user can mark a todo as done")

    const status = input.status ?? current.status
    const blockedReason = status === "blocked" ? input.blockedReason?.trim() || current.blockedReason : undefined
    if (status === "blocked" && !blockedReason) throw new TodoError("blockedReason is required when status is blocked")
    if (status === "in_progress" && !current.claim) throw new TodoError("Use claim to move a todo to in_progress")

    const now = Date.now()
    const write = this.db.transaction(() => {
      const row = this.db
        .query(
          `UPDATE todos SET
             title = $title, notes = $notes, labels = $labels, status = $status, blocked_reason = $reason,
             last_seen_at = CASE WHEN claim_session_id = $session THEN $now ELSE last_seen_at END,
             updated_at = $now
           WHERE id = $id RETURNING *`,
        )
        .get({
          $id: id,
          $title: input.title?.trim() || current.title,
          $notes: input.notes === undefined ? (current.notes ?? null) : input.notes.trim() || null,
          $labels: JSON.stringify(input.labels === undefined ? current.labels : cleanLabels(input.labels)),
          $status: status,
          $reason: blockedReason ?? null,
          $session: opts.sessionID ?? null,
          $now: now,
        }) as Row
      if (status !== "open" || !row.claim_session_id) return row
      return this.db.query(`UPDATE todos SET ${CLEAR_CLAIM} WHERE id = ? RETURNING *`).get(id) as Row
    })
    return toTodo(write())
  }

  /** User-only (exposed via RPC, never as an agent tool). */
  markDone(id: number): Todo {
    const current = this.get(id)
    if (current.status === "done") return current
    const now = Date.now()
    const row = this.db
      .query("UPDATE todos SET status = 'done', blocked_reason = NULL, done_at = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(now, now, id) as Row
    return toTodo(row)
  }

  /** Back to `open` with no claim, from any status (including `done`). */
  reopen(id: number): Todo {
    this.get(id)
    const row = this.db
      .query(
        `UPDATE todos SET ${CLEAR_CLAIM}, status = 'open', done_at = NULL, blocked_reason = NULL, updated_at = ?
         WHERE id = ? RETURNING *`,
      )
      .get(Date.now(), id) as Row
    return toTodo(row)
  }
}
