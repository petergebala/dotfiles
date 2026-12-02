import type { Status } from "./rpc.ts"

/** Display order: things needing attention first; `done` is never shown in the TUI. */
export const ACTIVE_STATUSES: Status[] = ["review", "in_progress", "open", "blocked"]

export const ALL_STATUSES: Status[] = ["open", "blocked", "in_progress", "review", "done"]

export const ICON: Record<Status, string> = {
  open: "⚪",
  blocked: "⛔",
  in_progress: "🔵",
  review: "🟡",
  done: "✅",
}

export const STATUS_LABEL: Record<Status, string> = {
  open: "Open",
  blocked: "Blocked / parked",
  in_progress: "In progress",
  review: "Review",
  done: "Done",
}

/** A claim whose session has been inactive this long is flagged as stale (never auto-released). */
export const STALE_MS = 24 * 60 * 60 * 1000

/** Compact relative age: `5m`, `3h`, `2d`. */
export function ago(at: number, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - at) / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.round(hours / 24)}d`
}
