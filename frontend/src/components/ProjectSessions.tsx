import { useEffect, useRef, useState } from 'react'
import { Plus, Folder, Loader2 } from 'lucide-react'
import { useAppContext } from '../contexts/AppContext'
import { apiFetch, describeApiError } from '../lib/api'
import { useEscapeLayer } from '../hooks/useEscapeLayer'
import { emitConversationsChanged } from '../lib/appEvents'
import type { Conversation } from '../lib/types'
import { conversationGroupKey, conversationGroupName } from '../lib/conversationOrder'

/** A canonical directory is a project; conversations retain independent histories. */
export function ProjectSessions() {
  const { activeConv, conversations, selectConversation, loadConversations, showToast,
    createConversation, isCreatingConversation } = useAppContext()
  const [creating, setCreating] = useState(false)
  const navRef = useRef<HTMLElement>(null)
  const activeTabRef = useRef<HTMLButtonElement>(null)
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const [showDetails, setShowDetails] = useState(false)
  const activeId = activeConv?.id
  const visibleCount = conversations.length

  useEffect(() => {
    const nav = navRef.current
    const tab = activeTabRef.current
    if (!nav || !tab) return
    const reveal = () => {
      const bounds = nav.getBoundingClientRect()
      const selected = tab.getBoundingClientRect()
      if (selected.left < bounds.left) nav.scrollLeft += selected.left - bounds.left
      else if (selected.right > bounds.right) nav.scrollLeft += selected.right - bounds.right
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(nav)
    observer.observe(tab)
    return () => observer.disconnect()
  }, [activeId, visibleCount])

  useEffect(() => {
    if (detailsRef.current) detailsRef.current.open = false
    setShowDetails(false)
  }, [activeId])

  useEscapeLayer(showDetails, () => {
    if (!detailsRef.current) return
    detailsRef.current.open = false
    detailsRef.current.querySelector('summary')?.focus()
  })
  useEffect(() => {
    if (!showDetails) return
    const closeOutside = (event: PointerEvent) => {
      const details = detailsRef.current
      if (details && !details.contains(event.target as Node)) details.open = false
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [showDetails])

  if (!activeConv) return null
  const general = activeConv.work_mode === 'general'
  const group = conversationGroupKey(activeConv)
  const sessions = conversations.filter(item => !item.is_archived && conversationGroupKey(item) === group)
  const createSession = async () => {
    if (general) return createConversation('general')
    if (creating) return
    setCreating(true)
    try {
      const created = await apiFetch<Conversation>('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({
          name: `新会话 ${sessions.length + 1}`, path: activeConv.path,
          provider: activeConv.provider, preferred_model: activeConv.preferred_model,
          permission_mode: 'workspace',
        }),
      })
      await loadConversations()
      emitConversationsChanged()
      selectConversation(created)
    } catch (error) { showToast(describeApiError(error, '创建会话失败'), 'error') }
    finally { setCreating(false) }
  }
  return <div className="project-session-bar">
    {general ? <span className="project-location">主目录 ~/</span> : <details className="project-location" ref={detailsRef} onToggle={event => setShowDetails(event.currentTarget.open)}><summary><Folder size={14} />项目详情</summary>
      <div><strong>{conversationGroupName(activeConv)}</strong><code>{activeConv.path}</code>
        <p>同一目录下的会话共享项目文件，各自保留对话、模型配置和任务记录。</p></div>
    </details>}
    <nav ref={navRef} aria-label={general ? '通用会话' : '项目内会话'} className="session-navigation">
      {sessions.map(session => <button type="button" key={session.id} ref={session.id === activeId ? activeTabRef : undefined} aria-current={session.id === activeConv.id ? 'page' : undefined}
        onClick={() => selectConversation(session)} title={session.name}>{session.name}</button>)}
    </nav>
    <button type="button" className="ui-btn ghost" disabled={creating || isCreatingConversation} onClick={() => void createSession()}>
      {creating ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}新会话
    </button>
  </div>
}
