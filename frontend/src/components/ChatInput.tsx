import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Square, ArrowUp, AtSign, ListPlus, X } from 'lucide-react'
import { useAppContext } from '../contexts/AppContext'
import { ModelSelector } from './ModelSelector'
import { FileMentionPicker } from './FileMentionPicker'
import { Textarea } from './FormControls'
import { apiFetch, describeApiError } from '../lib/api'
import { haptic } from '../lib/nativeFeedback'
import { useEscapeLayer } from '../hooks/useEscapeLayer'
import { REFERENCE_FILE_EVENT } from '../lib/appEvents'
import { readJson, writeJson } from '../lib/storage'
import type { Conversation, FileSearchItem, FileSearchResponse, ModelOption, ToastKind } from '../lib/types'

interface FileMention {
  start: number
  end: number
  query: string
}

function findFileMention(value: string, caretPosition: number): FileMention | null {
  const prefix = value.slice(0, caretPosition)
  const start = prefix.lastIndexOf('@')
  if (start < 0) return null
  const query = prefix.slice(start + 1)
  const allowedPrecedingCharacters = ' \t\n\r([{"\'`'
  if ((start > 0 && !allowedPrecedingCharacters.includes(prefix[start - 1])) || /\s/u.test(query)) {
    return null
  }
  return {
    start,
    end: caretPosition,
    query,
  }
}

interface ChatInputProps {
  activeConv: Conversation | null
  input: string
  setInput: React.Dispatch<React.SetStateAction<string>>
  handleInput: (e: React.ChangeEvent<HTMLTextAreaElement>) => void
  handleKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  sendMessage: () => void
  isAgentThinking: boolean
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  isNearBottom: () => boolean
  scrollToBottom: (smooth: boolean) => void
  selectedModel: string
  setSelectedModel: (model: string) => void
  models: ModelOption[]
  loadModels: () => void
  socketRef: React.MutableRefObject<WebSocket | null>
  showToast: (msg: string, kind?: ToastKind) => void
  setIsDrawerOpen: (open: boolean) => void
}

export function ChatInput({
  activeConv,
  input,
  setInput,
  handleInput,
  handleKeyDown,
  sendMessage,
  isAgentThinking,
  textareaRef,
  isNearBottom,
  scrollToBottom,
  selectedModel,
  setSelectedModel,
  models,
  loadModels,
  socketRef,
  showToast,
  setIsDrawerOpen
}: ChatInputProps) {
  const { activeTaskCount } = useAppContext()
  const hasProject = !!activeConv && activeConv.work_mode !== 'general'
  const references = hasProject ? [...input.matchAll(/(?:^|\s)(@(?:"([^"]+)"|([^\s]+)))/g)].map(match => ({ text: match[1], path: match[2] || match[3], index: match.index! + match[0].length - match[1].length })) : []
  const activeConversationId = activeConv?.id
  const inputBoxRef = useRef<HTMLDivElement>(null)
  const searchRequestRef = useRef(0)
  const isComposingRef = useRef(false)
  const [mention, setMention] = useState<FileMention | null>(null)
  const [fileResults, setFileResults] = useState<FileSearchItem[]>([])
  const [recentFiles, setRecentFiles] = useState<FileSearchItem[]>([])
  const [activeFileIndex, setActiveFileIndex] = useState(0)
  const [isFileSearchLoading, setIsFileSearchLoading] = useState(false)
  const [fileSearchError, setFileSearchError] = useState('')
  const [fileSearchTruncated, setFileSearchTruncated] = useState(false)
  const [fileSearchAttempt, setFileSearchAttempt] = useState(0)

  const visibleFileResults = mention && !mention.query && recentFiles.length > 0
    ? recentFiles
    : fileResults
  const mentionQuery = mention?.query

  // While the picker is open it owns Escape, so dismissing it never reaches
  // the drawer or any other overlay behind the composer.
  useEscapeLayer(mention !== null, () => setMention(null))

  const resizeTextarea = useCallback(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    const viewportHeight = window.visualViewport?.height ?? window.innerHeight
    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight, 400, viewportHeight * 0.35)}px`
  }, [textareaRef])

  useLayoutEffect(resizeTextarea, [input, resizeTextarea])
  useEffect(() => {
    // Resizing a side panel also changes line wrapping without resizing the window.
    let previousWidth = inputBoxRef.current?.clientWidth
    const observer = new ResizeObserver(() => {
      const width = inputBoxRef.current?.clientWidth
      if (width !== previousWidth) {
        previousWidth = width
        resizeTextarea()
      }
    })
    if (inputBoxRef.current) observer.observe(inputBoxRef.current)
    window.addEventListener('resize', resizeTextarea)
    window.visualViewport?.addEventListener('resize', resizeTextarea)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', resizeTextarea)
      window.visualViewport?.removeEventListener('resize', resizeTextarea)
    }
  }, [resizeTextarea])

  useEffect(() => {
    setMention(null)
    setFileResults([])
    setActiveFileIndex(0)
    if (activeConversationId === undefined) {
      setRecentFiles([])
      return
    }
    const stored = readJson<unknown>(`orbitpane_recent_files_${activeConversationId}`, [])
    setRecentFiles(Array.isArray(stored) ? (stored as FileSearchItem[]).slice(0, 5) : [])
  }, [activeConversationId])

  useEffect(() => {
    if (!hasProject || mentionQuery === undefined || activeConversationId === undefined) return
    const requestId = ++searchRequestRef.current
    // Each keystroke supersedes the last search. Ignoring the stale answer is
    // not enough on its own: the request stayed in flight until the server
    // had walked the workspace for it. (The server also skips a search that a
    // newer one overtook while it was queued.)
    const controller = new AbortController()
    setIsFileSearchLoading(true)
    setFileSearchError('')
    setFileSearchTruncated(false)
    setFileResults([])
    const timeout = window.setTimeout(() => {
      apiFetch<FileSearchResponse>(
        `/api/conversations/${activeConversationId}/files?q=${encodeURIComponent(mentionQuery)}&limit=50`,
        { signal: controller.signal },
      )
        .then(data => {
          if (requestId !== searchRequestRef.current) return
          setFileResults(data.items)
          setFileSearchTruncated(data.truncated)
          setActiveFileIndex(0)
        })
        .catch(error => {
          if (requestId !== searchRequestRef.current) return
          if (controller.signal.aborted) return
          setFileSearchError(describeApiError(error, '文件搜索失败'))
          setFileResults([])
        })
        .finally(() => {
          if (requestId === searchRequestRef.current) setIsFileSearchLoading(false)
        })
    }, 120)

    return () => {
      window.clearTimeout(timeout)
      searchRequestRef.current += 1
      controller.abort()
    }
  }, [hasProject, activeConversationId, mentionQuery, fileSearchAttempt])

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (inputBoxRef.current && !inputBoxRef.current.contains(event.target as Node)) {
        setMention(null)
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    return () => document.removeEventListener('pointerdown', handlePointerDown)
  }, [])

  useEffect(() => {
    const handleReferenceFile = (event: Event) => {
      const path = (event as CustomEvent<string>).detail
      if (!path) return
      setInput(previous => `${previous}${previous && !previous.endsWith(' ') ? ' ' : ''}@${/\s/u.test(path) ? `"${path}"` : path}`)
      window.requestAnimationFrame(() => textareaRef.current?.focus())
    }
    window.addEventListener(REFERENCE_FILE_EVENT, handleReferenceFile)
    return () => window.removeEventListener(REFERENCE_FILE_EVENT, handleReferenceFile)
  }, [setInput, textareaRef])

  const updateMentionFromTextarea = useCallback((textarea: HTMLTextAreaElement) => {
    if (isComposingRef.current || !hasProject) return
    const nextMention = findFileMention(textarea.value, textarea.selectionStart)
    setMention(nextMention)
    if (nextMention) setActiveFileIndex(0)
  }, [hasProject])

  function openFilePicker() {
    const field = textareaRef.current
    if (!field) return
    const before = input.slice(0, field.selectionStart)
    const after = input.slice(field.selectionEnd)
    const prefix = before && !/\s$/u.test(before) ? `${before} ` : before
    const value = `${prefix}@${after}`
    const caret = prefix.length + 1
    setInput(value)
    setActiveFileIndex(0)
    setMention({ start: prefix.length, end: caret, query: '' })
    window.requestAnimationFrame(() => {
      if (field.isConnected && field.value === value) {
        field.focus()
        field.setSelectionRange(caret, caret)
      }
    })
  }

  const selectFile = useCallback((item: FileSearchItem) => {
    if (!mention || activeConversationId === undefined) return
    const insertedPath = /\s/u.test(item.path) ? `@"${item.path}"` : `@${item.path}`
    const before = input.slice(0, mention.start)
    const after = input.slice(mention.end)
    const separator = after.length === 0 || !/^\s/u.test(after) ? ' ' : ''
    const nextInput = `${before}${insertedPath}${separator}${after}`
    const nextCaret = before.length + insertedPath.length + separator.length

    setInput(nextInput)
    setMention(null)
    setRecentFiles(previous => {
      const next = [item, ...previous.filter(recent => recent.path !== item.path)].slice(0, 5)
      writeJson(`orbitpane_recent_files_${activeConversationId}`, next)
      return next
    })
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(nextCaret, nextCaret)
    })
  }, [activeConversationId, input, mention, setInput, textareaRef])

  const handleSendClick = () => {
    if (!activeConv) {
      showToast('请先选择或新建一个项目', 'warning')
      setIsDrawerOpen(true)
      return
    }
    if (input.trim()) {
      haptic('success')
      sendMessage()
    }
  }

  const handleInterrupt = () => {
    const socket = socketRef.current
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      showToast('实时连接已断开，请在恢复连接后重试', 'warning')
      return
    }
    haptic('warning')
    socket.send(JSON.stringify({ action: 'interrupt' }))
    showToast('正在中断当前任务…', 'warning')
  }

  return (
    <div className="input-area">
      <div
        ref={inputBoxRef}
        className={`input-box ${input.trim() ? 'has-text' : ''} ${isAgentThinking ? 'thinking-state' : ''}`}
        onClick={event => {
          if (!activeConv) {
            setIsDrawerOpen(true)
            return
          }
          // The idle composer is much taller than its 32px textarea, so tapping
          // the surrounding padding has to focus the field rather than do
          // nothing — the whole box reads as "the input" on a phone.
          const target = event.target as HTMLElement
          if (target.closest('button, a, textarea, input, [role="option"]')) return
          textareaRef.current?.focus()
        }}
      >
        {mention && hasProject && (
          <FileMentionPicker
            error={fileSearchError}
            truncated={fileSearchTruncated}
            onRetry={() => setFileSearchAttempt(value => value + 1)}
            items={visibleFileResults}
            loading={isFileSearchLoading}
            query={mention.query}
            activeIndex={activeFileIndex}
            workspacePath={activeConv.path}
            showingRecent={!mention.query && recentFiles.length > 0}
            onSelect={selectFile}
          />
        )}
        <Textarea inline
          ref={textareaRef}
          value={input}
          onChange={(event) => {
            handleInput(event)
            updateMentionFromTextarea(event.currentTarget)
          }}
          onKeyDown={(e) => {
            // Let the IME handle candidate navigation and committing text.
            // Some browsers end composition before the confirming keydown,
            // but still identify that key as an IME event with keyCode 229.
            if (isComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return

            if (mention) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const direction = e.key === 'ArrowDown' ? 1 : -1
                setActiveFileIndex(current => {
                  if (visibleFileResults.length === 0) return 0
                  return (current + direction + visibleFileResults.length) % visibleFileResults.length
                })
                return
              }
              if ((e.key === 'Enter' || e.key === 'Tab') && visibleFileResults.length > 0) {
                e.preventDefault()
                selectFile(visibleFileResults[activeFileIndex])
                return
              }
              if (e.key === 'Enter') {
                e.preventDefault()
                return
              }
            }
            handleKeyDown(e)
          }}
          onSelect={event => updateMentionFromTextarea(event.currentTarget)}
          onCompositionStart={() => {
            isComposingRef.current = true
          }}
          onCompositionEnd={event => {
            isComposingRef.current = false
            updateMentionFromTextarea(event.currentTarget)
          }}
          onFocus={() => {
            setTimeout(() => {
              if (isNearBottom()) {
                scrollToBottom(true)
              }
            }, 100)
          }}
          disabled={!activeConv}
          enterKeyHint="send"
          placeholder={!activeConv ? "选择项目后开始对话…" : "向 OrbitPane 描述需求…"}
          aria-label="消息输入框"
          aria-autocomplete="list"
          aria-controls={mention ? 'file-mention-results' : undefined}
          aria-expanded={!!mention}
          aria-activedescendant={mention && visibleFileResults.length > 0
            ? `file-mention-option-${activeFileIndex}`
            : undefined}
          rows={1}
          className="input-textarea"
        />

        {references.length > 0 && (
          <div className="composer-references" aria-label="已引用的文件路径">
            {references.map(reference => (
              <span key={`${reference.index}-${reference.path}`} title={reference.path}>
                <AtSign size={13} />
                <span>{reference.path}</span>
                <button type="button" aria-label={`移除引用 ${reference.path}`}
                  onClick={() => setInput(value => value.slice(0, reference.index) + value.slice(reference.index + reference.text.length))}>
                  <X size={13} />
                </button>
              </span>
            ))}
            <small>引用的路径将随消息发送</small>
          </div>
        )}
        {isAgentThinking && (
          <div className="composer-queue-state" role="status">
            <ListPlus size={15} />
            <span>当前任务执行中，新消息将排队{activeTaskCount > 1 ? ` · 另有 ${activeTaskCount - 1} 个活动任务` : ''}</span>
          </div>
        )}
        <div className="input-bottom-bar">
          <div className="input-bottom-left">
            {hasProject && <button
              type="button"
              className="input-reference-btn"
              aria-label="引用项目文件"
              title="引用项目文件"
              aria-haspopup="listbox"
              aria-expanded={mention !== null}
              onClick={openFilePicker}
            >
              <AtSign size={16} /><span>引用文件</span>
            </button>}
            <ModelSelector
              selectedModel={selectedModel}
              setSelectedModel={setSelectedModel}
              models={models}
              position="input"
              onOpen={loadModels}
            />
            {input.length > 0 && <span className="input-char-count">{input.length} 字</span>}
          </div>

          <div className="input-bottom-right">
            <span className="composer-key-hint"><kbd>Shift</kbd> + <kbd>Enter</kbd> 换行</span>
            {isAgentThinking && (
              <button
                className="interrupt-task-btn"
                onClick={handleInterrupt}
                title="中断当前任务"
                aria-label="中断当前任务"
              >
                <Square size={12} fill="currentColor" />
                <span>停止</span>
              </button>
            )}
            <button
              className="send-btn"
              onClick={handleSendClick}
              disabled={!input.trim()}
              title={!activeConv ? '请先选择项目' : isAgentThinking ? '加入任务队列 (Enter)' : '发送消息 (Enter)'}
              aria-label={isAgentThinking ? '加入任务队列' : '发送消息'}
            >
              {isAgentThinking ? <ListPlus size={16} /> : <ArrowUp size={17} />}
              <span>{isAgentThinking ? '加入队列' : '发送'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
