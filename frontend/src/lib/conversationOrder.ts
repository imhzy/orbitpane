import type { Conversation } from './types'

/** A project opened at the service account's home still owns its own sessions. */
export function conversationGroupKey(conversation: Conversation) {
  return conversation.work_mode === 'general' ? 'general' : `project:${conversation.path}`
}

export function conversationGroupName(conversation: Conversation) {
  if (conversation.work_mode === 'general') return '通用会话'
  return conversation.path.split('/').filter(Boolean).at(-1) || '/'
}

export function groupConversations(conversations: Conversation[]) {
  const groups = new Map<string, Conversation[]>()
  for (const conversation of conversations) {
    const key = conversationGroupKey(conversation)
    const group = groups.get(key)
    if (group) group.push(conversation)
    else groups.set(key, [conversation])
  }
  return groups
}

export function sortConversations(conversations: Conversation[]): Conversation[] {
  return [...conversations].sort((a, b) => (
    Number(b.is_pinned) - Number(a.is_pinned)
    || a.sort_order - b.sort_order
    || b.id - a.id
  ))
}

/** Replace only the requested rows' slots; hidden rows keep their positions. */
export function reorderConversationSubset(conversations: Conversation[], ids: number[]): Conversation[] {
  const selected = new Set(ids)
  let index = 0
  const orderedIds = sortConversations(conversations).map(conversation => (
    selected.has(conversation.id) ? ids[index++] : conversation.id
  ))
  const ranks = new Map(orderedIds.map((id, rank) => [id, rank]))
  return sortConversations(conversations.map(conversation => ({
    ...conversation, sort_order: ranks.get(conversation.id) ?? conversation.sort_order,
  })))
}
