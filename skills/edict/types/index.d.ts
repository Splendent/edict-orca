export type Brief = {
  requestCount?: number
  questionLines?: string[]
  questionPage?: number; questionPages?: number
  runId: string; line: string; state: string; root: string; eunuch: string
  question: string | null; questionAge: string | null; questionFile?: string | null; questionLabel?: string | null; questionSummary?: string
  open: { id: string; title: string; status: string; reviewStep?: string }[]
  owner?: boolean; at?: string; error?: string | null
}

declare module 'claude-code' {
  interface PluginState {
    'edict': { target: Shaped<string | null>; brief: Shaped<Brief | null>; expanded: Shaped<'question' | 'open' | null> }
  }
}
