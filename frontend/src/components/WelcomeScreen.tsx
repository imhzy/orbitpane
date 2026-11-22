import { FolderGit2, Folder, AtSign, GitBranch, ListChecks } from 'lucide-react'
import type { Conversation, Message } from '../lib/types'
import { WorkbenchHome } from './WorkbenchHome'

interface WelcomeScreenProps {
  activeConv: Conversation | null
  messages: Message[]
  setIsDrawerOpen: (open: boolean) => void
  setDrawerMode?: (mode: 'sessions' | 'create') => void
  conversations?: Conversation[]
  selectConversation?: (conv: Conversation) => void
  onOpenArchived?: () => void
  /** Puts a suggestion in the composer so the user can edit before sending. */
  onUseStarter?: (prompt: string) => void
}

/**
 * First-run prompts for a brand new project.
 *
 * An empty project used to show a single line of text with nothing to act on,
 * while the no-project screen was rich — the guidance was strongest exactly
 * where it was least needed.
 */
const STARTER_PROMPTS = [
  {
    Icon: FolderGit2,
    label: '梳理项目结构',
    prompt: '请先浏览这个仓库，说明它的整体结构、技术栈和主要模块之间的关系。',
  },
  {
    Icon: ListChecks,
    label: '运行测试',
    prompt: '找到这个项目的测试命令并运行，然后汇报结果；如果有失败的用例，分析原因。',
  },
  {
    Icon: GitBranch,
    label: '解释当前改动',
    prompt: '查看当前尚未提交的改动，逐个说明它们做了什么、有没有风险。',
  },
  {
    Icon: AtSign,
    label: '推荐先读的文件',
    prompt: '告诉我这个项目里最值得先读的三个文件，并说明原因。',
  },
] as const

export function WelcomeScreen({
  activeConv,
  messages,
  onUseStarter,
}: WelcomeScreenProps) {

  return (
    <>
      {/* Keep the landing view quiet; session activity belongs in the sidebar. */}
      {!activeConv && (
        <div className="welcome-container">
          <WorkbenchHome />
        </div>
      )}

      {activeConv && messages.filter(m => m.role !== 'system').length === 0 && (
        <div className="welcome-container session-empty-container">
          <div className="session-hero-wrapper">
            <h2 className="session-hero-title">{activeConv.name}</h2>
            <div className="session-path-badge">
              <Folder size={13} style={{ flexShrink: 0 }} />
              <span className="font-mono truncate" style={{ minWidth: 0 }}>{activeConv.work_mode === 'general' ? '主目录 ~/' : activeConv.path}</span>
            </div>

            {onUseStarter && activeConv.work_mode !== 'general' && (
              <div className="session-starter-block">
                <div className="session-starter-grid">
                  {STARTER_PROMPTS.map(({ Icon, label, prompt }) => (
                    <button
                      key={label}
                      type="button"
                      className="session-starter-card"
                      onClick={() => onUseStarter(prompt)}
                    >
                      <Icon size={15} />
                      <span>
                        <strong>{label}</strong>
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
