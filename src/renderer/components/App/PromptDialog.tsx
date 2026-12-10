import { useState, useRef, useEffect } from 'react'
import { useAnimatedMount } from '../../hooks/useAnimatedMount'
import styles from './PromptDialog.module.css'

export interface PromptOptions {
  title: string
  defaultValue?: string
  onSubmit: (value: string, confirmed?: boolean) => void
  confirmationLabel?: string
  dismissOnOutside?: boolean
  resetKey?: object
  onCancel: () => void
                                                      
  secret?: boolean
                                          
  body?: string
                                      
  okLabel?: string
                                                                           
  hideInput?: boolean
}

interface PromptDialogProps {
  show: boolean
  options: PromptOptions
}

export function PromptDialog({ show, options }: PromptDialogProps) {
  const { mounted, exiting } = useAnimatedMount(show, 200)
  const [value, setValue] = useState(options.defaultValue || '')
  const [confirmed, setConfirmed] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setValue(show ? options.defaultValue || '' : '')
    setConfirmed(false)
    if (show && !options.hideInput) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [show, options.defaultValue, options.hideInput, options.resetKey, mounted])

  const handleSubmit = () => {
    if (!show) return
    if (options.confirmationLabel) options.onSubmit(value, confirmed)
    else options.onSubmit(value)
  }

  const handleCancel = () => {
    if (show) options.onCancel()
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.target === e.currentTarget || e.target === inputRef.current)) {
      e.preventDefault()
      handleSubmit()
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      handleCancel()
    }
  }

  if (!mounted) return null

  return (
    <div
      className={`${styles.overlay} ${exiting ? styles.overlayExit : ''}`}
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (options.dismissOnOutside === false) e.preventDefault()
        else handleCancel()
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          handleSubmit()
        }}
        className={`${styles.dialog} ${exiting ? styles.dialogExit : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={options.title}
        onKeyDown={handleKeyDown}
      >
        <div className={styles.title}>{options.title}</div>
        {options.body && <div className={styles.body}>{options.body}</div>}
        {!options.hideInput && (
          <input
            ref={inputRef}
            className={styles.input}
            type={options.secret ? 'password' : 'text'}
            autoComplete={options.secret ? 'off' : undefined}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            autoFocus
          />
        )}
        {options.confirmationLabel && (
          <label className={styles.confirmation}>
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            {options.confirmationLabel}
          </label>
        )}
        <div className={styles.buttons}>
          <button type="button" className={styles.cancelBtn} onClick={handleCancel}>Cancel</button>
          <button type="submit" className={styles.okBtn} autoFocus={options.hideInput}>{options.okLabel ?? 'OK'}</button>
        </div>
      </form>
    </div>
  )
}
