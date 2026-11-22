import { useState, useEffect, useRef, useId } from 'react'
import { motion } from 'framer-motion'
import {
  Search, Plus, Sun, Moon, RefreshCw, Square, Settings,
  Eraser, Download, ArrowLeft, MessageSquare, Keyboard, FileText, Loader2, Share2, X
} from 'lucide-react'
import { apiFetch, describeApiError } from '../lib/api'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { Input } from './FormControls'
import { useEscapeLayer } from '../hooks/useEscapeLayer'
import { OPEN_SHARE_EVENT, REQUEST_INTERRUPT_EVENT } from '../lib/appEvents'
import { useUpdateCheck } from '../hooks/useUpdateCheck'
import type { SearchResult, ToastKind } from '../lib/types'

interface CommandPaletteProps {
  isOpen: boolean
  onClose: () => void
  onNewWorkspace: () => void
  onNewGeneral: () => void
  onToggleTheme: () => void
  onOpenSettings?: () => void
  theme: 'dark' | 'light'
  onClearMessages: () => void
  onExportImage: () => void
  onSelectConv: (id: number, messageId?: number | null) => void
  conversations: Array<{ id: number; name: string; path: string }>
  showToast: (msg: string, kind?: ToastKind) => void
  canUseHistory: boolean
  isAgentThinking: boolean
}

export function CommandPalette({
  isOpen,
  onClose,
  onNewWorkspace,
  onNewGeneral,
  onToggleTheme,
  onOpenSettings,
  theme,
  onClearMessages,
  onExportImage,
  onSelectConv,
  conversations,
  showToast,
  isAgentThinking,
  canUseHistory,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const [showHelp, setShowHelp] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [searchResults, setSearchResults] = useState<SearchResult[]>([])
  const [isSearching, setIsSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [hasMore, setHasMore] = useState(false)
  const [offset, setOffset] = useState(0)
  const [searchAttempt, setSearchAttempt] = useState(0)
  const searchGenerationRef = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listId = useId()
  const returnRef = useRef<HTMLButtonElement>(null)
  const keyboardNavigation = useRef(false)
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
  const { checkForUpdate } = useUpdateCheck(showToast)
  const dialogRef = useFocusTrap<HTMLDivElement>(isOpen, {
    initialFocus: () => inputRef.current,
  })
  useEscapeLayer(isOpen, onClose)

  useEffect(() => {
    if (showHelp) returnRef.current?.focus({ preventScroll: true })
  }, [showHelp])

  useEffect(() => {
    const generation = ++searchGenerationRef.current
    const controller = new AbortController()
    const trimmed = query.trim()
    setSearchError('')
    if (!isOpen || !trimmed) {
      setSearchResults([])
      setHasMore(false)
      setIsSearching(false)
      return
    }
    setIsSearching(true)
    const timer = window.setTimeout(() => {
      apiFetch<{ items: SearchResult[]; has_more: boolean }>(
        `/api/search?q=${encodeURIComponent(trimmed)}&limit=20&offset=${offset}`,
        { signal: controller.signal },
      ).then(data => {
        if (generation !== searchGenerationRef.current) return
        setSearchResults(previous => offset === 0 ? data.items : [...previous, ...data.items])
        setHasMore(data.has_more)
      }).catch(error => {
        if (generation !== searchGenerationRef.current || controller.signal.aborted) return
        setSearchError(describeApiError(error, '搜索失败'))
      }).finally(() => {
        if (generation === searchGenerationRef.current) setIsSearching(false)
      })
    }, offset ? 0 : 180)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
      searchGenerationRef.current += 1
    }
  }, [query, isOpen, offset, searchAttempt])

  useEffect(() => {
    if (keyboardNavigation.current) {
      document.getElementById(`${listId}-${selectedIndex}`)?.scrollIntoView({ block: 'nearest' })
      keyboardNavigation.current = false
    }
  }, [selectedIndex, listId])

  if (!isOpen) return null

  const run = (action: () => void) => {
    onClose()
    action()
  }
  const needle = query.trim().toLocaleLowerCase()
  const staticActions = [
    { type: 'new', label: '新建项目', icon: Plus, action: onNewWorkspace, kbd: `${modifier} Shift J` },
    { type: 'general', label: '新建通用会话', icon: MessageSquare, action: onNewGeneral },
    ...(isAgentThinking
      ? [{
          type: 'interrupt',
          label: '中断当前任务',
          icon: Square,
          action: () => window.dispatchEvent(new CustomEvent(REQUEST_INTERRUPT_EVENT)),
          kbd: `${modifier} .`,
          isDanger: true,
        }]
      : []),
    ...(onOpenSettings ? [{ type: 'settings', label: '打开设置', icon: Settings, action: onOpenSettings, kbd: `${modifier} ,` }] : []),
    { type: 'theme', label: `切换至${theme === 'dark' ? '明亮' : '暗夜'}主题`, icon: theme === 'dark' ? Sun : Moon, action: onToggleTheme },
    { type: 'share', label: '分享当前对话（生成只读链接）', icon: Share2, action: () => window.dispatchEvent(new CustomEvent(OPEN_SHARE_EVENT)) },
    { type: 'export', label: '导出当前对话为 PNG 图片', icon: Download, action: onExportImage },
    // Previously only reachable from the mobile action sheet.
    { type: 'update', label: '检查应用更新', icon: RefreshCw, action: () => { void checkForUpdate() } },
    { type: 'clear', label: '清空当前对话记录', icon: Eraser, action: onClearMessages, isDanger: true },
    { type: 'help', label: '查看键盘快捷键说明', icon: Keyboard, action: () => setShowHelp(true) },
  ]

  const actions = staticActions.filter(action =>
    (canUseHistory || !['clear', 'share', 'export'].includes(action.type)) && action.label.toLocaleLowerCase().includes(needle))
  const recent = needle ? [] : conversations.slice(0, 5)
  const results = needle ? searchResults : []
  const count = actions.length + recent.length + results.length
  const applyAction = (index: number) => {
    const command = actions[index]
    if (command) {
      if (command.type === 'help') command.action()
      else run(command.action)
      return
    }
    const session = recent[index - actions.length]
    const result = results[index - actions.length - recent.length]
    if (session) run(() => onSelectConv(session.id))
    else if (result) run(() => onSelectConv(result.conversation_id, result.message_id))
  }
  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || !count) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      keyboardNavigation.current = true
      const direction = event.key === 'ArrowDown' ? 1 : -1
      setSelectedIndex(index => (index + direction + count) % count)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      applyAction(selectedIndex)
    }
  }
  const optionProps = (index: number) => ({
    id: `${listId}-${index}`,
    role: 'option',
    type: 'button' as const,
    tabIndex: -1,
    'aria-selected': selectedIndex === index,
    className: `cmd-item${selectedIndex === index ? ' active' : ''}`,
    onClick: () => applyAction(index),
    onPointerMove: (event: React.PointerEvent) => { if (event.pointerType === 'mouse') setSelectedIndex(index) },
  })
  const shortcuts = [
    ['打开快捷指令', `${modifier} K`], ['切换侧边栏', `${modifier} B`],
    ['新建项目', `${modifier} Shift J`], ['打开设置', `${modifier} ,`],
    ['发送消息', 'Enter'], ['消息换行', 'Shift Enter'],
    ['聚焦输入框', `${modifier} /`], ['中断当前任务', `${modifier} .`], ['关闭当前浮层', 'Esc'],
  ]

  return (
    <div className="cmd-backdrop" onClick={onClose}>
      <motion.div ref={dialogRef} className="cmd-dialog" role="dialog" aria-modal="true" aria-label="快捷指令"
        initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.14 }} onClick={event => event.stopPropagation()}>
        <div className="cmd-header">
          {showHelp ? <>
            <button type="button" className="cmd-close" ref={returnRef} aria-label="返回指令列表"
              onClick={() => { setShowHelp(false); requestAnimationFrame(() => inputRef.current?.focus()) }}>
              <ArrowLeft size={18} aria-hidden="true" />
            </button>
            <h2>键盘快捷键</h2>
          </> : <>
            <Search size={18} className="cmd-search-icon" aria-hidden="true" />
            <Input inline ref={inputRef} type="text" className="cmd-input" role="combobox"
              aria-label="搜索项目、消息或指令" aria-autocomplete="list" aria-expanded="true"
              aria-controls={listId} aria-activedescendant={selectedIndex < count ? `${listId}-${selectedIndex}` : undefined}
              placeholder="搜索项目、消息或指令…" autoComplete="off" enterKeyHint="go" value={query}
              onChange={event => {
                setQuery(event.target.value)
                setSelectedIndex(0)
                setOffset(0)
                setSearchResults([])
                setHasMore(false)
              }} onKeyDown={handleKeyDown} />
          </>}
          <button type="button" className="cmd-close" onClick={onClose} aria-label="关闭快捷指令" title="关闭快捷指令 (Esc)">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="cmd-body">
          {showHelp ? <dl className="cmd-help-grid">
            {shortcuts.map(([action, chord]) => <div className="cmd-help-item" key={action}>
              <dt>{action}</dt><dd><kbd>{chord}</kbd></dd>
            </div>)}
          </dl> : <>
            <div role="listbox" aria-label="匹配的指令和会话" id={listId}>
              {actions.length > 0 && <div role="group" aria-label="快捷操作">
                <div className="cmd-section-title" aria-hidden="true">快捷操作</div>
                {actions.map((action, index) => <button key={action.type} {...optionProps(index)}>
                  <action.icon size={17} aria-hidden="true" className={`cmd-item-icon${action.isDanger ? ' destructive' : ''}`} />
                  <span>{action.label}</span>
                  {action.kbd && <kbd aria-hidden="true">{action.kbd}</kbd>}
                </button>)}
              </div>}
              {recent.length > 0 && <div role="group" aria-label="会话">
                <div className="cmd-section-title" aria-hidden="true">会话</div>
                {recent.map((session, index) => <button key={session.id} {...optionProps(actions.length + index)}>
                  <MessageSquare size={17} className="cmd-item-icon" aria-hidden="true" />
                  <span className="cmd-conv-text">
                    <span className="cmd-conv-name">{session.name}</span><span className="cmd-conv-path">{session.path}</span>
                  </span>
                </button>)}
              </div>}
              {results.length > 0 && <div role="group" aria-label="全文搜索">
                <div className="cmd-section-title" aria-hidden="true">全文搜索 ({results.length})</div>
                {results.map((result, index) => <button key={`${result.result_type}-${result.conversation_id}-${result.message_id || 0}`}
                  {...optionProps(actions.length + index)}>
                  {result.result_type === 'message' ? <FileText size={17} className="cmd-item-icon" aria-hidden="true" />
                    : <MessageSquare size={17} className="cmd-item-icon" aria-hidden="true" />}
                  <span className="cmd-conv-text"><span className="cmd-conv-name">{result.title}</span>
                    <span className="cmd-search-snippet"><SearchSnippet text={result.snippet} query={query.trim()} /></span>
                  </span>
                </button>)}
              </div>}
            </div>
            {needle && isSearching && <div className="cmd-searching" role="status"><Loader2 size={15} className="animate-spin" />搜索项目与消息…</div>}
            {searchError && <div className="cmd-empty" role="status">{searchError}
              <button className="ui-btn secondary" type="button" onClick={() => setSearchAttempt(value => value + 1)}>重试</button>
            </div>}
            {needle && !count && !isSearching && !searchError && <div className="cmd-empty" role="status">未找到匹配的项目、消息或指令</div>}
            {hasMore && !searchError && <button className="ui-btn ghost" type="button" disabled={isSearching}
              onClick={() => setOffset(searchResults.length)}>{isSearching ? '正在加载…' : '加载更多结果'}</button>}
          </>}
        </div>
      </motion.div>
    </div>
  )
}

function SearchSnippet({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>
  const parts: React.ReactNode[] = []
  const lower = text.toLowerCase()
  const needle = query.toLowerCase()
  let cursor = 0
  let match = lower.indexOf(needle)
  while (match >= 0) {
    parts.push(text.slice(cursor, match), <mark key={match}>{text.slice(match, match + query.length)}</mark>)
    cursor = match + query.length
    match = lower.indexOf(needle, cursor)
  }
  parts.push(text.slice(cursor))
  return <>{parts}</>
}
