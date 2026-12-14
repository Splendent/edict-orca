export type EdictView = { at: string; runId: string | null; header: string[]; items: { id: string; title: string; status: string }[]; error: string | null }

declare module 'claude-code' {
  interface PluginState {
    'edict': { target: Shaped<string | null>; view: Shaped<EdictView | null> }
  }
}
