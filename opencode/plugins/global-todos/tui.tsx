/** @jsxImportSource @opentui/solid */
/**
 * TUI part: sidebar list (`sidebar.content` slot) plus `/todo`, `/todo-edit` and
 * `/todo-add` commands. Holds no data of its own; everything goes through the
 * server RPC (rpc.ts) and is re-fetched on `changed` events.
 */
import { Plugin } from "@opencode/plugin/tui"
import { TextAttributes, type Renderable, type TextareaRenderable } from "@opentui/core"
import { For, Show, createMemo, createSignal } from "solid-js"
import { Todos, type Status, type Todo } from "./rpc.ts"
import { ACTIVE_STATUSES, ICON, STALE_MS, STATUS_LABEL, ago } from "./shared.ts"

const MAX_ITEMS = 10
/** Fallback refresh, also keeps relative ages ("5m") current. */
const TICK_MS = 60_000

/** Non-done todos in display order, newest first within a status. */
function sorted(todos: readonly Todo[]) {
  return todos
    .filter((todo) => todo.status !== "done")
    .toSorted(
      (a, b) => ACTIVE_STATUSES.indexOf(a.status) - ACTIVE_STATUSES.indexOf(b.status) || b.updatedAt - a.updatedAt,
    )
}

/**
 * Cuts text at the end so it fits `cells` terminal columns. OpenTUI's own
 * `truncate` cuts in the middle, hence this. `cells <= 0` (not measured yet)
 * returns the text unchanged.
 */
function fit(text: string, cells: number) {
  if (cells <= 0 || Bun.stringWidth(text) <= cells) return text
  let out = ""
  for (const char of text) {
    if (Bun.stringWidth(out + char) + 1 > cells) break
    out += char
  }
  return `${out}…`
}

function shortSession(sessionID: string) {
  return `ses_${sessionID.slice(-5)}`
}

function message(error: unknown) {
  if (error && typeof error === "object" && "message" in error) return String(error.message)
  return String(error)
}

export default Plugin.define({
  id: "global-todos.tui",
  setup(context) {
    const api = context.client.rpc(Todos)
    // Memory storage survives plugin hot reloads; `expanded` = notes open per todo id.
    const [state, update] = context.storage.memory("global-todos", {
      initial: { todos: [] as Todo[], expanded: {} as Record<number, boolean>, now: Date.now() },
    })

    // --- data ------------------------------------------------------------------

    async function refresh() {
      try {
        const result = (await api.list({})) as { todos: Todo[] }
        update((draft) => {
          draft.todos = result.todos
          draft.now = Date.now()
        })
      } catch {
        // Server part not ready yet; the next event or tick retries.
      }
    }

    let pending: ReturnType<typeof setTimeout> | undefined
    function scheduleRefresh() {
      if (pending) clearTimeout(pending)
      pending = setTimeout(() => {
        pending = undefined
        void refresh()
      }, 100)
    }

    const unsubscribe = api.events.on("changed", scheduleRefresh)
    const tick = setInterval(() => void refresh(), TICK_MS)
    void refresh()

    // --- sidebar ---------------------------------------------------------------

    const theme = () => context.theme
    const accent = () => theme().hue.accent[500]

    /** One todo: `#id icon [labels] title…`, then claim/blocked line and collapsible notes. */
    function Item(props: { todo: Todo; sessionID: string; width: number }) {
      const todo = () => props.todo
      const mine = () => todo().claim?.sessionID === props.sessionID
      const expanded = () => state.expanded[todo().id] === true
      const stale = () => {
        const claim = todo().claim
        return claim && todo().status === "in_progress" && state.now - claim.lastActiveAt > STALE_MS
      }
      const toggle = () =>
        update((draft) => {
          draft.expanded[todo().id] = !draft.expanded[todo().id]
        })
      const openSession = () => {
        const claim = todo().claim
        if (claim && !mine()) context.ui.router.navigate({ type: "session", sessionID: claim.sessionID })
      }

      const labels = () => (todo().labels.length ? `[${todo().labels.join(", ")}] ` : "")
      const who = () => {
        const claim = todo().claim
        if (!claim) return ""
        if (mine()) return "this session"
        return `${claim.sessionTitle ? `"${claim.sessionTitle}" · ` : ""}${shortSession(claim.sessionID)}`
      }
      const age = () => {
        const claim = todo().claim
        if (!claim) return ""
        return stale() ? `stale ${ago(claim.lastActiveAt, state.now)}` : ago(claim.claimedAt, state.now)
      }

      const prefix = () => `#${todo().id} ${ICON[todo().status]} ${labels()}`
      const title = () => fit(todo().title, props.width - Bun.stringWidth(prefix()))
      const whoFitted = () => fit(who(), props.width - Bun.stringWidth(`   ↳  · ${age()}`))

      return (
        <box flexDirection="column">
          <text wrapMode="none">
            <span style={{ fg: mine() ? accent() : theme().text.muted, attributes: mine() ? TextAttributes.BOLD : 0 }}>
              {`#${todo().id}`}
            </span>
            <span>{` ${ICON[todo().status]} `}</span>
            <span style={{ fg: theme().text.faint }}>{labels()}</span>
            <span style={{ fg: theme().text.base, attributes: mine() ? TextAttributes.BOLD : 0 }}>{title()}</span>
          </text>

          <Show when={todo().claim && todo().status !== "blocked"}>
            <box onMouseUp={openSession}>
              <text fg={theme().text.muted} wrapMode="none">
                <span>{"   ↳ "}</span>
                <span style={{ fg: accent() }}>{whoFitted()}</span>
                <span>{" · "}</span>
                <span style={{ fg: stale() ? theme().text.feedback.warning.base : theme().text.muted }}>{age()}</span>
              </text>
            </box>
          </Show>

          <Show when={todo().status === "blocked" && todo().blockedReason}>
            <text fg={theme().text.feedback.error.base} wrapMode="none">
              {fit(`   ↳ ${todo().blockedReason}`, props.width)}
            </text>
          </Show>

          <Show when={todo().notes}>
            <box onMouseUp={toggle}>
              <text fg={theme().text.muted}>{`   ${expanded() ? "▾" : "▸"} notes`}</text>
            </box>
            <Show when={expanded()}>
              <box paddingLeft={5}>
                <text fg={theme().text.base}>{todo().notes}</text>
              </box>
            </Show>
          </Show>
        </box>
      )
    }

    /** Header with counts and up to MAX_ITEMS todos. Tracks its own width for `fit`. */
    function Sidebar(props: { sessionID: string }) {
      const visible = createMemo(() => sorted(state.todos))
      const shown = createMemo(() => visible().slice(0, MAX_ITEMS))
      const counts = createMemo(() => {
        const count = (status: Status) => visible().filter((todo) => todo.status === status).length
        return [
          { n: count("review"), label: "review", fg: theme().text.feedback.warning.base },
          { n: count("in_progress"), label: "active", fg: theme().text.feedback.info.base },
          { n: count("open"), label: "open", fg: theme().text.base },
          { n: count("blocked"), label: "blocked", fg: theme().text.feedback.error.base },
        ].filter((entry) => entry.n > 0)
      })

      const [width, setWidth] = createSignal(0)

      return (
        <box
          flexDirection="column"
          ref={(element: Renderable) => queueMicrotask(() => setWidth(element.width))}
          onSizeChange={function (this: Renderable) {
            setWidth(this.width)
          }}
        >
          <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
            Todos
          </text>
          <Show
            when={visible().length > 0}
            fallback={<text fg={theme().text.muted}>Nothing open · /todo-add</text>}
          >
            <box flexDirection="row">
              <For each={counts()}>
                {(entry, index) => (
                  <text fg={theme().text.muted}>
                    <span>{index() > 0 ? " · " : ""}</span>
                    <span style={{ fg: entry.fg, attributes: TextAttributes.BOLD }}>{String(entry.n)}</span>
                    <span>{` ${entry.label}`}</span>
                  </text>
                )}
              </For>
            </box>
            <For each={shown()}>{(todo) => <Item todo={todo} sessionID={props.sessionID} width={width()} />}</For>
            <Show when={visible().length > MAX_ITEMS}>
              <text fg={theme().text.muted}>{`… +${visible().length - MAX_ITEMS} more  (/todo)`}</text>
            </Show>
          </Show>
        </box>
      )
    }

    const disposeSlot = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <Sidebar sessionID={input.sessionID} />,
    })

    // --- dialogs & commands ----------------------------------------------------

    const toast = (text: string, variant: "success" | "error" | "info" = "info") =>
      context.ui.toast.show({ title: "Todos", message: text, variant })

    /** Runs an RPC write, toasts the outcome and refreshes. */
    async function run(label: string, action: () => Promise<unknown>) {
      try {
        await action()
        toast(label, "success")
        await refresh()
      } catch (error) {
        toast(message(error), "error")
      }
    }

    /**
     * Multi-line prompt (dialog.prompt is single-line). Resolves the text on
     * ctrl+s / alt+enter, `undefined` on esc.
     */
    function promptNotes(title: string, initial = ""): Promise<string | undefined> {
      return new Promise((resolve) => {
        let settled = false
        let editor: TextareaRenderable | undefined
        const finish = (value: string | undefined) => {
          if (settled) return
          settled = true
          resolve(value)
          context.ui.dialog.clear()
        }
        context.ui.dialog.show(
          () => (
            <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
              <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
                {title}
              </text>
              <textarea
                ref={(element: TextareaRenderable) => {
                  editor = element
                  setTimeout(() => element.focus(), 0)
                }}
                initialValue={initial}
                placeholder="Optional context…"
                height={10}
                textColor={theme().text.base}
                focusedTextColor={theme().text.base}
                backgroundColor={theme().background.raised.base}
                focusedBackgroundColor={theme().background.raised.high}
                keyBindings={[{ name: "s", ctrl: true, action: "submit" }]}
                onSubmit={() => finish(editor?.plainText ?? "")}
              />
              <text fg={theme().text.muted}>enter new line · ctrl+s / alt+enter save · esc cancel</text>
            </box>
          ),
          () => {
            if (settled) return
            settled = true
            resolve(undefined)
          },
        )
        context.ui.dialog.set({ size: "large" })
      })
    }

    function splitLabels(value: string) {
      return value
        .split(",")
        .map((label) => label.trim())
        .filter(Boolean)
    }

    async function addTodo() {
      const title = await context.ui.dialog.prompt({ title: "New todo", placeholder: "Title" })
      if (!title?.trim()) return
      const labels = await context.ui.dialog.prompt({
        title: "Labels",
        description: "Comma separated, optional",
        placeholder: "api, bug",
      })
      if (labels === undefined) return
      const notes = await promptNotes("Notes")
      if (notes === undefined) return
      await run("Todo added", () => api.add({ title: title.trim(), labels: splitLabels(labels), notes: notes.trim() || undefined }))
    }

    type Action =
      | "done"
      | "block"
      | "unblock"
      | "progress"
      | "release"
      | "session"
      | "notes"
      | "edit"
      | "title"
      | "labels"
      | "edit-notes"

    /** Action menu for one todo. "Mark done" lives only here: the agent can never finish a todo. */
    async function act(todo: Todo) {
      const options: { title: string; value: Action; description?: string }[] = [
        { title: "✅ Mark done", value: "done" },
      ]
      if (todo.status === "blocked") options.push({ title: "Unblock", value: "unblock", description: todo.blockedReason })
      else options.push({ title: "⛔ Block / park", value: "block" })
      if (todo.status === "review" && todo.claim) options.push({ title: "🔵 Back to in progress", value: "progress" })
      if (todo.claim) {
        options.push({ title: "Open claiming session", value: "session", description: todo.claim.sessionTitle })
        options.push({ title: "Release claim", value: "release" })
      }
      if (todo.notes) options.push({ title: "Show notes", value: "notes" })
      options.push(
        { title: "Edit (title, labels, notes)", value: "edit" },
        { title: "Edit title", value: "title" },
        { title: "Edit labels", value: "labels" },
        { title: "Edit notes", value: "edit-notes" },
      )

      const choice = await context.ui.dialog.select({ title: `#${todo.id} ${todo.title}`, options })
      switch (choice) {
        case "done": {
          const ok = await context.ui.dialog.confirm({
            title: "Mark done?",
            message: `#${todo.id} ${todo.title}`,
            label: { confirm: "Done", cancel: "Cancel" },
          })
          if (ok) await run(`#${todo.id} done`, () => api.markDone({ id: todo.id }))
          return
        }
        case "block": {
          const reason = await context.ui.dialog.prompt({ title: "Blocked / parked because…", placeholder: "Reason" })
          if (!reason?.trim()) return
          await run(`#${todo.id} blocked`, () => api.update({ id: todo.id, status: "blocked", blockedReason: reason.trim() }))
          return
        }
        case "unblock":
          await run(`#${todo.id} unblocked`, () =>
            api.update({ id: todo.id, status: todo.claim ? "in_progress" : "open" }),
          )
          return
        case "progress":
          await run(`#${todo.id} in progress`, () => api.update({ id: todo.id, status: "in_progress" }))
          return
        case "release":
          await run(`#${todo.id} released`, () => api.release({ id: todo.id }))
          return
        case "session":
          if (todo.claim) context.ui.router.navigate({ type: "session", sessionID: todo.claim.sessionID })
          return
        case "notes":
          await context.ui.dialog.alert({ title: `#${todo.id} notes`, message: todo.notes ?? "" })
          return
        case "edit":
          await editTodo(todo)
          return
        case "title": {
          const title = await context.ui.dialog.prompt({ title: "Title", value: todo.title })
          if (!title?.trim() || title.trim() === todo.title) return
          await run(`#${todo.id} updated`, () => api.update({ id: todo.id, title: title.trim() }))
          return
        }
        case "labels": {
          const labels = await context.ui.dialog.prompt({
            title: "Labels",
            description: "Comma separated",
            value: todo.labels.join(", "),
          })
          if (labels === undefined) return
          await run(`#${todo.id} updated`, () => api.update({ id: todo.id, labels: splitLabels(labels) }))
          return
        }
        case "edit-notes": {
          const notes = await promptNotes(`#${todo.id} notes`, todo.notes ?? "")
          if (notes === undefined) return
          await run(`#${todo.id} updated`, () => api.update({ id: todo.id, notes }))
          return
        }
      }
    }

    /** Title → labels → notes, pre-filled; saves once at the end, esc anywhere cancels. */
    async function editTodo(todo: Todo) {
      const title = await context.ui.dialog.prompt({ title: `#${todo.id} title`, value: todo.title })
      if (title === undefined) return
      const labels = await context.ui.dialog.prompt({
        title: `#${todo.id} labels`,
        description: "Comma separated",
        value: todo.labels.join(", "),
      })
      if (labels === undefined) return
      const notes = await promptNotes(`#${todo.id} notes`, todo.notes ?? "")
      if (notes === undefined) return
      await run(`#${todo.id} updated`, () =>
        api.update({ id: todo.id, title: title.trim() || todo.title, labels: splitLabels(labels), notes }),
      )
    }

    /** Resolves "#12" / "12" to an open todo, or asks the user to pick one. */
    async function resolveTodo(input: string | undefined, title: string) {
      await refresh()
      const todos = sorted(state.todos)
      const match = input?.trim().match(/^#?(\d+)$/)
      if (match) {
        const todo = todos.find((item) => item.id === Number(match[1]))
        if (!todo) toast(`No open todo #${match[1]}`, "error")
        return todo
      }
      if (!todos.length) {
        toast("Nothing open. Use /todo-add.")
        return
      }
      const id = await pick(todos, title)
      return todos.find((item) => item.id === id)
    }

    async function listTodos(input?: string) {
      const todo = await resolveTodo(input, "Todos")
      if (todo) await act(todo)
    }

    async function pick(todos: Todo[], title: string) {
      return context.ui.dialog.select({
        title,
        placeholder: "Search…",
        options: todos.map((todo) => ({
          title: `#${todo.id} ${ICON[todo.status]} ${todo.title}`,
          value: todo.id,
          category: STATUS_LABEL[todo.status],
          description: todo.labels.length ? `[${todo.labels.join(", ")}]` : undefined,
          footer: todo.claim?.sessionTitle ?? todo.blockedReason,
        })),
        actions: [{ bind: "ctrl+a", title: "Add", selection: "none", onTrigger: () => void addTodo() }],
      })
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "global-todos.list",
          title: "Todos: list",
          group: "Todos",
          palette: true,
          slash: { name: "todo", aliases: ["todos"], arguments: true },
          run: (input) => void listTodos(input),
        },
        {
          id: "global-todos.edit",
          title: "Todos: edit",
          group: "Todos",
          palette: true,
          slash: { name: "todo-edit", arguments: true },
          run: async (input) => {
            const todo = await resolveTodo(input, "Edit todo")
            if (todo) await editTodo(todo)
          },
        },
        {
          id: "global-todos.add",
          title: "Todos: add",
          group: "Todos",
          palette: true,
          slash: { name: "todo-add" },
          run: () => void addTodo(),
        },
      ],
    }))

    return () => {
      unsubscribe()
      clearInterval(tick)
      if (pending) clearTimeout(pending)
      disposeSlot()
    }
  },
})
