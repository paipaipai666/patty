import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TurnNavigation } from '../TurnNavigation'
import { useWorkspaceStore } from '../../../store/workspaceStore'
import { useSessionStore } from '../../../store/sessionStore'
import type { SessionHistorySnapshot, SessionHistoryTurnDetail } from '../../../../shared/sessionHistoryTypes'

vi.mock('../../../store/dirtyScheduler', () => ({ markDirty: vi.fn() }))

let root: ReturnType<typeof createRoot>
let container: HTMLDivElement

function session(aiType: 'claude' | 'codex') {
	return {
		id: 'focused-terminal',
		title: 'Agent',
		color: 'blue' as const,
		cwd: 'D:\\work',
		shell: 'powershell' as const,
		pid: 1,
		createdAt: 1,
		collectionId: null,
		aiType
	}
}

function snapshot(): SessionHistorySnapshot {
	return {
		source: 'claude',
		conversationId: 'conversation-1',
		turns: [
			{ entryId: 'turn-1', ordinal: 1, preview: 'First prompt', createdAt: '2026-11-01T10:00:00Z' },
			{ entryId: 'turn-2', ordinal: 2, preview: 'Second prompt', createdAt: '2026-11-01T10:01:00Z' }
		],
		truncated: false
	}
}

function detail(): SessionHistoryTurnDetail {
	return {
		entryId: 'turn-2',
		ordinal: 2,
		createdAt: '2026-11-01T10:01:00Z',
		messages: [
			{ role: 'user', kind: 'text', text: 'Second prompt' },
			{ role: 'assistant', kind: 'text', text: 'Second answer' }
		]
	}
}

function NavigationHarness() {
	const [open, setOpen] = useState(false)
	return <TurnNavigation open={open} onOpenChange={setOpen} blocked={false} />
}

function element<T extends HTMLElement>(selector: string): T {
	const found = document.querySelector<T>(selector)
	if (!found) throw new Error(`Missing ${selector}`)
	return found
}

beforeEach(() => {
	globalThis.IS_REACT_ACT_ENVIRONMENT = true
	useSessionStore.setState({ sessions: [session('claude')], activeSessionId: 'focused-terminal' })
	useWorkspaceStore.getState().loadFromPersisted([{ id: 'workspace', name: 'Workspace', collectionId: null, focusedPaneId: 'focused-pane', paneTree: { id: 'focused-pane', type: 'leaf', sessionId: 'focused-terminal' } }], 'workspace')
	;(window as unknown as { terminalAPI: Record<string, unknown> }).terminalAPI = {
		sessionHistorySnapshot: vi.fn(async () => snapshot()),
		sessionHistoryTurn: vi.fn(async () => detail())
	}
	container = document.createElement('div')
	document.body.appendChild(container)
	root = createRoot(container)
})

afterEach(() => {
	act(() => root.unmount())
	container.remove()
})

describe('local session history navigation', () => {
	it('shows a read-only turn rail for Claude Code sessions', async () => {
		await act(async () => root.render(<TurnNavigation open={false} onOpenChange={() => {}} blocked={false} />))
		await act(async () => {})
		expect(document.querySelector('[data-session-history-rail]')).not.toBeNull()
		expect(document.querySelector('[data-turn-rail]')).toBeNull()
		expect(document.querySelector('[data-history-entry-id="turn-2"]')).not.toBeNull()
		expect(document.body.textContent).not.toContain('compatible OMP')
	})

	it('loads and renders the selected turn without touching the terminal', async () => {
		await act(async () => root.render(<NavigationHarness />))
		await act(async () => {})
		await act(async () => element<HTMLElement>('[data-history-entry-id="turn-2"]').click())
		await act(async () => {})
		expect((window as unknown as { terminalAPI: { sessionHistoryTurn: ReturnType<typeof vi.fn> } }).terminalAPI.sessionHistoryTurn).toHaveBeenCalledWith('focused-terminal', 'turn-2')
		expect(element('[aria-label="Conversation turn preview"]').textContent).toContain('Second answer')
	})

	it('explains when no local transcript can be found', async () => {
		;(window as unknown as { terminalAPI: Record<string, unknown> }).terminalAPI.sessionHistorySnapshot = vi.fn(async () => { throw new Error('No local session file was found for this conversation.') })
		await act(async () => root.render(<TurnNavigation open onOpenChange={() => {}} blocked={false} />))
		await act(async () => {})
		expect(element('[aria-label="Conversation turn preview"]').textContent).toContain('No local session history')
		expect(document.querySelector('[data-history-entry-id]')).toBeNull()
	})
})
