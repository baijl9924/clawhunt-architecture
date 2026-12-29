import type { StatusTag } from './statusProtocol'

export const MUSE_CONTROL_REQUEST_CHANNEL = 'bothub:muse-control:request'
export const MUSE_CONTROL_RESULT_CHANNEL = 'bothub:muse-control:result'

export type MuseControlStatusTag = StatusTag

export interface MuseControlBotView {
  botId: string
  accountId: string
  name: string
  groupId: string
  groupName: string
  status: string
  statusDetail?: string
  dormant: boolean
  typing: boolean
  busy: boolean
  messageCount: number
  lastMessageAt?: number
  lastRole?: 'user' | 'bot'
  lastTextPreview?: string
  lastStatusTag?: MuseControlStatusTag | null
  needsHuman?: { reason: string; messageId: string; at: number } | null
}

export interface MuseControlMessageView {
  id: string
  role: 'user' | 'bot'
  text: string
  createdAt?: number
  streaming?: boolean
  failed?: boolean
  statusTag?: MuseControlStatusTag | null
}

export interface MuseControlEscalationView {
  botId: string
  accountId: string
  name: string
  groupId: string
  groupName: string
  kind: 'escalate' | 'need_human'
  reason: string
  messageId?: string
  at: number
  lastReply?: string
}

export interface MuseControlGroupView {
  id: string
  name: string
  count: number
  statuses: Record<string, number>
}

export type MuseControlRequest =
  | { op: 'list_muses'; status?: string; group?: string; dormant?: boolean }
  | { op: 'list_groups' }
  | { op: 'get_messages'; target: string; limit?: number }
  | { op: 'wake_muse'; target: string; waitOnlineMs?: number }
  | { op: 'sleep_muse'; target: string }
  | { op: 'send_prompt'; target: string; text: string; newSession?: boolean; wait?: boolean; timeoutMs?: number }
  | { op: 'cancel_run'; target: string }
  | { op: 'list_escalations' }
  | { op: 'muse_rpc'; target: string; method: string; params?: Record<string, unknown> }
  | { op: 'fs_list'; target: string; path?: string }
  | { op: 'fs_read'; target: string; path: string; offset?: number; maxBytes?: number; chunkSize?: number }
  | {
      op: 'fs_write'
      target: string
      path: string
      data_base64: string
      overwrite?: boolean
      append?: boolean
      create_parent?: boolean
    }
  | { op: 'refresh_quota'; target: string }
  | { op: 'get_proxy'; target: string }
  | { op: 'set_proxy'; target: string; config: Record<string, unknown>; disconnectFirst?: boolean }
  | { op: 'list_proxy_pool' }
  | { op: 'test_proxy_pool'; ids?: string[] }
  | { op: 'import_proxy_pool'; rawText: string; defaultMode?: 'http' | 'https' | 'socks5' }

export type MuseControlErrorCode =
  | 'not_found'
  | 'offline'
  | 'busy'
  | 'invalid_request'
  | 'unavailable'
  | 'timeout'
  | 'session_failed'
  | 'send_failed'
  | 'error'

export type MuseControlReplyStatus =
  | 'pending'
  | 'completed'
  | 'timed_out'
  | 'no_reply'
  | 'session_changed'
  | 'cancelled'
  | 'error'

export type MuseControlResponse =
  | { op: 'list_muses'; ok: true; muses: MuseControlBotView[]; summary: { total: number; online: number; dormant: number; typing: number } }
  | { op: 'get_messages'; ok: true; botId: string; accountId: string; name: string; status: string; dormant: boolean; typing: boolean; messages: MuseControlMessageView[]; lastStatusTag: MuseControlStatusTag | null }
  | { op: 'wake_muse'; ok: true; botId: string; accountId: string; status: string; dormant: boolean }
  | { op: 'sleep_muse'; ok: true; botId: string; accountId: string; status: string; dormant: boolean }
  | {
      op: 'send_prompt'
      ok: true
      botId: string
      accountId: string
      messageId?: string
      outboxItemId?: string
      sessionId?: string
      delivery: 'accepted' | 'queued'
      accepted: boolean
      queued: boolean
      replyStatus: MuseControlReplyStatus
      replyError?: string
      waited: boolean
      timedOut: boolean
      replyMessageId?: string
      reply?: string
      statusTag?: MuseControlStatusTag | null
      durationMs: number
    }
  | { op: 'cancel_run'; ok: true; botId: string; accountId: string; cancelled: boolean }
  | { op: 'list_escalations'; ok: true; escalations: MuseControlEscalationView[] }
  | { op: 'list_groups'; ok: true; groups: MuseControlGroupView[] }
  | { op: 'muse_rpc'; ok: true; accountId: string; method: string; data: unknown }
  | { op: 'fs_list'; ok: true; accountId: string; path: string; data: unknown }
  | { op: 'fs_read'; ok: true; accountId: string; path: string; bytes: number; eof: boolean; data_base64: string }
  | { op: 'fs_write'; ok: true; accountId: string; path: string; data: unknown }
  | { op: 'refresh_quota'; ok: true; accountId: string; quota: unknown; liveStatus?: unknown }
  | { op: 'get_proxy'; ok: true; accountId: string; proxy: unknown }
  | { op: 'set_proxy'; ok: true; accountId: string; proxy: unknown }
  | { op: 'list_proxy_pool'; ok: true; items: unknown[] }
  | { op: 'test_proxy_pool'; ok: true; results: Record<string, unknown> }
  | { op: 'import_proxy_pool'; ok: true; result: unknown }
  | { op: MuseControlRequest['op']; ok: false; code: MuseControlErrorCode; message: string; messageId?: string }

export interface MuseControlBridge {
  onRequest(listener: (request: MuseControlRequest) => Promise<MuseControlResponse> | MuseControlResponse): () => void
}
