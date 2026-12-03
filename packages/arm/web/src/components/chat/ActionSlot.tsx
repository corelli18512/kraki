import { t as translate } from '../../i18n';
import { useTranslation } from 'react-i18next';
import { Check, CircleCheck, CircleStop, CircleX, Lock, OctagonX, WifiOff, X } from 'lucide-react';
import type { CardActionState } from '@kraki/protocol';
import type { CardAction } from '../../lib/chat/spine';
import {
  TOOL_TIMER_THRESHOLD_MS, formatToolClock, formatToolDuration, startedAtMs, toolElapsedMs, useTimerFreeze, useToolNow,
} from '../../lib/chat/tool-timer';

export type PermissionDecision = 'approve' | 'deny';

/** Anything the bubble's lower action slot can show: the live card's action
 *  (tool / batch / permission) or a frozen row's (question choices /
 *  terminal outcome). */
export type SlotAction = CardActionState | CardAction;

export interface ActionHandlers {
  onAnswer?: (questionId: string, choice: string) => void;
  onPermission?: (permissionId: string, toolName: string | undefined, decision: PermissionDecision) => void;
}


function argsSummary(toolName: string | undefined, args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  switch ((toolName ?? '').toLowerCase()) {
    case 'shell':
    case 'bash':
      return str(args.command);
    case 'write_file': case 'edit_file': case 'create_file': case 'read_file': case 'view':
      return str(args.path);
    case 'fetch_url':
      return str(args.url);
    default:
      return Object.values(args).map(str).find((v) => !!v && v.length < 200);
  }
}

/**
 * A running tool's leading mark: the spinner, or — once it has run for
 * {@link TOOL_TIMER_THRESHOLD_MS} — a timer pill in its place. With the
 * computer offline the pill stops and shows the offline mark instead.
 */
export function RunningMark({ startedAt, sessionId }: { startedAt?: unknown; sessionId?: string }) {
  const { t } = useTranslation('chat');
  const start = startedAtMs(startedAt);
  const freeze = useTimerFreeze(sessionId);
  const now = useToolNow(start, freeze, TOOL_TIMER_THRESHOLD_MS);
  const elapsed = toolElapsedMs(start, now, freeze);
  if (elapsed === undefined || elapsed < TOOL_TIMER_THRESHOLD_MS) return <span className="kspinner" aria-hidden />;
  const offline = freeze !== undefined;
  const label = offline
    ? t('tool.offlineRanFor', { duration: formatToolDuration(elapsed) })
    : t('tool.runningFor', { duration: formatToolDuration(elapsed) });
  return (
    <span className={`kslot-timer${offline ? ' is-offline' : ''}`} title={label} data-testid="tool-timer">
      {offline ? <WifiOff className="kslot-timer-icon" aria-hidden /> : <span className="kspinner" aria-hidden />}
      <span aria-hidden>{formatToolClock(elapsed)}</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}

export function ActionSlot({ action, handlers, sessionId }: { action: SlotAction; handlers: ActionHandlers; sessionId?: string }) {
  const { t } = useTranslation('chat');
  switch (action.type) {
    case 'tool_start':
    case 'tool_complete': {
      const p = action.payload as { toolName?: string; headline?: string; success?: boolean; startedAt?: string };
      const running = action.type === 'tool_start';
      const ok = p.success !== false;
      return (
        <div className="kslot-tool">
          {running ? <RunningMark startedAt={p.startedAt} sessionId={sessionId} /> : ok
            ? <CircleCheck className="kslot-icon text-green-500" aria-hidden />
            : <CircleX className="kslot-icon text-red-500" aria-hidden />}
          <span className="kslot-tool-name">{p.toolName ?? t('action.tool')}</span>
          {p.headline && <span className="kslot-tool-headline">{p.headline}</span>}
        </div>
      );
    }
    case 'tool_batch': {
      const { running = 0, startedAt } = action.payload as { running?: number; startedAt?: string };
      return (
        <div className="kslot-tool">
          <RunningMark startedAt={startedAt} sessionId={sessionId} />
          <span className="kslot-muted">{t('action.parallel', { count: running })}</span>
        </div>
      );
    }
    case 'permission':
      return <PermissionSlot action={action} handlers={handlers} />;
    case 'question':
      return (
        <div className="kslot-choices">
          {action.choices.map((choice) => (
            <button
              key={choice}
              type="button"
              className="kchoice"
              aria-label={t('action.answer', { choice })}
              onClick={() => handlers.onAnswer?.(action.id, choice)}
            >
              {choice}
            </button>
          ))}
        </div>
      );
    case 'user_abort':
    case 'failed': {
      const failed = action.type === 'failed';
      const detail = 'message' in action ? action.message
        : (action as { payload?: { message?: string } }).payload?.message;
      return (
        <div className={`kslot-outcome ${failed ? 'is-failed' : ''}`}>
          {failed ? <OctagonX className="kslot-icon" aria-hidden /> : <CircleStop className="kslot-icon" aria-hidden />}
          <span className="kslot-outcome-label">{failed ? t('action.turnFailed') : t('action.stopped')}</span>
          {detail && <span className="kslot-outcome-detail">{detail}</span>}
        </div>
      );
    }
    default:
      return null;
  }
}

/** Diff lines for a file-edit permission (Tentacle puts it in `content`). */
function diffLines(args?: Record<string, unknown>, max = 14): string[] | null {
  const content = typeof args?.content === 'string' ? args.content : typeof args?.diff === 'string' ? args.diff : '';
  if (!content) return null;
  const lines = content.split('\n').filter((l) => !l.startsWith('---') && !l.startsWith('+++'));
  const isDiff = lines.some((l) => l.startsWith('+') || l.startsWith('-') || l.startsWith('@@'));
  const shown = (isDiff ? lines : lines.map((l) => `+${l}`));
  return shown.length > max ? [...shown.slice(0, max), translate('chat:action.moreLines', { count: shown.length - max })] : shown;
}

function PermissionSlot({ action, handlers }: { action: Extract<CardActionState, { type: 'permission' }>; handlers: ActionHandlers }) {
  const { t } = useTranslation('chat');
  const p = action.payload as {
    id: string; toolName?: string; description?: string; args?: Record<string, unknown>;
    decision?: string; localPending?: boolean; localError?: string;
  };
  const description = (p.description || t('action.run', { tool: p.toolName ?? t('action.tool') })).trim();
  // Written like a question (Mac/iOS PermissionPromptCopy).
  const title = p.decision || description.endsWith('?') ? description : p.description ? `${description}?` : t('action.runQuestion', { tool: p.toolName ?? t('action.tool') });
  const summary = argsSummary(p.toolName, p.args);
  const decide = (decision: PermissionDecision) => handlers.onPermission?.(p.id, p.toolName, decision);
  const denied = p.decision === 'deny';
  const diff = diffLines(p.args);
  return (
    <div className="kslot-permission">
      <div className="kslot-permission-head">
        <div className="kslot-permission-q">{title}</div>
        {!p.decision && (
          <div className="kslot-permission-caption"><Lock className="kslot-lock" aria-hidden />{t('action.approvalCaption')}</div>
        )}
      </div>
      {diff ? (
        <pre className="kslot-permission-args is-diff" aria-label={t('action.proposedChange')}>
          {diff.map((line, i) => (
            <div key={i} style={{ color: line.startsWith('+') ? '#16a34a' : line.startsWith('-') ? '#dc2626' : undefined }}>{line || ' '}</div>
          ))}
        </pre>
      ) : summary && summary !== description && <div className="kslot-permission-args">{summary}</div>}
      {p.decision && (
        <div className="kslot-permission-outcome">
          <span className={`kperm-outcome ${denied ? 'is-denied' : ''}`}>
            {denied ? <X aria-hidden /> : <Check aria-hidden />}
            {p.decision === 'always_allow' ? t('action.alwaysAllowed') : denied ? t('action.denied') : t('action.approved')}
          </span>
          {p.localPending && <span className="kslot-muted">{t('action.sending')}</span>}
        </div>
      )}
      {p.localError && <div className="kslot-permission-error">{p.localError}</div>}
      {!p.decision && (
        <div className="kslot-permission-buttons">
          <button type="button" className="kchoice kperm-approve" aria-label={t('action.approveLabel')} onClick={() => decide('approve')}><Check aria-hidden />{t('action.approve')}</button>
          <button type="button" className="kchoice kperm-deny" aria-label={t('action.denyLabel')} onClick={() => decide('deny')}><X aria-hidden />{t('action.deny')}</button>
        </div>
      )}
    </div>
  );
}
