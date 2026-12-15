export interface SessionHistoryTurn {
  entryId: string
  ordinal: number
  preview: string
  createdAt: string | null
}

export interface SessionHistoryMessage {
  role: 'user' | 'assistant' | 'system'
  kind: 'text' | 'tool' | 'system'
  text: string
}

export interface SessionHistoryTurnDetail {
  revision: number
  entryId: string
  ordinal: number
  createdAt: string | null
  messages: SessionHistoryMessage[]
}

export interface SessionHistorySnapshot {
  revision: number
  source: string
  conversationId: string
  turns: SessionHistoryTurn[]
  truncated: boolean
}
