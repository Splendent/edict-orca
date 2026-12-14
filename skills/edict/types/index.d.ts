export type Brief = { runId: string; line: string; question: string | null; open: { id: string; title: string; status: string }[] }

declare module 'claude-code' {
  interface PluginState {
    'edict': { target: Shaped<string | null>; brief: Shaped<Brief | null>; expanded: Shaped<'question' | 'open' | null> }
  }
}
