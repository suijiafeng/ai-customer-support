import type { Message } from '@assistflow/shared';
import { fmtTime } from '@assistflow/shared';

// 后端基地址：默认与工作台同源（留空）；独立部署时通过 VITE_API_BASE 指向 server 域名
export const API = import.meta.env.VITE_API_BASE || '';
// SSE 专用基地址：Vercel 等边缘代理会切断长连接，需直连后端；未配置时回退到 API
export const SSE_BASE = import.meta.env.VITE_SSE_BASE || API;

export { fmtTime };

export const newId = () => crypto.randomUUID();

/** UI 用消息：在服务端 actor/role 基础上统一补出 from 区分左右 */
export type UiMessage = Message & { from: string };

export type AgentRole = 'agent' | 'admin';

export interface AgentIdentity {
  id: string;
  name: string;
  role?: AgentRole;
}

/** 换取 60s SSE 短票据，供 EventSource ?ticket= 使用（避免长效 JWT 进 URL/日志） */
export async function fetchSseTicket(): Promise<string> {
  const data = await requestJson<{ ticket: string }>('/api/auth/sse-ticket', { method: 'POST' });
  return data.ticket;
}

/**
 * 「请重新核对身份」信号：遇到 403、SSE 推来 role / revoked 事件时发出，
 * App 监听后调用 GET /api/auth/me，把被管理员改过的角色同步到界面（失效则回登录页）。
 */
export const AUTH_RECHECK_EVENT = 'assistflow:auth-recheck';
export function requestAuthRecheck() {
  try { window.dispatchEvent(new Event(AUTH_RECHECK_EVENT)); } catch {}
}

/** 服务端当前认定的身份（角色以账号当前值为准） */
export async function fetchMe(): Promise<AgentIdentity> {
  const data = await requestJson<{ agent: AgentIdentity }>('/api/auth/me');
  return data.agent;
}

export class ApiError extends Error {
  status: number;
  /** 429 时服务端给出的剩余等待秒数（Retry-After），没有则为 0 */
  retryAfter: number;
  constructor(message: string, status: number, retryAfter = 0) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

function readRetryAfter(response: Response, data: any): number {
  const fromBody = Number(data?.data?.retryAfter);
  if (Number.isFinite(fromBody) && fromBody > 0) return Math.ceil(fromBody);
  const fromHeader = Number(response.headers.get('retry-after'));
  return Number.isFinite(fromHeader) && fromHeader > 0 ? Math.ceil(fromHeader) : 0;
}

export async function requestJson<T = any>(url: string, options?: RequestInit): Promise<T> {
  const token = getToken();
  const headers = new Headers(options?.headers);
  if (token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(`${API}${url}`, { ...options, headers });
  const data = await response.json().catch(() => null);
  // 登录接口本身的 401 是「密码错误」，其余（含 /api/auth/me、sse-ticket）都表示登录态已失效
  if (response.status === 401 && url !== '/api/auth/login') {
    // 登录态失效（停用 / 删除 / 改密码 / 过期）：清空并回到登录页
    clearAuth();
    window.location.reload();
  }
  // 403：可能是角色刚被降级，界面还停在旧权限。让 App 去服务端核对一次身份
  if (response.status === 403 && !url.startsWith('/api/auth/')) requestAuthRecheck();
  if (!response.ok || !data) {
    throw new ApiError(
      data?.msg || data?.error || `request failed: ${response.status}`,
      response.status,
      response.status === 429 ? readRetryAfter(response, data) : 0,
    );
  }
  return (data?.data ?? data) as T;
}

// 登录态：JWT 与客服身份存 localStorage，所有客服侧请求带 Authorization
const TOKEN_KEY = 'assistflow-token';
const AGENT_KEY = 'assistflow-agent';
const LOGIN_AT_KEY = 'assistflow-login-at';

export function getToken(): string | null {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}

export function getStoredAgent(): AgentIdentity | null {
  try {
    const raw = localStorage.getItem(AGENT_KEY);
    return raw ? (JSON.parse(raw) as AgentIdentity) : null;
  } catch { return null; }
}

export function saveAuth(token: string, agent: AgentIdentity) {
  try {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(AGENT_KEY, JSON.stringify(agent));
    localStorage.setItem(LOGIN_AT_KEY, new Date().toISOString());
  } catch {}
}

/** 只更新本地缓存的身份（角色 / 姓名），保留现有令牌 */
export function updateStoredAgent(agent: AgentIdentity) {
  try { localStorage.setItem(AGENT_KEY, JSON.stringify(agent)); } catch {}
}

/** 换上新令牌（本人改完密码后服务端会下发一枚新的） */
export function replaceToken(token: string) {
  try { localStorage.setItem(TOKEN_KEY, token); } catch {}
}

export function getLoginAt(): string | null {
  try { return localStorage.getItem(LOGIN_AT_KEY); } catch { return null; }
}

export function clearAuth() {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(AGENT_KEY);
    localStorage.removeItem(LOGIN_AT_KEY);
  } catch {}
}

export async function login(agentNo: string, password: string): Promise<AgentIdentity> {
  const data = await requestJson<{ token: string; agent: AgentIdentity }>('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentNo, password }),
  });
  saveAuth(data.token, data.agent);
  return data.agent;
}

// 服务端消息字段是 actor/role，统一补出 from 供 UI 区分左右
export function normalizeMessages(list: Message[] = []): UiMessage[] {
  return list.map((m) => ({ ...m, from: (m as any).from || m.actor || 'system' }));
}

// ---- 意图代码 → 人话 ----
// FAQ / 流程意图（与 server data/faqs.json 及 chat.service 的取值对应）
const INTENT_TEXT: Record<string, string> = {
  pricing: '咨询项目报价',
  services: '咨询服务内容',
  portfolio: '想看过往作品案例',
  collaboration: '咨询合作流程',
  availability: '询问近期档期',
  contact: '想获取联系方式',
  about: '想了解开发者',
  tech_stack: '咨询技术栈',
  hiring: '招聘 / 工作机会',
  human_handoff: '要求人工客服',
  inquiry_status: '查询咨询进度',
  out_of_scope: '问题超出服务范围',
  general: '一般咨询',
  duplicate: '重复发送相同消息',
  agent_conversation: '人工接待中的对话',
  agent_tool: '查询与业务办理',
  testing: '测试性提问',
};

// 闲聊子意图（chat.service 以 small_talk: 前缀上报）
const SMALL_TALK_TEXT: Record<string, string> = {
  greeting: '打招呼',
  bye: '道别',
  thanks: '表达感谢',
  praise: '夸赞',
  mood: '倾诉情绪',
  joke: '开玩笑',
  chitchat: '闲聊',
  ack: '简单附和',
  emoji_only: '只发了表情',
  meaningless: '无明确含义的消息',
  poke: '随口试探',
  testing: '测试性提问',
  who_are_you: '询问助手身份',
};

/** 把意图代码翻译成访客的真实来意；未知代码原样展示以便排查 */
export function intentText(intent?: string | null): string {
  if (!intent) return '—';
  if (intent.startsWith('small_talk:')) {
    const sub = intent.slice('small_talk:'.length);
    return SMALL_TALK_TEXT[sub] ? `闲聊 · ${SMALL_TALK_TEXT[sub]}` : '闲聊';
  }
  return INTENT_TEXT[intent] || intent;
}

export interface PendingAttachment {
  id: string;
  dataUrl: string;
  name: string;
  type: string;
}

// 图片附件：转 data URL，供发送使用
export function fileToDataUrl(file: File): Promise<PendingAttachment> {
  return new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () =>
      resolve({ id: newId(), dataUrl: r.result as string, name: file.name || 'image', type: file.type });
    r.readAsDataURL(file);
  });
}

export const MAX_ATTACHMENTS = 4;
export const MAX_IMAGE_BYTES = 750 * 1024;
