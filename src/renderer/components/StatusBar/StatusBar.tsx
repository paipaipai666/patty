import { useSessionStore } from '../../store/sessionStore'
import { SHELL_LABELS } from '../../../shared/settingsTypes'
import { sessionShell } from '../../utils/sessionPresentation'
import styles from './StatusBar.module.css'

function formatCwd(cwd: string): string {
  if (!cwd) return '~'
  const match = cwd.match(/^([A-Z]:\\Users\\[^\\]+)/i)
  if (match && cwd.startsWith(match[1])) {
    return '~' + cwd.slice(match[1].length).replace(/\\/g, '/')
  }
  return cwd
}

interface StatusBarProps {
  metricsOpen?: boolean
  onToggleMetrics?: () => void
  sshMonitorOpen?: boolean
  onToggleSshMonitor?: () => void
}

export function StatusBar({ metricsOpen = false, onToggleMetrics, sshMonitorOpen = false, onToggleSshMonitor }: StatusBarProps) {
  const activeSession = useSessionStore((s) =>
    s.sessions.find((x) => x.id === s.activeSessionId) ?? null
  )

  const metricsButton = (
    <button
      className={`${styles.item} ${styles.toggleBtn} ${metricsOpen ? styles.active : ''}`}
      onClick={onToggleMetrics}
      aria-pressed={metricsOpen}
    >
      Metrics
    </button>
  )

  const sshMonitorButton = activeSession?.shell === 'ssh' && onToggleSshMonitor ? (
    <button
      className={`${styles.item} ${styles.toggleBtn} ${sshMonitorOpen ? styles.active : ''}`}
      onClick={onToggleSshMonitor}
      aria-pressed={sshMonitorOpen}
    >
      Monitor
    </button>
  ) : null

  if (!activeSession) {
    return (
      <div className={styles.statusbar}>
        <span className={styles.item}>No active session</span>
        <span className={styles.spacer} />
        {sshMonitorButton}
        {metricsButton}
      </div>
    )
  }

  return (
    <div className={styles.statusbar} role="status" aria-live="polite">
      <span key={activeSession.id} className={styles.swap}>
        <span className={styles.item}>
          <span
            className={styles.dot}
            style={{
              backgroundColor: `var(--color-${activeSession.color})`
            }}
            aria-label={activeSession.color}
          />
          <span className={styles.sessionName} title={activeSession.title}>{activeSession.title}</span>
        </span>
        <span className={styles.separator}>│</span>
        <span className={styles.item}>{SHELL_LABELS[sessionShell(activeSession)] || activeSession.shell}</span>
        <span className={styles.separator}>│</span>
        <span className={`${styles.item} ${styles.cwd}`} title={activeSession.cwd}>
          {activeSession.shell === 'ssh' && activeSession.ssh
            ? activeSession.ssh.user
              ? `${activeSession.ssh.user}@${activeSession.ssh.host}`
              : activeSession.ssh.host
            : formatCwd(activeSession.cwd)}
        </span>
        {activeSession.pid > 0 && (
          <>
            <span className={`${styles.separator} ${styles.pidSeparator}`}>│</span>
            <span className={`${styles.item} ${styles.pid}`}>PID {activeSession.pid}</span>
          </>
        )}
      </span>
      <span className={styles.spacer} />
      {sshMonitorButton}
      {metricsButton}
    </div>
  )
}
