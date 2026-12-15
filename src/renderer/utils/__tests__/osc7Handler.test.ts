import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest'

import { registerOsc7Handler } from '../osc7Handler'

function createMockTerminal() {
  const innerDispose = vi.fn()
  const registerOscHandler = vi.fn().mockReturnValue({ dispose: innerDispose })
  return {
    parser: { registerOscHandler },
    _innerDispose: innerDispose
  } as any
}


   
describe('registerOsc7Handler', () => {
  let term: ReturnType<typeof createMockTerminal>
  let onCwd: Mock<(sessionId: string, cwd: string) => void>

  beforeEach(() => {
    term = createMockTerminal()
    onCwd = vi.fn<(sessionId: string, cwd: string) => void>()
  })

  function triggerOsc7(term: any, data: string) {
    const handler = term.parser.registerOscHandler.mock.calls[0][1]
    handler(data)
  }

  it('parses file://hostname/C:/Users/foo to C:\\Users\\foo', () => {
    registerOsc7Handler(term, 's1', onCwd)
    triggerOsc7(term, 'file://MY-PC/C:/Users/foo')
    expect(onCwd).toHaveBeenCalledWith('s1', 'C:\\Users\\foo')
  })

  it('decodes percent-encoded characters', () => {
    registerOsc7Handler(term, 's1', onCwd)
    triggerOsc7(term, 'file://MY-PC/C:/Program%20Files')
    expect(onCwd).toHaveBeenCalledWith('s1', 'C:\\Program Files')
  })

  it.each([
    ['file://MY-PC/C:\\work\\demo%20project', 'C:\\work\\demo%20project'],
    ['file://MY-PC/D:\\中文 空格\\%23%5C%25', 'D:\\中文 空格\\%23%5C%25'],
    ['file://MY-PC/\\\\server\\share\\a%20b', '\\\\server\\share\\a%20b'],
    ['file://localhost/D%3A%5Cdemo%2520project', 'D:\\demo%20project'],
    ['file://localhost/%5C%5Cserver%5Cshare%5Ca%20b', '\\\\server\\share\\a b']
  ])('preserves native Windows paths and decodes URI paths once for %s', (osc, cwd) => {
    registerOsc7Handler(term, 's1', onCwd)
    triggerOsc7(term, osc)
    expect(onCwd).toHaveBeenCalledWith('s1', cwd)
  })

  it('does not call onCwd for empty data', () => {
    registerOsc7Handler(term, 's1', onCwd)
    triggerOsc7(term, '')
    expect(onCwd).not.toHaveBeenCalled()
  })

  it('handles URL decoding errors gracefully', () => {
    registerOsc7Handler(term, 's1', onCwd)
    triggerOsc7(term, 'file://hostname/bad%2')
    expect(onCwd).toHaveBeenCalledWith('s1', 'bad%2')
  })

  it('converts forward slashes to backslashes', () => {
    registerOsc7Handler(term, 's1', onCwd)
    triggerOsc7(term, 'file://hostname/c:/users/test/path')
    expect(onCwd).toHaveBeenCalledWith('s1', 'c:\\users\\test\\path')
  })

  it('registers OSC 7 handler on the terminal parser', () => {
    registerOsc7Handler(term, 's1', onCwd)
    expect(term.parser.registerOscHandler).toHaveBeenCalledWith(7, expect.any(Function))
  })

  it('returns a disposable that calls inner dispose', () => {
    const result = registerOsc7Handler(term, 's1', onCwd)
    result.dispose()
    expect(term._innerDispose).toHaveBeenCalled()
  })
})
