import { useState, useMemo, useRef, useEffect } from 'react'
import { useSessionStore, type TerminalSession } from '../../store/sessionStore'
import { useWorkspaceStore, getFocusedSessionId } from '../../store/workspaceStore'
import styles from './CommandBar.module.css'


const HISTORY_KEY = 'patty-cmd-history'
const HISTORY_LIMIT = 200

function loadHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function pushHistory(cmd: string) {
  const history = loadHistory()

  if (history[history.length - 1] !== cmd) {
    history.push(cmd)
  }
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(-HISTORY_LIMIT)))
  } catch {

  }
}

interface CommandDraft {
  value: string
  histIdx: number | null
  draft: string
}

const emptyDraft: CommandDraft = { value: '', histIdx: null, draft: '' }

function draftKey({ id, ssh }: TerminalSession) {
  return JSON.stringify([id, ssh?.host, ssh?.user, ssh?.port, ssh?.identityFile])
}

export function CommandBar({ onClose }: { onClose?: () => void } = {}) {
  const sessionId = useWorkspaceStore(() => getFocusedSessionId())
  const sessions = useSessionStore(state => state.sessions)
  const session = sessions.find(item => item.id === sessionId && item.shell === 'ssh')
  const key = session ? draftKey(session) : null
  const [drafts, setDrafts] = useState(() => new Map<string, CommandDraft>())
  const composing = useRef<string | null>(null)
  useEffect(() => {
    composing.current = null
  }, [key])
  useEffect(() => {
    setDrafts(previous => {
      if (!previous.size) return previous
      const live = new Set(sessions.filter(item => item.shell === 'ssh').map(draftKey))
      const kept = new Map([...previous].filter(([key]) => live.has(key)))
      return kept.size === previous.size ? previous : kept
    })
  }, [sessions])

  const { value, histIdx, draft } = (key && drafts.get(key)) || emptyDraft
  const update = (patch: Partial<CommandDraft>) => {
    if (!key) return
    setDrafts(previous => {
      const next = new Map(previous)
      next.set(key, { ...(previous.get(key) ?? emptyDraft), ...patch })
      return next
    })
  }

  const ghost = useMemo(() => {
    if (!value || histIdx !== null) return ''
    const history = loadHistory()
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].startsWith(value) && history[i] !== value) {
        return history[i].slice(value.length)
      }
    }
    return ''
  }, [value, histIdx, key])

  if (!session || !key) return null

  const send = () => {
    if (composing.current === key || getFocusedSessionId() !== session.id) return
    const live = useSessionStore.getState().sessions.find(item => item.id === session.id)
    if (!live?.pid || live.shell !== 'ssh' || !live.ssh || draftKey(live) !== key) return
    const cmd = value.replace(/[\r\n]+/g, ' ').trim()
    if (!cmd) return

    window.terminalAPI.write(session.id, cmd + '\r')
    useSessionStore.getState().markAgentRead(session.id)
    pushHistory(cmd)
    update(emptyDraft)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (composing.current === key || e.nativeEvent.isComposing) return
    const history = loadHistory()
    if (e.key === 'Enter') {
      e.preventDefault()
      send()
      return
    }
    if (e.key === 'Tab') {
      if (ghost) {
        e.preventDefault()
        update({ value: value + ghost })
      }
      return
    }
    if (e.key === 'ArrowRight' && ghost && e.currentTarget.selectionStart === value.length) {
      e.preventDefault()
      update({ value: value + ghost })
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (history.length === 0) return
      if (histIdx === null) {
        const next = history.length - 1
        update({ draft: value, histIdx: next, value: history[next] })
      } else if (histIdx > 0) {
        update({ histIdx: histIdx - 1, value: history[histIdx - 1] })
      }
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (histIdx === null) return
      if (histIdx < history.length - 1) {
        update({ histIdx: histIdx + 1, value: history[histIdx + 1] })
      } else {
        update({ histIdx: null, value: draft })
      }
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.currentTarget.blur()
      onClose?.()
    }
  }

  const target = session.ssh?.user ? `${session.ssh.user}@${session.ssh.host}` : session.ssh?.host ?? 'SSH'

  return (
    <div className={styles.bar}>
      <span className={styles.prompt}>&gt;_</span>
      <div className={styles.inputWrap}>
        <input
          key={key}
          type="text"
          className={styles.input}
          value={value}
          placeholder={`Type a command, Enter to send to ${target}`}
          aria-label="SSH command input"
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => update({ value: e.target.value, histIdx: null })}
          onCompositionStart={() => { composing.current = key }}
          onCompositionEnd={() => { composing.current = null }}
          onKeyDown={handleKeyDown}
        />
        {ghost && (
          <div className={styles.ghost} aria-hidden="true">
            <span className={styles.ghostTyped}>{value}</span>
            <span className={styles.ghostSuffix}>{ghost}</span>
          </div>
        )}
      </div>
      <button type="button" className={styles.sendBtn} disabled={!session.pid} onClick={send} aria-label="Send command" title={session.pid ? 'Send command' : 'Waiting for SSH connection'}>
        <svg width="12" height="12" viewBox="0 0 12 12">
          <path d="M1 6H11M7 2L11 6L7 10" stroke="currentColor" fill="none" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
    </div>
  )
}
