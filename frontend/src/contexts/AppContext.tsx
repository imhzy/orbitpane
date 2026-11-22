import React, { createContext, useContext } from 'react';
import type {
  Conversation, Provider, DirItem, ModelOption, PermissionMode, ProviderBadge, ToastKind,
} from '../lib/types';
import type { Message } from '../lib/types';
import type { ShowToastOptions } from '../hooks/useToasts';
import type { AppPreferences, SettingsSection } from '../lib/preferences';

/** A queued confirmation. `id` de-duplicates repeated requests. */
export interface ConfirmRequest {
  id: string;
  title: string;
  description: string;
  confirmText?: string;
  cancelText?: string;
  variant?: 'default' | 'destructive';
  onConfirm: () => void;
  onCancel?: () => void;
}

export interface AppContextType {
  // Theme
  theme: 'dark' | 'light';
  toggleTheme: () => void;
  preferences: AppPreferences;
  updatePreferences: (patch: Partial<AppPreferences>) => void;
  settingsSection: SettingsSection | null;
  settingsProjectId: number | null;
  openSettings: (section?: SettingsSection, projectId?: number) => void;
  closeSettings: () => void;
  pushNotifications: { enabled: boolean; busy: boolean; toggle: () => Promise<void> };

  // Toast
  showToast: (msg: string, kind?: ToastKind, options?: ShowToastOptions) => void;

  // Confirmation dialogs share one queued instance.
  requestConfirm: (request: ConfirmRequest) => void;

  // Drawer / Sidebar
  isDrawerOpen: boolean;
  setIsDrawerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  drawerMode: 'sessions' | 'create';
  setDrawerMode: React.Dispatch<React.SetStateAction<'sessions' | 'create'>>;
  showProjectHome: () => void;
  /** Returns false when a dirty create form keeps the drawer open for confirmation. */
  requestCloseDrawer: () => boolean;
  activeTaskCount: number;

  // Command Palette
  isCmdPaletteOpen: boolean;
  setIsCmdPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;

  // Conversations (from useConversations)
  conversations: Conversation[];
  isConversationsLoading: boolean;
  isReorderingConversations: boolean;
  reorderConversations: (ids: number[]) => Promise<boolean>;
  activeConv: Conversation | null;
  setActiveConv: (conv: Conversation | null) => void;
  deleteConversation: (e: React.MouseEvent, convId: number) => void;
  createConversation: (mode?: Conversation['work_mode']) => void;
  isCreatingConversation: boolean;
  loadConversations: (isInitial?: boolean) => Promise<Conversation | null> | void;
  selectConversation: (conv: Conversation) => void;
  updateConversation: (
    id: number,
    values: Partial<Pick<Conversation, 'name' | 'path' | 'provider' | 'is_pinned' | 'is_archived' | 'preferred_model' | 'permission_mode' | 'draft'>>,
    options?: { silent?: boolean },
  ) => Promise<Conversation | null>;

  // Workspace editing
  editingConvId: number | null;
  editingConvSurface: 'header' | 'sidebar';
  setEditingConvId: (id: number | null) => void;
  editingConvName: string;
  setEditingConvName: (name: string) => void;
  startEditingConv: (conv: Conversation, surface: 'header' | 'sidebar') => void;
  saveConvName: (convId: number, name?: string) => void;

  // Providers & Models
  providers: Provider[];
  defaultProvider: string;
  serverDefaultProvider: string;
  selectedProvider: string;
  setSelectedProvider: (provider: string) => void;
  selectedPermissionMode: PermissionMode;
  setSelectedPermissionMode: (mode: PermissionMode) => void;
  models: ModelOption[];
  selectedModel: string;
  setSelectedModel: (model: string) => void;
  loadModels: (providerId?: string) => void;
  loadProviders: () => void;
  getProviderBadge: (providerId?: string, providersCatalog?: Provider[]) => ProviderBadge;
  formatModelName: (id: string) => string;

  // File System (Create Workspace)
  workspaceRoots: string[];
  defaultWorkspaceRoot: string;
  currentPath: string;
  setCurrentPath: (path: string) => void;
  items: DirItem[];
  selectedDir: string;
  setSelectedDir: (dir: string) => void;
  newConvName: string;
  setNewConvName: (name: string) => void;
  loadDir: (path: string) => void;
  getBreadcrumbParts: (pathStr: string) => { name: string; fullPath: string }[];

  // Chat & WebSocket (from useWebSocket)
  messages: Message[];
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  isHistoryLoading: boolean;
  clearMessages: () => void;
  summarizeMessages: () => void;
  isConnected: boolean;
  isReconnecting: boolean;
  connectWebSocket: (conv: Conversation, forceReconnection: boolean) => void;
  disconnectCurrentSocket: () => void;
  activeConvRef: React.MutableRefObject<Conversation | null>;
  isExporting: boolean;
  exportConversationAsImage: () => Promise<void>;
  
  // Others
  historyRequestRef: React.MutableRefObject<number>;
  isAgentThinking: boolean;
  isAgentThinkingRef: React.MutableRefObject<boolean>;
  pendingSendMessagesRef: React.MutableRefObject<Map<number, Array<{ content: string; model: string; provider: string }>>>;
  loadHistory: (convId: number, silent?: boolean) => Promise<Message[] | null> | void;
  socketRef: React.MutableRefObject<WebSocket | null>;
  socketConversationIdRef: React.MutableRefObject<number | null>;
}

export const AppContext = createContext<AppContextType | null>(null);

export function useAppContext() {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useAppContext must be used within an AppProvider');
  }
  return context;
}
