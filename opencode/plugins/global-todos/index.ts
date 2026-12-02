/**
 * Server part: owns the SQLite store, exposes agent tools and the RPC used by the
 * TUI, and broadcasts `changed` events. Loaded once per location by the shared
 * OpenCode service; every instance opens the same DB file.
 */
import { Plugin } from "@opencode/plugin"
import { TodoError, TodoStore, type ListFilter, type UpdateInput } from "./db.ts"
import { Todos, type Todo } from "./rpc.ts"
import { ALL_STATUSES, ICON, ago } from "./shared.ts"

const SESSION_CACHE_MS = 30_000
/** How often to check for writes from other processes (PRAGMA data_version). */
const POLL_MS = 2_000

const RULES =
  "Global todo list shared across all OpenCode sessions. Only use these tools when the user explicitly asks " +
  "(e.g. 'pick up #12', 'add a todo', 'show todos'). Exception: when you finish work on a todo you claimed, move it " +
  "to 'review'. You can never mark a todo done; only the user does that."

/** Session timestamps may arrive as epoch ms, ISO strings or Effect DateTime objects. */
function millis(value: unknown): number | undefined {
  if (typeof value === "number") return value
  if (typeof value === "string") return Date.parse(value) || undefined
  if (value && typeof value === "object" && "epochMillis" in value) return Number(value.epochMillis)
  return undefined
}

/** Plain-text rendering for tool output. */
function format(todo: Todo) {
  const labels = todo.labels.length ? `  [${todo.labels.join(", ")}]` : ""
  const lines = [`#${todo.id} ${ICON[todo.status]} ${todo.status}  ${todo.title}${labels}`]
  if (todo.claim) {
    const who = todo.claim.sessionTitle ? `"${todo.claim.sessionTitle}" (${todo.claim.sessionID})` : todo.claim.sessionID
    lines.push(`   claimed by ${who} · ${ago(todo.claim.claimedAt)} ago · active ${ago(todo.claim.lastActiveAt)} ago`)
  }
  if (todo.blockedReason) lines.push(`   blocked: ${todo.blockedReason}`)
  if (todo.doneAt) lines.push(`   done ${new Date(todo.doneAt).toISOString().slice(0, 16).replace("T", " ")}`)
  if (todo.notes) lines.push(...todo.notes.split("\n").map((line) => `   | ${line}`))
  return lines.join("\n")
}

/** RPC output must be strict JSON: optional keys holding `undefined` are rejected. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

const idInput = (description: string) => ({
  type: "object",
  properties: { id: { type: "number" }, force: { type: "boolean", description } },
  required: ["id"],
  additionalProperties: false,
})

export default Plugin.define({
  id: "global-todos",
  async setup(ctx) {
    const store = new TodoStore()

    // Claims store the session title at claim time; refresh it (and activity) from the live session.
    const sessions = new Map<string, { at: number; title?: string; updated?: number }>()
    async function session(sessionID: string) {
      const cached = sessions.get(sessionID)
      if (cached && Date.now() - cached.at < SESSION_CACHE_MS) return cached
      const info = await ctx.session.get({ sessionID }).catch(() => undefined)
      const entry = { at: Date.now(), title: info?.title, updated: millis(info?.time?.updated) }
      sessions.set(sessionID, entry)
      return entry
    }

    function enrich(todos: Todo[]) {
      return Promise.all(
        todos.map(async (todo) => {
          if (!todo.claim) return todo
          const info = await session(todo.claim.sessionID)
          return {
            ...todo,
            claim: {
              ...todo.claim,
              sessionTitle: info.title ?? todo.claim.sessionTitle,
              lastActiveAt: Math.max(todo.claim.lastActiveAt, info.updated ?? 0),
            },
          }
        }),
      )
    }

    // --- change notification -------------------------------------------------

    let version = store.dataVersion()
    function emitChanged() {
      void registration.events.emit("changed", {}).catch(() => {})
    }
    /** Call after every local write. */
    function changed() {
      version = store.dataVersion()
      emitChanged()
    }

    // --- RPC (TUI) -------------------------------------------------------------

    type ErrorFactory = (type: "failed", message: string, data: { reason: string }) => never
    function mutate(context: { error: unknown }, run: () => Todo) {
      try {
        const todo = run()
        changed()
        return plain({ todo })
      } catch (error) {
        if (!(error instanceof TodoError)) throw error
        return (context.error as ErrorFactory)("failed", error.message, { reason: error.message })
      }
    }

    const registration = await ctx.rpc.register(Todos, {
      list: async () => plain({ todos: await enrich(store.list()) }),
      add: async (input, context) => mutate(context, () => store.add(input as Parameters<TodoStore["add"]>[0])),
      update: async (input, context) => {
        const { id, ...rest } = input as { id: number } & UpdateInput
        return mutate(context, () => store.update(id, rest))
      },
      release: async (input, context) => mutate(context, () => store.release((input as { id: number }).id)),
      markDone: async (input, context) => mutate(context, () => store.markDone((input as { id: number }).id)),
      reopen: async (input, context) => mutate(context, () => store.reopen((input as { id: number }).id)),
    })

    const timer = setInterval(() => {
      const next = store.dataVersion()
      if (next === version) return
      version = next
      emitChanged()
    }, POLL_MS)

    // --- agent tools -----------------------------------------------------------

    /** Runs a write for a tool call; TodoError becomes a plain error the model can read. */
    function write(label: string, run: () => Todo) {
      try {
        const todo = run()
        changed()
        return { content: `${label}\n${format(todo)}` }
      } catch (error) {
        throw error instanceof TodoError ? new Error(error.message) : error
      }
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "todo_list",
        description:
          `${RULES}\n\nList todos. By default returns everything except done. ` +
          "To list finished work pass status: ['done'] and sinceDays (e.g. 7).",
        input: {
          type: "object",
          properties: {
            status: { type: "array", items: { type: "string", enum: ALL_STATUSES } },
            labels: { type: "array", items: { type: "string" }, description: "Match todos having any of these labels" },
            sinceDays: { type: "number", description: "Only todos finished/updated in the last N days" },
          },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const todos = await enrich(store.list(input as ListFilter))
          return { content: todos.length ? todos.map(format).join("\n") : "No matching todos." }
        },
      })

      editor.add({
        name: "todo_add",
        description: `${RULES}\n\nAdd a new open todo.`,
        input: {
          type: "object",
          properties: {
            title: { type: "string" },
            notes: { type: "string", description: "Optional context" },
            labels: { type: "array", items: { type: "string" } },
          },
          required: ["title"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => write("Added", () => store.add(input as Parameters<TodoStore["add"]>[0])),
      })

      editor.add({
        name: "todo_claim",
        description:
          `${RULES}\n\nClaim a todo for the current session and set it to in_progress. ` +
          "Fails when another session holds it unless force is true.",
        input: idInput("Take over another session's claim. Only when the user says so."),
        options: { codemode: false },
        execute: async (input, context) => {
          const { id, force } = input as { id: number; force?: boolean }
          const info = await ctx.session.get({ sessionID: context.sessionID }).catch(() => undefined)
          return write("Claimed", () =>
            store.claim(id, {
              sessionID: context.sessionID,
              sessionTitle: info?.title,
              directory: info?.location?.directory ?? ctx.location.directory,
              force,
            }),
          )
        },
      })

      editor.add({
        name: "todo_update",
        description:
          `${RULES}\n\nUpdate a todo's title, notes, labels or status. Allowed statuses: open (also clears the claim), ` +
          "blocked (requires blockedReason; use for blocked or parked work), in_progress (only if already claimed), " +
          "review (work finished, waiting for the user to confirm). 'done' is not allowed.",
        input: {
          type: "object",
          properties: {
            id: { type: "number" },
            title: { type: "string" },
            notes: { type: "string", description: "Replaces notes; empty string clears them" },
            labels: { type: "array", items: { type: "string" }, description: "Replaces labels" },
            status: { type: "string", enum: ["open", "blocked", "in_progress", "review"] },
            blockedReason: { type: "string" },
          },
          required: ["id"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          const { id, ...rest } = input as { id: number } & UpdateInput
          return write("Updated", () => store.update(id, rest, { sessionID: context.sessionID }))
        },
      })

      editor.add({
        name: "todo_release",
        description: `${RULES}\n\nRelease the claim on a todo and put it back to open.`,
        input: idInput("Release another session's claim. Only when the user says so."),
        options: { codemode: false },
        execute: async (input, context) => {
          const { id, force } = input as { id: number; force?: boolean }
          return write("Released", () => store.release(id, { sessionID: context.sessionID, force }))
        },
      })
    })

    return async () => {
      clearInterval(timer)
      await registration.dispose()
      store.close()
    }
  },
})
