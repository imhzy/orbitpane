import { useState } from 'react'
import { ArrowRight, ChevronDown, Folder, FolderOpen, Layers3, MessageSquare, Pin, Plus, Search } from 'lucide-react'
import { useAppContext } from '../contexts/AppContext'
import { conversationGroupName, groupConversations, sortConversations } from '../lib/conversationOrder'
import orbitArtwork from '../assets/orbit-ice.webp'
import './WorkbenchHome.css'

const DEFAULT_GROUP_COUNT = 6

export function WorkbenchHome() {
  const {
    conversations, isConversationsLoading, setDrawerMode, openSettings, selectConversation,
    createConversation, isCreatingConversation, setIsCmdPaletteOpen,
  } = useAppContext()
  const [showAll, setShowAll] = useState(false)
  const active = sortConversations(conversations.filter(item => !item.is_archived))
  const groups = groupConversations(active)
  const entries = Array.from(groups)
  const visibleGroups = showAll ? entries : entries.slice(0, DEFAULT_GROUP_COUNT)
  const projectCount = groups.size - Number(groups.has('general'))

  return (
    <section className="workbench-home home-dashboard" aria-label="工作台">
      <div className="home-hero">
        <img className="home-orbit" src={orbitArtwork} width="1254" height="1254" alt="" decoding="async" />
        <div className="home-start">
          <h1>工作台</h1>
          <div className="home-summary">
            {isConversationsLoading ? <span>正在载入工作空间…</span> : <>
              <span><Folder size={15} aria-hidden="true" /><strong>{projectCount}</strong> 个项目</span>
              <span><MessageSquare size={15} aria-hidden="true" /><strong>{active.length}</strong> 个会话</span>
            </>}
          </div>
          <div className="home-start-actions">
            <button type="button" className="ui-btn primary" onClick={() => setDrawerMode('create')}>
              <Plus size={17} aria-hidden="true" />打开项目
            </button>
            <button type="button" className="ui-btn secondary" disabled={isCreatingConversation}
              onClick={() => createConversation('general')}>
              <MessageSquare size={16} aria-hidden="true" />{isCreatingConversation ? '正在创建…' : '新建通用会话'}
            </button>
          </div>
        </div>
      </div>

      <section className="home-projects" aria-labelledby="home-projects-title">
        <div className="home-section-heading">
          <h2 id="home-projects-title">继续工作</h2>
          {active.length > 0 && (
            <button type="button" className="ui-btn ghost home-search" onClick={() => setIsCmdPaletteOpen(true)}>
              <Search size={15} aria-hidden="true" />搜索会话
            </button>
          )}
        </div>
        {isConversationsLoading ? (
          <div className="home-loading" role="status">正在载入项目…</div>
        ) : visibleGroups.length > 0 ? (
          <>
            <ul className="home-project-grid" id="home-project-list">
              {visibleGroups.map(([key, sessions]) => {
                const conversation = sessions[0]
                const general = conversation.work_mode === 'general'
                const name = conversationGroupName(conversation)
                const Icon = general ? MessageSquare : FolderOpen
                return (
                  <li key={key}>
                    <button type="button" className={`home-project-card${general ? ' home-general-card' : ''}`}
                      onClick={() => selectConversation(conversation)}
                      aria-describedby={`home-path-${conversation.id}`}
                      aria-label={general ? `继续通用会话 ${conversation.name}` : `打开项目 ${name}，继续会话 ${conversation.name}`}>
                      <span className="home-card-top">
                        <span className="home-folder-mark"><Icon size={20} aria-hidden="true" /></span>
                        <span className="home-card-name">
                          <strong>{name}</strong>
                          <span className="home-card-path" id={`home-path-${conversation.id}`} title={conversation.path}>{general ? '主目录 ~/' : conversation.path}</span>
                        </span>
                        {conversation.is_pinned && <Pin className="home-card-pin" size={14} aria-label="已置顶" />}
                        <ArrowRight className="home-card-open" size={17} aria-hidden="true" />
                      </span>
                      <span className="home-card-footer">
                        <span className="home-session-name" title={conversation.name}><MessageSquare size={13} aria-hidden="true" /><span>{conversation.name}</span></span>
                        <span className="home-session-count"><Layers3 size={13} aria-hidden="true" />{sessions.length} 个会话</span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
            {entries.length > DEFAULT_GROUP_COUNT && (
              <button type="button" className="ui-btn secondary home-show-all" aria-expanded={showAll} aria-controls="home-project-list"
                onClick={() => setShowAll(current => !current)}>
                {showAll ? '收起列表' : `展开其余 ${entries.length - DEFAULT_GROUP_COUNT} 组`}<ChevronDown size={15} aria-hidden="true" />
              </button>
            )}
          </>
        ) : (
          <div className="home-empty-projects">
            <span className="home-folder-mark"><FolderOpen size={22} aria-hidden="true" /></span>
            <div>
              <h3>暂无可继续的会话</h3>
              <p>打开项目后，同一目录的会话会收在一起。</p>
            </div>
            {conversations.some(item => item.is_archived) && (
              <button type="button" className="ui-btn secondary" onClick={() => openSettings('data')}>管理已归档会话</button>
            )}
          </div>
        )}
      </section>
    </section>
  )
}
