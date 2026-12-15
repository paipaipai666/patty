
   

export interface IipHeader {
                                                                          
  inline: number
                                                            
  size?: number
                                            
  width?: string
  height?: string
  name?: string
  preserveAspectRatio?: number
}

export interface IipImage {
  header: IipHeader
                                            
  payloadBase64: string
                                                                                
  mimeType: string | null
                                                      
  dataUrl: string
                                                                       
  isInline: boolean

     
  slot: string
}

export interface IipExtractResult {
                                                                        
  out: string
                                                        
  images: IipImage[]
}

const MARKER = '\x1b]1337;File='
const HEADER_SCAN_LIMIT = 1024

function firstTerminator(s: string, from: number): number {
  const bel = s.indexOf('\x07', from)
  const st = s.indexOf('\x1b\\', from)
  if (bel === -1) return st
  if (st === -1) return bel
  return Math.min(bel, st)
}

function partialMarkerSuffixLen(tail: string): number {
  const suffix = tail.slice(1 - MARKER.length)
  const escape = suffix.lastIndexOf('\x1b')
  if (escape === -1 || !MARKER.startsWith(suffix.slice(escape))) return 0
  return suffix.length - escape
}

                                                                    
export function parseIipFileHeader(fields: string): IipHeader {
  const header: IipHeader = { inline: 0 }

  for (const part of fields.split(';')) {
    if (!part) continue
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim().toLowerCase()
    const value = part.slice(eq + 1)
    switch (key) {
      case 'inline':
        header.inline = toIntLoose(value) ?? 0
        break
      case 'size':
        header.size = toIntLoose(value)
        break
      case 'width':
        header.width = value
        break
      case 'height':
        header.height = value
        break
      case 'name':
        header.name = value
        break
      case 'preserveaspectratio':
        header.preserveAspectRatio = toIntLoose(value)
        break
    }
  }
  return header
}

function toIntLoose(v: string): number | undefined {
  if (!/^\d+$/.test(v)) return undefined
  const n = Number.parseInt(v, 10)
  return Number.isFinite(n) ? n : undefined
}


   
export function sniffMimeFromBase64(b64: string): string | null {
  if (b64.startsWith('iVBOR')) return 'image/png'
  if (b64.startsWith('/9j/')) return 'image/jpeg'
  if (b64.startsWith('R0lG')) return 'image/gif'
  if (b64.startsWith('UklGR')) return 'image/webp'
  return null
}

function decodeNameBase64(b64: string): string {
  try {
    return atob(b64)
  } catch {
    return b64
  }
}


   
export function buildIipImage(fields: string, payloadBase64: string, slot: string = ''): IipImage {
  const header = parseIipFileHeader(fields)
  if (header.name) header.name = decodeNameBase64(header.name)
  const mimeType = sniffMimeFromBase64(payloadBase64)
  const dataUrl = mimeType
    ? `data:${mimeType};base64,${payloadBase64}`
    : `data:application/octet-stream;base64,${payloadBase64}`
  return {
    header,
    payloadBase64,
    mimeType,
    dataUrl,
    isInline: header.inline === 1,
    slot,
  }
}

                                              
export const IIP_SLOT0 = 0xe000
export const IIP_SLOT_COUNT = 0xf8ff - IIP_SLOT0 + 1

                                                          
export function nextIipSlot(n: number): string | null {
  if (!Number.isInteger(n) || n < 0 || n >= IIP_SLOT_COUNT) return null
  return String.fromCharCode(IIP_SLOT0 + n)
}


   
export function findIipSlot(
  lines: readonly string[],
  slot: string
): { row: number; col: number } | null {
  for (let row = 0; row < lines.length; row++) {
    const col = lines[row].indexOf(slot)
    if (col !== -1) return { row, col }
  }
  return null
}


   
export interface CellSize {
  widthPx: number
  heightPx: number
}

export interface IipCellRow {
  readonly length: number
  getCell(x: number): { getChars(): string } | undefined
}

export interface IipCellBuffer {
  readonly length: number
  getLine(index: number): IipCellRow | undefined
}

function cellUnit(chars: string): string {
  if (chars.length === 1) return chars
  return chars.trim() === '' ? ' ' : '?'
}

function cellAlignedLine(line: IipCellRow | undefined): string {
  if (!line) return ''
  let text = ''
  for (let col = 0; col < line.length; col++) {
    text += cellUnit(line.getCell(col)?.getChars() ?? '')
  }
  return text
}

export function cellAlignedLines(buffer: IipCellBuffer): string[] {
  return Array.from({ length: buffer.length }, (_, row) => cellAlignedLine(buffer.getLine(row)))
}

const MAX_IMAGE_ROWS = 200

export function captureIipSlots(
  buffer: IipCellBuffer & { readonly baseY: number; readonly cursorY: number },
  images: readonly Pick<IipImage, 'slot'>[],
  firstRow = 0
) {
  const screenTop = buffer.baseY
  const cursorAbs = screenTop + buffer.cursorY
  const pending = new Set(images.map(image => image.slot))
  const hits = new Map<string, { row: number; col: number }>()
  const lines: Record<number, string> = {}
  const read = (row: number) => lines[row] ??= cellAlignedLine(buffer.getLine(row))
  const visit = (row: number) => {
    const text = read(row)
    for (let col = 0; col < text.length && pending.size; col++) {
      const slot = text[col]
      if (pending.delete(slot)) hits.set(slot, { row, col })
    }
  }
  const end = buffer.length
  for (let row = cursorAbs; row >= screenTop && pending.size; row--) visit(row)
  for (let row = cursorAbs + 1; row < end && pending.size; row++) visit(row)
  for (let row = screenTop - 1; row >= firstRow && pending.size; row--) visit(row)
  for (const { row } of hits.values()) {
    const start = Math.max(0, row - MAX_IMAGE_ROWS + 1)
    for (let i = row - 1; i >= start; i--) {
      if (read(i).trim()) break
    }
  }
  return { cursorAbs, hits, lines }
}


export function fitIipToCells(
  image: IipImage,
  intrinsic: { widthPx: number; heightPx: number },
  cell: CellSize,
  maxWidthCols: number
): { cols: number; rows: number } {
  const parseDim = (v: string | undefined, max: number, axisPx: number): number | null => {
    if (!v || v === 'auto') return null
    if (v.endsWith('px')) {
      const n = Number.parseFloat(v)
      return Number.isFinite(n) ? Math.max(1, Math.ceil(n / axisPx)) : null
    }
    if (v.endsWith('%')) {
      const n = Number.parseFloat(v)
      return Number.isFinite(n) ? Math.max(1, Math.ceil((n / 100) * max)) : null
    }
    if (/^\d+$/.test(v)) return Math.max(1, Number.parseInt(v, 10))
    return null
  }

  const maxCols = Math.max(1, maxWidthCols)
  const maxRows = MAX_IMAGE_ROWS
  let cols = parseDim(image.header.width, maxCols, cell.widthPx)
  let rows = parseDim(image.header.height, maxRows, cell.heightPx)

  if (cols == null && rows == null) {
    cols = Math.min(Math.max(1, Math.ceil(intrinsic.widthPx / cell.widthPx)), maxCols)
    rows = Math.max(1, Math.round((intrinsic.heightPx / intrinsic.widthPx) * cols * (cell.widthPx / cell.heightPx)))
  } else if (cols == null && rows != null) {
    cols = Math.max(1, Math.round((intrinsic.widthPx / intrinsic.heightPx) * rows * (cell.heightPx / cell.widthPx)))
  } else if (cols != null && rows == null) {
    rows = Math.max(1, Math.round((intrinsic.heightPx / intrinsic.widthPx) * cols * (cell.widthPx / cell.heightPx)))
  }

  cols = Math.min(cols ?? 1, maxCols)
  rows = Math.min(rows ?? 1, maxRows)
  return { cols, rows }
}


   
export function createIipStreamExtractor() {
  let buf = ''
  let slotCount = 0

  function extract(data: string): IipExtractResult {
    const images: IipImage[] = []
    if (buf === '' && data.indexOf(MARKER) === -1 && partialMarkerSuffixLen(data) === 0) {
      return { out: data, images }
    }

    const combined = buf + data
    let out = ''
    let pos = 0

    while (pos < combined.length) {
      const markerPos = combined.indexOf(MARKER, pos)
      if (markerPos === -1) {
        const tail = combined.slice(pos)
        const hold = partialMarkerSuffixLen(tail)
        if (hold > 0 && hold < tail.length) {
          out += tail.slice(0, tail.length - hold)
          buf = tail.slice(tail.length - hold)
        } else if (hold === tail.length) {
          buf = tail
        } else {
          out += tail
          buf = ''
        }
        break
      }

      out += combined.slice(pos, markerPos)


      const headerStart = markerPos + MARKER.length
      const header = combined.slice(headerStart, markerPos + HEADER_SCAN_LIMIT + 1)
      const colonOffset = header.indexOf(':')
      const control = header.search(/[\x07\x1b]/)
      if (colonOffset === -1 || (control !== -1 && control < colonOffset)) {
        if (control === -1 && combined.length - markerPos <= HEADER_SCAN_LIMIT) {
          buf = combined.slice(markerPos)
          break
        }
        out += MARKER
        pos = headerStart
        buf = ''
        continue
      }

      const fields = header.slice(0, colonOffset)
      const payloadStart = headerStart + colonOffset + 1


      const termIdx = firstTerminator(combined, payloadStart)
      const nextMarker = combined.indexOf(MARKER, payloadStart)
      let endIdx = -1
      let termLen = 0
      if (termIdx !== -1 && (nextMarker === -1 || termIdx < nextMarker)) {
        endIdx = termIdx
        termLen = combined[termIdx] === '\x07' ? 1 : 2
      } else if (nextMarker !== -1) {
        endIdx = nextMarker
      }

      if (endIdx === -1) {
        const held = combined.slice(markerPos)
        if (held.length > 30_000_000) {
          out += held
          buf = ''
        } else {
          buf = held
        }
        break
      }

      const payloadB64 = combined.slice(payloadStart, endIdx)
      const slot = nextIipSlot(slotCount)
      if (slot !== null) {
        slotCount += 1
        images.push(buildIipImage(fields, payloadB64, slot))
        out += slot
      }
      buf = ''
      pos = endIdx + termLen
    }

    return { out, images }
  }

  extract.discardPending = () => { buf = '' }
  return extract
}
