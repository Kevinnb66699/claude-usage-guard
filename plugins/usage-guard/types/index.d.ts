/** Shared by every session through `$.store` under the key `config`. */
export type Config = {
  /** The master switch: false and no session is ever asked. */
  enabled: boolean
  /** Ask before tool calls once weekly usage reaches this percentage. */
  threshold: number
  /** After the user lets a session go on, ask again only once usage has risen this many points. */
  step: number
  /** Sessions whose project root is one of these directories, or inside one, are never asked. */
  dirs: string[]
  /** Session ids that are never asked. */
  sessions: string[]
}

/** Weekly (all models) usage as Claude Code's own model responses report it; `$.store` key `usage`. */
export type Usage = {
  /** Percent of the weekly limit used, 0 to 100. */
  utilization: number
  /** When the week resets, in milliseconds since the epoch. */
  resetsAt: number
  /** When this was read, in milliseconds since the epoch. */
  at: number
}

/** A session the user let go on: not asked again below `until` until the week resets at `expires`. */
export type Release = { until: number; expires: number }

declare module 'claude-code' {
  interface PluginState {
    'usage-guard': { rev: number }
  }
}
