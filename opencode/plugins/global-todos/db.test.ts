import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { TodoStore } from "./db.ts"

let dir: string
let store: TodoStore

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "global-todos-"))
  store = new TodoStore(path.join(dir, "todos.db"))
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe("TodoStore", () => {
  test("add trims and dedupes labels, omits empty optionals", () => {
    const todo = store.add({ title: " Fix auth ", labels: ["api", " bug ", "api", ""] })
    expect(todo).toMatchObject({ id: 1, title: "Fix auth", labels: ["api", "bug"], status: "open" })
    expect("notes" in todo).toBe(false)
    expect("claim" in todo).toBe(false)
  })

  test("claim is exclusive unless forced", () => {
    const { id } = store.add({ title: "t" })
    expect(store.claim(id, { sessionID: "A", sessionTitle: "a" }).status).toBe("in_progress")
    expect(() => store.claim(id, { sessionID: "B" })).toThrow(/already claimed by "a" \(A\)/)
    expect(store.claim(id, { sessionID: "B", force: true }).claim?.sessionID).toBe("B")
  })

  test("other connections see writes via data_version", () => {
    const other = new TodoStore(path.join(dir, "todos.db"))
    const before = other.dataVersion()
    store.add({ title: "t" })
    expect(other.dataVersion()).not.toBe(before)
    other.close()
  })

  test("status rules", () => {
    const { id } = store.add({ title: "t" })
    expect(() => store.update(id, { status: "in_progress" })).toThrow(/Use claim/)
    expect(() => store.update(id, { status: "blocked" })).toThrow(/blockedReason/)
    expect(() => store.update(id, { status: "done" as never })).toThrow(/Only the user/)
    expect(store.update(id, { status: "blocked", blockedReason: "infra" }).blockedReason).toBe("infra")
  })

  test("setting open clears the claim", () => {
    const { id } = store.add({ title: "t" })
    store.claim(id, { sessionID: "A" })
    const todo = store.update(id, { status: "open" })
    expect(todo.status).toBe("open")
    expect(todo.claim).toBeUndefined()
  })

  test("release by another session needs force", () => {
    const { id } = store.add({ title: "t" })
    store.claim(id, { sessionID: "A" })
    expect(() => store.release(id, { sessionID: "B" })).toThrow(/another session/)
    expect(store.release(id, { sessionID: "B", force: true }).status).toBe("open")
  })

  test("done is hidden by default and listable by sinceDays", () => {
    const { id } = store.add({ title: "t", labels: ["Bug"] })
    store.markDone(id)
    expect(store.list()).toHaveLength(0)
    expect(store.list({ status: ["done"], sinceDays: 7 })).toHaveLength(1)
    expect(store.list({ status: ["done"], labels: ["bug"] })).toHaveLength(1)
    expect(() => store.update(id, { title: "x" })).toThrow(/reopen/)
    expect(store.reopen(id).status).toBe("open")
  })
})
