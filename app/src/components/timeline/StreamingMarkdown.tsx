/** Paseo 级分块流式 Markdown 渲染器：已封存 2KB Head 分片 React.memo 冻结，尾部 Paced Reveal 平滑吐字。 */
import { memo, useMemo } from 'react'
import { renderSafeMarkdown, splitStreamingMarkdown } from '../../lib/streaming-markdown'
import { usePacedText } from '../../lib/text-reveal'

const SealedHeadChunk = memo(function SealedHeadChunk({ source }: { readonly source: string }) {
  const html = useMemo(() => renderSafeMarkdown(source), [source])
  return <div className="md-body" dangerouslySetInnerHTML={{ __html: html }} />
})

export const StreamingMarkdown = memo(function StreamingMarkdown({ text, streaming = false }: { readonly text: string; readonly streaming?: boolean }) {
  const paced = usePacedText(text, streaming)
  const parts = useMemo(() => splitStreamingMarkdown(paced), [paced])
  const tailHtml = useMemo(() => renderSafeMarkdown(parts.tail), [parts.tail])

  return (
    <>
      {parts.sealedHeads.map((head, idx) => (
        <SealedHeadChunk key={`head-${idx}`} source={head} />
      ))}
      {parts.tail && <div className="md-body" dangerouslySetInnerHTML={{ __html: tailHtml }} />}
    </>
  )
})
