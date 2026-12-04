/**
 * The coding agents on this PC, as found by the built-in Kraki
 * (`kraki agents --json`) — the Windows twin of Kraki for Mac's
 * LocalAgentsPanel: installed agents only, each with its state and hint, and
 * every supported agent one click away in "Supported agents".
 */
import { t } from '../../i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentCheckEvent, BuiltInBridge } from '../../lib/desktop';
import { useDesktopSheet } from './useDesktopSheet';
import './desktop-setup.css';

export type AgentStatus = 'checking' | 'ready' | 'needs_login' | 'not_installed' | 'error';

export interface AgentResult {
  id: string;
  name: string;
  status: AgentStatus;
  version?: string;
  models: number;
  hint?: string;
  installUrl?: string;
  /** Set when the installed version is older than Kraki has been tested with. */
  minVersion?: string;
}

export const AGENT_CATALOG = [
  { id: 'claude', name: 'Claude Code', maker: 'Anthropic', blurbKey: 'agents.claudeBlurb', detectKey: 'agents.claudeDetect', installUrl: 'https://code.claude.com/docs/en/quickstart' },
  { id: 'codex', name: 'Codex', maker: 'OpenAI', blurbKey: 'agents.codexBlurb', detectKey: 'agents.codexDetect', installUrl: 'https://github.com/openai/codex#readme' },
  { id: 'copilot', name: 'GitHub Copilot CLI', maker: 'GitHub', blurbKey: 'agents.copilotBlurb', detectKey: 'agents.copilotDetect', installUrl: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli' },
  { id: 'pi', name: 'Pi', maker: 'Earendil', blurbKey: 'agents.piBlurb', detectKey: 'agents.piDetect', installUrl: 'https://github.com/earendil-works/pi#readme' },
] as const;

/** Hints from the CLI say "Terminal" (macOS wording); Windows has terminals. */
const windowsHint = (hint?: string) => hint?.replace(/\bin Terminal\b/g, 'in a terminal');

/** Run the check; results update as each agent reports. */
export function useAgentsCheck(builtIn: BuiltInBridge) {
  const [agents, setAgents] = useState<Map<string, AgentResult>>(new Map());
  const [running, setRunning] = useState(false);
  const [hasResults, setHasResults] = useState(false);
  const runId = useRef(0);

  const run = useCallback(() => {
    const id = ++runId.current;
    setRunning(true);
    setAgents((prev) => {
      const next = new Map(prev);
      for (const [k, a] of next) if (a.status !== 'not_installed') next.set(k, { ...a, status: 'checking' });
      return next;
    });
    void builtIn.checkAgents((e: AgentCheckEvent) => {
      if (id !== runId.current) return;
      if (e.event === 'checking') {
        setAgents((prev) => new Map(prev).set(e.id, { ...(prev.get(e.id) ?? { models: 0 }), id: e.id, name: e.name, status: 'checking' }));
      } else if (e.event === 'agent') {
        setAgents((prev) => new Map(prev).set(e.id, { id: e.id, name: e.name, status: e.status, version: e.version, models: e.models, hint: windowsHint(e.hint), installUrl: e.installUrl, minVersion: e.minVersion }));
      }
    }).finally(() => {
      if (id !== runId.current) return;
      setRunning(false);
      setHasResults(true);
    });
  }, [builtIn]);

  useEffect(() => { run(); return () => { runId.current++; }; }, [run]);

  const all = [...agents.values()];
  const installed = all.filter((a) => a.status !== 'not_installed');
  const readyCount = all.filter((a) => a.status === 'ready').length;
  return { agents, installed, readyCount, running, hasResults, run };
}

const loginHintKeys = {
  claude: 'desktop:agents.loginClaude',
  codex: 'desktop:agents.loginCodex',
  copilot: 'desktop:agents.loginCopilot',
  pi: 'desktop:agents.loginPi',
} as const;

export function detailLine(a: AgentResult): string | null {
  const line = baseDetailLine(a);
  return line && a.minVersion && a.status !== 'not_installed'
    ? t('desktop:agents.olderThanTested', { base: line, min: a.minVersion })
    : line;
}

function baseDetailLine(a: AgentResult): string | null {
  switch (a.status) {
    case 'checking': return null;
    case 'ready': return t('desktop:agents.models', { count: a.models });
    case 'needs_login': {
      const key = loginHintKeys[a.id as keyof typeof loginHintKeys];
      return t('desktop:agents.login', { hint: key ? t(key) : (a.hint ?? '') }).trim();
    }
    case 'not_installed': return t('desktop:agents.notInstalled');
    case 'error': return a.hint ?? t('desktop:agents.couldNotStart');
  }
}

export function StatusIcon({ status }: { status: AgentStatus }) {
  const { t } = useTranslation('desktop');
  if (status === 'checking') return <span className="ds-spinner ds-spinner-mini" aria-label={t('agents.checkingLabel')} />;
  if (status === 'ready') {
    return (
      <svg className="ds-icon ds-icon-ready" viewBox="0 0 16 16" aria-label={t('agents.ready')}><circle cx="8" cy="8" r="7.5" /><path d="M4.6 8.3l2.2 2.2 4.6-4.8" fill="none" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
    );
  }
  if (status === 'not_installed') {
    return <svg className="ds-icon ds-icon-dashed" viewBox="0 0 16 16" aria-label={t('agents.notInstalled')}><circle cx="8" cy="8" r="6.5" /></svg>;
  }
  return (
    <svg className="ds-icon ds-icon-warn" viewBox="0 0 16 16" aria-label={t('agents.attention')}><circle cx="8" cy="8" r="7.5" /><path d="M8 4.2v4.6" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" /><circle cx="8" cy="11.4" r="1" fill="#fff" /></svg>
  );
}

type Check = ReturnType<typeof useAgentsCheck>;

export function AgentsPanel({ check }: { check: Check }) {
  const { t } = useTranslation('desktop');
  const [catalogOpen, setCatalogOpen] = useState(false);
  const closeCatalog = useCallback(() => setCatalogOpen(false), []);
  const summary = check.running ? t('agents.checking')
    : check.readyCount === 0 ? (check.installed.length === 0 ? '' : t('agents.noneReady'))
      : t('agents.readyCount', { count: check.readyCount });

  return (
    <div className="ds-agents">
      {!check.hasResults && check.installed.length === 0 ? (
        <div className="ds-agents-loading"><span className="ds-spinner" /> {t('agents.looking')}</div>
      ) : check.installed.length === 0 ? (
        <div className="ds-agents-none" data-testid="desktop-agents-none">
          <div className="ds-strong">{t('agents.noneFound')}</div>
          <div className="ds-muted">{t('agents.installHelp')}</div>
          <button type="button" className="ds-button ds-button-small" onClick={() => setCatalogOpen(true)}>{t('agents.choose')}</button>
        </div>
      ) : (
        <div>
          {check.installed.map((a, i) => (
            <div key={a.id}>
              {i > 0 && <div className="ds-divider" />}
              <div className="ds-agent" data-testid={`desktop-agent-${a.id}`}>
                <StatusIcon status={a.status} />
                <div className="ds-agent-text">
                  <div><span className="ds-agent-name">{a.name}</span>{a.version && <span className="ds-agent-version">{a.version}</span>}</div>
                  {detailLine(a) && <div className={a.status === 'ready' ? 'ds-agent-detail ds-agent-detail-ready' : 'ds-agent-detail'}>{detailLine(a)}</div>}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="ds-agents-footer">
        <span className="ds-muted">{summary}</span>
        <span className="ds-spacer" />
        {check.installed.length > 0 && (
          <button type="button" className="ds-link" onClick={() => setCatalogOpen(true)}>{t('agents.supported')}</button>
        )}
        <button type="button" className="ds-button ds-button-small" disabled={check.running} onClick={check.run}>{t('agents.checkAgain')}</button>
      </div>
      {catalogOpen && <SupportedAgentsSheet check={check} onClose={closeCatalog} />}
    </div>
  );
}

function SupportedAgentsSheet({ check, onClose }: { check: Check; onClose: () => void }) {
  const { t } = useTranslation('desktop');
  const sheet = useDesktopSheet(onClose);
  return (
    <div className="ds-sheet-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={sheet} tabIndex={-1} className="ds-sheet" role="dialog" aria-modal="true" aria-label={t('agents.supportedTitle')}>
        <div className="ds-sheet-title">{t('agents.supportedTitle')}</div>
        <div className="ds-muted ds-sheet-detail">{t('agents.supportedHelp')}</div>
        <div>
          {AGENT_CATALOG.map((entry, i) => {
            const a = check.agents.get(entry.id);
            const status: AgentStatus = a?.status ?? 'checking';
            const line = !a || status === 'checking' ? t('agents.checking')
              : status === 'not_installed' ? t('agents.notInstalledHere')
                : t('agents.installed', { version: a.version ? ` ${a.version}` : '', detail: detailLine(a) ?? '' });
            return (
              <div key={entry.id}>
                {i > 0 && <div className="ds-divider" />}
                <div className="ds-catalog-row">
                  <StatusIcon status={status} />
                  <div className="ds-agent-text">
                    <div><span className="ds-agent-name">{entry.name}</span><span className="ds-agent-version">{entry.maker}</span></div>
                    <div className="ds-agent-detail ds-agent-detail-ready">{t(entry.blurbKey)}</div>
                    <div className={status === 'ready' ? 'ds-agent-detail ds-ok' : 'ds-agent-detail'}>{line}</div>
                    {status === 'not_installed' && <div className="ds-agent-detail">{t(entry.detectKey)}</div>}
                  </div>
                  {status === 'not_installed' && (
                    <a className="ds-button ds-button-small" href={a?.installUrl ?? entry.installUrl} target="_blank" rel="noreferrer">{t('agents.installGuide')}</a>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="ds-sheet-actions">
          {check.running && <><span className="ds-spinner" /><span className="ds-muted">{t('agents.checking')}</span></>}
          <span className="ds-spacer" />
          <button type="button" className="ds-button" disabled={check.running} onClick={check.run}>{t('agents.checkAgain')}</button>
          <button type="button" className="ds-button ds-button-primary ds-button-default" onClick={onClose}>{t('agents.done')}</button>
        </div>
      </div>
    </div>
  );
}
