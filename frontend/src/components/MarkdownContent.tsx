import React from 'react'
import ReactMarkdown, { type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { mountMarkdownMath } from '../lib/markdownMath'

import { CodeBlock } from './CodeBlock'
import { asText } from '../lib/normalize'
import { Maximize2, X } from 'lucide-react'
import { Checkbox } from './FormControls'

interface MarkdownContentProps {
  content: string
  enableCodeBlocks?: boolean
  isStreaming?: boolean
}

/**
 * Callers are typed `string`, but the text they pass originates on the wire.
 * A non-string reaching `.split` here crashed the entire message list, so this
 * degrades to an empty block instead of taking the conversation down.
 */
function fixMarkdownTables(value: unknown): string {
  const text = asText(value)
  const lines = text.split('\n')
  for (let i = 1; i < lines.length; i++) {
    const current = lines[i].trim()
    if (/^[- ]+$/.test(current) && current.includes('-')) {
      const prev = lines[i - 1]
      if (prev.includes('|') && !/^[- |]+$/.test(prev)) {
        const cols = prev.split('|').length
        lines[i] = Array(cols).fill('---').join('|')
      }
    }
  }
  return lines.join('\n')
}

function ResponsiveTable({ children, ...props }: React.TableHTMLAttributes<HTMLTableElement>) {
  const [expanded, setExpanded] = React.useState(false)
  React.useEffect(() => {
    if (!expanded) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [expanded])
  return (
    <div
      className={`markdown-table-shell ${expanded ? 'expanded' : ''}`}
      data-drawer-swipe-ignore="horizontal"
    >
      <div className="markdown-table-toolbar">
        <span>数据表格</span>
        <button onClick={() => setExpanded(value => !value)} aria-label={expanded ? '退出全屏表格' : '全屏查看表格'}>
          {expanded ? <X size={13} /> : <Maximize2 size={13} />}
          {expanded ? '退出' : '全屏'}
        </button>
      </div>
      <div className="markdown-table-scroll">
        <table {...props}>{children}</table>
      </div>
    </div>
  )
}

/* Hoisted: a fresh plugin array or components map on every render makes
   react-markdown re-parse and rebuild the tree even when the text is
   unchanged. */
const REMARK_PLUGINS = [remarkGfm, remarkMath]
// Inspect parsed nodes so shell variables, currency and literal code never
// start the typesetter unless Markdown actually produced a formula.
function MathFormula({ source, display }: { source: string; display: boolean }) {
  const target = React.useRef<HTMLSpanElement>(null)
  React.useLayoutEffect(() => {
    if (target.current) return mountMarkdownMath(target.current, source, display)
  }, [source, display])
  return (
    <span ref={target} data-markdown-math=""
      style={display ? { display: 'block', overflowX: 'auto' } : undefined} />
  )
}

function MarkdownPre({ node, children, ...props }: React.ComponentProps<'pre'> & ExtraProps) {
  const code = node?.children[0]
  const classes = code?.type === 'element' ? code.properties.className : undefined
  if (Array.isArray(classes) && classes.includes('language-math')) return <>{children}</>
  return <pre {...props}>{children}</pre>
}

function codeRenderer(Code: 'code' | typeof CodeBlock) {
  return function MarkdownCode({ className, children }: React.ComponentProps<'code'>) {
    const classes = className?.split(' ')
    if (classes?.includes('language-math')) {
      return <MathFormula source={String(children)} display={!classes.includes('math-inline')} />
    }
    return <Code className={className}>{children}</Code>
  }
}

function MarkdownCheckbox({ checked, disabled }: { checked?: boolean; disabled?: boolean }) {
  return <Checkbox checked={checked} disabled={disabled} readOnly />
}

function InactiveLink({ children }: React.PropsWithChildren) {
  return <span>{children}</span>
}

function MarkdownLink({ href, children }: React.AnchorHTMLAttributes<HTMLAnchorElement>) {
  // Never resolve generated file paths, fragments or relative URLs against the
  // application origin. Reject browser URL repairs and credential-bearing URLs.
  if (!href || !/^https?:\/\/[^/?#]/i.test(href) || /[\s\\]/u.test(href)
    || Array.from(href).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    return <InactiveLink>{children}</InactiveLink>
  }
  try {
    const url = new URL(href)
    if (!url.hostname || url.username || url.password) {
      return <InactiveLink>{children}</InactiveLink>
    }
    return <a href={url.href} target="_blank" rel="noopener noreferrer" title={url.href}>{children}</a>
  } catch {
    return <InactiveLink>{children}</InactiveLink>
  }
}

const PROSE_COMPONENTS = {
  table: ResponsiveTable,
  input: MarkdownCheckbox,
  a: MarkdownLink,
  pre: MarkdownPre,
  code: codeRenderer('code'),
}
const CODE_COMPONENTS = { ...PROSE_COMPONENTS, code: codeRenderer(CodeBlock) }
const STREAM_COMPONENTS = { ...PROSE_COMPONENTS, a: InactiveLink }

/**
 * Memoised on the text alone.
 *
 * Parsing markdown, laying out KaTeX and highlighting code is the expensive
 * half of rendering a transcript, and in a long conversation the great
 * majority of messages are finished and will never change again. Anything that
 * re-renders a row for another reason — a copy tick, a feedback vote, a
 * streamed token in the turn below — must not pay to rebuild them.
 */
function MarkdownContent({
  content,
  enableCodeBlocks = false,
  isStreaming = false,
}: MarkdownContentProps) {
  const latestContent = React.useRef(content)
  const [streamContent, setStreamContent] = React.useState(content)
  React.useEffect(() => { latestContent.current = content }, [content])
  React.useEffect(() => {
    if (!isStreaming) return
    const timer = window.setInterval(() => setStreamContent(latestContent.current), 150)
    return () => window.clearInterval(timer)
  }, [isStreaming])
  // Preserve one Markdown document (references, fences, tables and maths can
  // cross paragraph boundaries). Limit parsing during streaming, then display
  // the complete final document immediately and enable syntax highlighting.
  const displayedContent = isStreaming ? streamContent : content
  const processedContent = React.useMemo(() => fixMarkdownTables(displayedContent), [displayedContent])

  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      components={isStreaming ? STREAM_COMPONENTS : enableCodeBlocks ? CODE_COMPONENTS : PROSE_COMPONENTS}
    >
      {processedContent}
    </ReactMarkdown>
  )
}

export default React.memo(MarkdownContent)
