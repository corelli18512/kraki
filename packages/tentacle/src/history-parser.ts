/**
 * History parser — converts Copilot SDK events.jsonl into Kraki protocol messages.
 *
 * Used during import to backfill conversation history so the arm can display
 * the full session context from before Kraki attached.
 *
 * Reads events.jsonl line by line (streaming) to handle large files.
 * Caps output at MAX_BACKFILL_MESSAGES most recent messages.
 */

import { existsSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger } from './logger.js';

const logger = createLogger('history-parser');

/** Max messages to backfill from events.jsonl (most recent kept). */
const MAX_BACKFILL_MESSAGES = 500;

// ── SDK event types we care about ───────────────────────

interface SdkEvent {
  type: string;
  data: Record<string, unknown>;
  id?: string;
  timestamp?: string;
  /** Set on events of a subagent (task tool): the id of its dispatching tool
   *  call. The root agent's events never carry it. */
  agentId?: string;
}

/**
 * Parse one events.jsonl line into an event, or null when it is not one.
 * The file is written by another program (Copilot CLI) and can hold torn or
 * unexpected rows; valid JSON is not enough (`null`, arrays, rows without
 * `data`), and a bad row must never stop an import or the live watcher.
 */
export function parseEventLine(line: string): SdkEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const event = parsed as Record<string, unknown>;
  if (typeof event.type !== 'string') return null;
  const data = event.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  return {
    type: event.type,
    data: data as Record<string, unknown>,
    ...(typeof event.id === 'string' && { id: event.id }),
    ...(typeof event.timestamp === 'string' && { timestamp: event.timestamp }),
    ...(typeof event.agentId === 'string' && event.agentId && { agentId: event.agentId }),
  };
}

/** {@link convertEvent} for untrusted rows: a row of the right shape whose
 *  fields have unexpected types is skipped instead of throwing. */
export function convertEventSafely(
  event: SdkEvent,
  meta: ParsedSessionMeta,
): { type: string; payload: string; ts: string } | null {
  try {
    return convertEvent(event, event.timestamp ?? new Date().toISOString(), meta);
  } catch {
    return null;
  }
}

// ── Converted message format (matches SessionManager's LoggedMessage) ──

export interface BackfilledMessage {
  seq: number;
  type: string;
  payload: string; // JSON-stringified payload
  ts: string;
}

// ── Session metadata extracted from events.jsonl ────────

export interface ParsedSessionMeta {
  model?: string;
  cwd?: string;
  gitRoot?: string;
  branch?: string;
  repository?: string;
}

// ── Parser ──────────────────────────────────────────────

/**
 * Parse a Copilot SDK events.jsonl file into Kraki protocol messages.
 * Returns up to MAX_BACKFILL_MESSAGES most recent messages and session metadata.
 */
export function parseEventsFile(eventsPath: string): {
  messages: BackfilledMessage[];
  meta: ParsedSessionMeta;
} {
  if (!existsSync(eventsPath)) {
    return { messages: [], meta: {} };
  }

  const messages: BackfilledMessage[] = [];
  const meta: ParsedSessionMeta = {};
  let seq = 0;

  // Stream line by line using a buffer to handle large files
  const content = readFileChunked(eventsPath);

  for (const line of content.split('\n')) {
    if (!line.trim()) continue;

    const event = parseEventLine(line);
    if (!event) continue; // skip corrupt or unexpected lines
    const converted = convertEventSafely(event, meta);
    if (converted) {
      seq++;
      messages.push({ seq, ...converted });
    }
  }

  // Keep only the most recent messages
  if (messages.length > MAX_BACKFILL_MESSAGES) {
    const trimmed = messages.slice(messages.length - MAX_BACKFILL_MESSAGES);
    // Re-number seq starting from 1
    for (let i = 0; i < trimmed.length; i++) {
      trimmed[i].seq = i + 1;
    }
    return { messages: trimmed, meta };
  }

  return { messages, meta };
}

/**
 * Parse events.jsonl from a session directory.
 */
export function parseSessionHistory(sessionDir: string): {
  messages: BackfilledMessage[];
  meta: ParsedSessionMeta;
} {
  return parseEventsFile(join(sessionDir, 'events.jsonl'));
}

// ── Event conversion (exported for use by events-watcher) ───

export function convertEvent(
  event: SdkEvent,
  ts: string,
  meta: ParsedSessionMeta,
): { type: string; payload: string; ts: string } | null {
  switch (event.type) {
    case 'session.start': {
      // Extract metadata, don't emit a message
      const ctx = event.data.context as Record<string, string> | undefined;
      if (event.data.selectedModel) meta.model = event.data.selectedModel as string;
      if (ctx?.cwd) meta.cwd = ctx.cwd;
      if (ctx?.gitRoot) meta.gitRoot = ctx.gitRoot;
      if (ctx?.branch) meta.branch = ctx.branch;
      if (ctx?.repository) meta.repository = ctx.repository;
      return null;
    }

    case 'user.message': {
      const content = event.data.content as string ?? '';
      // Use transformedContent if available (has system context stripped)
      return {
        type: 'user_message',
        payload: JSON.stringify({ content }),
        ts,
      };
    }

    case 'assistant.message': {
      // A subagent's prose is its own work (it reports back through the task
      // tool's result), never a reply of the parent — as in the live adapter.
      if (event.agentId) return null;
      const content = event.data.content as string ?? '';
      if (!content) return null; // skip empty messages (SDK sends these before tool calls)
      return {
        type: 'agent_message',
        payload: JSON.stringify({ content }),
        ts,
      };
    }

    case 'tool.execution_start': {
      const toolName = event.data.toolName as string ?? 'unknown';
      const args = (event.data.arguments ?? event.data.args ?? {}) as Record<string, unknown>;
      const toolCallId = event.data.toolCallId as string | undefined;
      return {
        type: 'tool_start',
        // The event's own time, so a watched session's running tool shows its real age.
        payload: JSON.stringify({ toolName, args, toolCallId, ...(event.agentId && { parentToolCallId: event.agentId }), ...(event.timestamp && { startedAt: ts }) }),
        ts,
      };
    }

    case 'tool.execution_complete': {
      const toolName = event.data.toolName as string ?? 'unknown';
      const toolCallId = event.data.toolCallId as string | undefined;
      const success = event.data.success as boolean | undefined;
      const rawResult = event.data.result;
      const resultObj = typeof rawResult === 'object' && rawResult !== null
        ? rawResult as Record<string, unknown>
        : null;
      const result = resultObj?.content as string
        ?? (typeof rawResult === 'string' ? rawResult : (event.data.output as string ?? ''));

      // Extract model from the first tool completion that has it
      if (!meta.model && event.data.model) {
        meta.model = event.data.model as string;
      }

      return {
        type: 'tool_complete',
        payload: JSON.stringify({
          toolName,
          args: {},
          result: result.slice(0, 5000), // Cap result size for backfill
          toolCallId,
          success,
          ...(event.agentId && { parentToolCallId: event.agentId }),
        }),
        ts,
      };
    }

    case 'assistant.turn_end': {
      // A subagent's turn boundary is not the parent's.
      if (event.agentId) return null;
      return {
        type: 'idle',
        payload: JSON.stringify({}),
        ts,
      };
    }

    // Skip events that don't map to Kraki messages
    case 'assistant.message_delta':
    case 'assistant.turn_start':
    case 'hook.start':
    case 'hook.end':
    case 'subagent.started':
    case 'session.idle':
    case 'session.shutdown':
    case 'session.info':
    case 'session.warning':
    case 'session.task_complete':
    case 'assistant.usage':
    case 'session.title_changed':
      return null;

    default:
      // Unknown event type — skip
      return null;
  }
}

// ── File reading helper ─────────────────────────────────

function readFileChunked(filePath: string): string {
  // For files under 10MB, just read the whole thing
  const stat = statSync(filePath);
  if (stat.size <= 10 * 1024 * 1024) {
    const fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(stat.size);
    readSync(fd, buf, 0, stat.size, 0);
    closeSync(fd);
    return buf.toString('utf8');
  }

  // For larger files, read in chunks
  logger.info({ filePath, size: stat.size }, 'Large events.jsonl — reading in chunks');
  const fd = openSync(filePath, 'r');
  const chunks: Buffer[] = [];
  const chunkSize = 1024 * 1024; // 1MB chunks
  let offset = 0;

  while (offset < stat.size) {
    const readSize = Math.min(chunkSize, stat.size - offset);
    const buf = Buffer.alloc(readSize);
    readSync(fd, buf, 0, readSize, offset);
    chunks.push(buf);
    offset += readSize;
  }

  closeSync(fd);
  return Buffer.concat(chunks).toString('utf8');
}
