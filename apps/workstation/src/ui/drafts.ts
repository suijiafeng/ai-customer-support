// 客服回复草稿：按「客服 + 会话」保存在 sessionStorage（刷新不丢，关掉标签页即清除）。
// 典型场景：两位客服同时接同一位访客，抢输的一方会话从列表里消失、输入框随之卸载，
// 打了一半的回复不能跟着没了。

import type { PendingAttachment } from '../api.js';

const PREFIX = 'assistflow.draft.';
const memory = new Map<string, string>(); // sessionStorage 不可用（隐私模式等）时的兜底

const keyOf = (agentId: string, sessionId: string) => `${PREFIX}${agentId}:${sessionId}`;

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function loadDraft(agentId: string, sessionId: string): string {
  const key = keyOf(agentId, sessionId);
  try {
    return storage()?.getItem(key) ?? memory.get(key) ?? '';
  } catch {
    return memory.get(key) ?? '';
  }
}

export function saveDraft(agentId: string, sessionId: string, text: string): void {
  const key = keyOf(agentId, sessionId);
  if (!text.trim()) {
    clearDraft(agentId, sessionId);
    return;
  }
  memory.set(key, text);
  try {
    storage()?.setItem(key, text);
  } catch {
    // 配额满等：内存里那份仍可用
  }
}

export function clearDraft(agentId: string, sessionId: string): void {
  const key = keyOf(agentId, sessionId);
  memory.delete(key);
  try {
    storage()?.removeItem(key);
  } catch {}
}

interface AttachmentDraft {
  attachments: PendingAttachment[];
  sending: boolean;
}

// 图片可能占满 Web Storage，只在当前标签页的内存中保留。发送状态也归属于会话，
// 这样切回仍在发送的会话时，不会把同一批附件再发一遍。
const emptyAttachmentDraft: AttachmentDraft = { attachments: [], sending: false };
const attachmentDrafts = new Map<string, AttachmentDraft>();
const attachmentDraftListeners = new Set<() => void>();

export function getAttachmentDraft(agentId: string, sessionId: string | null): AttachmentDraft {
  return sessionId ? attachmentDrafts.get(keyOf(agentId, sessionId)) ?? emptyAttachmentDraft : emptyAttachmentDraft;
}

export function updateAttachmentDraft(
  agentId: string,
  sessionId: string,
  update: (draft: AttachmentDraft) => AttachmentDraft,
): void {
  const key = keyOf(agentId, sessionId);
  const draft = update(getAttachmentDraft(agentId, sessionId));
  if (draft.attachments.length || draft.sending) attachmentDrafts.set(key, draft);
  else attachmentDrafts.delete(key);
  attachmentDraftListeners.forEach((listener) => listener());
}

export function subscribeToAttachmentDrafts(listener: () => void): () => void {
  attachmentDraftListeners.add(listener);
  return () => { attachmentDraftListeners.delete(listener); };
}
