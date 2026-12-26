/** 分块零重扫有界 UTF-8 行帧器：仅扫描新到达 Buffer、单次合并跨块字节，防多字节切分乱码与 OOM。 */

export const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024

export interface BoundedLineReaderOptions {
  readonly onData?: () => void
  readonly maxLineBytes?: number
  readonly onOverflow?: (droppedBytes: number) => void
}

function emitJoinedLine(chunks: Buffer[], onLine: (line: string) => void): void {
  const full = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
  const end = full.length > 0 && full[full.length - 1] === 0x0d ? full.length - 1 : full.length
  onLine(full.subarray(0, end).toString('utf8'))
}

export function attachBoundedLineReader(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string) => void,
  opts?: BoundedLineReaderOptions,
): () => void {
  if (!stream) return () => {}
  const maxBytes = opts?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
  let chunks: Buffer[] = []
  let bufferedBytes = 0
  let overflowing = false
  let droppedBytes = 0

  const resetOverflow = () => {
    const dropped = droppedBytes
    overflowing = false
    droppedBytes = 0
    opts?.onOverflow?.(dropped)
  }

  stream.on('data', (raw: Buffer | string) => {
    opts?.onData?.()
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8')
    let cursor = 0
    while (cursor < buf.length) {
      const nl = buf.indexOf(0x0a, cursor)
      if (nl < 0) {
        const rem = buf.length - cursor
        if (overflowing) {
          droppedBytes += rem
        } else if (bufferedBytes + rem > maxBytes) {
          droppedBytes = bufferedBytes + rem
          chunks = []
          bufferedBytes = 0
          overflowing = true
        } else {
          chunks.push(buf.subarray(cursor))
          bufferedBytes += rem
        }
        break
      }
      const seg = buf.subarray(cursor, nl)
      cursor = nl + 1
      if (overflowing) {
        droppedBytes += seg.length + 1
        resetOverflow()
        continue
      }
      if (bufferedBytes + seg.length > maxBytes) {
        droppedBytes = bufferedBytes + seg.length + 1
        chunks = []
        bufferedBytes = 0
        resetOverflow()
        continue
      }
      if (chunks.length === 0) {
        const end = seg.length > 0 && seg[seg.length - 1] === 0x0d ? seg.length - 1 : seg.length
        onLine(seg.subarray(0, end).toString('utf8'))
      } else {
        chunks.push(seg)
        const pending = chunks
        chunks = []
        bufferedBytes = 0
        emitJoinedLine(pending, onLine)
      }
    }
  })

  return () => {
    if (overflowing) {
      resetOverflow()
      return
    }
    if (chunks.length > 0) {
      const pending = chunks
      chunks = []
      bufferedBytes = 0
      emitJoinedLine(pending, onLine)
    }
  }
}
