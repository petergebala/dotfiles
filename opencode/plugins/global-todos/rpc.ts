/**
 * Shared types and the RPC contract between the server part (index.ts, owns the
 * DB) and the TUI part (tui.tsx). Schemas are JSON Schema; outputs must be strict
 * JSON — never return keys holding `undefined`.
 */
import { Rpc } from "@opencode/plugin/rpc"

/**
 * open        waiting to be picked up
 * blocked     blocked or parked (has blockedReason)
 * in_progress claimed by a session
 * review      agent finished, waiting for the user to confirm
 * done        confirmed by the user (hidden in the TUI)
 */
export type Status = "open" | "blocked" | "in_progress" | "review" | "done"

export interface Claim {
  sessionID: string
  sessionTitle?: string
  directory?: string
  claimedAt: number
  /** Latest activity of the claiming session (tool calls or session updates). */
  lastActiveAt: number
}

export interface Todo {
  /** Global, auto-increment, never reused; shown as `#id`. */
  id: number
  title: string
  notes?: string
  labels: string[]
  status: Status
  blockedReason?: string
  claim?: Claim
  createdAt: number
  updatedAt: number
  doneAt?: number
}

const empty = { type: "object", additionalProperties: false } as const
const byID = { type: "object", properties: { id: { type: "number" } }, required: ["id"], additionalProperties: false } as const
const todoOutput = { type: "object", properties: { todo: { type: "object" } }, required: ["todo"] } as const
const errors = {
  failed: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
} as const

export const Todos = Rpc.define({
  id: "global-todos",
  methods: {
    /** Every todo except `done`, with claims enriched from live session info. */
    list: {
      input: empty,
      output: { type: "object", properties: { todos: { type: "array" } }, required: ["todos"] },
    },
    add: {
      input: {
        type: "object",
        properties: {
          title: { type: "string" },
          notes: { type: "string" },
          labels: { type: "array", items: { type: "string" } },
        },
        required: ["title"],
        additionalProperties: false,
      },
      output: todoOutput,
      errors,
    },
    update: {
      input: {
        type: "object",
        properties: {
          id: { type: "number" },
          title: { type: "string" },
          notes: { type: "string" },
          labels: { type: "array", items: { type: "string" } },
          status: { type: "string", enum: ["open", "blocked", "in_progress", "review"] },
          blockedReason: { type: "string" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      output: todoOutput,
      errors,
    },
    release: { input: byID, output: todoOutput, errors },
    /** The only way to reach `done`; called from the TUI, never exposed as an agent tool. */
    markDone: { input: byID, output: todoOutput, errors },
    reopen: { input: byID, output: todoOutput, errors },
  },
  events: {
    /** Something changed (this process or an external writer); clients should re-list. */
    changed: { schema: empty },
  },
})
