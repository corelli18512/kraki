import { useTranslation } from 'react-i18next';
import { useState, useEffect, useRef, useMemo } from 'react';
import { useStore } from '../../hooks/useStore';
import { wsClient } from '../../lib/ws-client';
import type { ReasoningEffort, ContextTier } from '@kraki/protocol';
import { useEscape } from '../../hooks/useEscape';
import { availableUpdate } from '../../lib/device-update';
import { DevicePresenceDot } from './DevicePresenceViews';

interface Props {
  open: boolean;
  onClose: () => void;
  /** Called instead of `onClose` after Start: the owner keeps the sheet up
   *  (Start disabled) until the new session opens. */
  onCreated?: () => void;
}

const LAST_DEVICE_KEY = 'kraki:last-device';
const AGENT_PREF_KEY = 'kraki:last-agent';
const MODEL_PREF_KEY = 'kraki:last-model';
const EFFORT_PREF_KEY = 'kraki:last-effort';
const CONTEXT_TIER_PREF_KEY = 'kraki:last-context-tier';

function getModelPrefs(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(MODEL_PREF_KEY) ?? '{}'); } catch { return {}; }
}

function saveModelPref(deviceId: string, model: string) {
  const prefs = getModelPrefs();
  prefs[deviceId] = model;
  localStorage.setItem(MODEL_PREF_KEY, JSON.stringify(prefs));
}

function getEffortPrefs(): Record<string, ReasoningEffort> {
  try { return JSON.parse(localStorage.getItem(EFFORT_PREF_KEY) ?? '{}'); } catch { return {}; }
}

function saveEffortPref(modelId: string, effort: ReasoningEffort) {
  const prefs = getEffortPrefs();
  prefs[modelId] = effort;
  localStorage.setItem(EFFORT_PREF_KEY, JSON.stringify(prefs));
}

function getContextTierPrefs(): Record<string, ContextTier> {
  try { return JSON.parse(localStorage.getItem(CONTEXT_TIER_PREF_KEY) ?? '{}'); } catch { return {}; }
}

function saveContextTierPref(modelId: string, tier: ContextTier) {
  const prefs = getContextTierPrefs();
  prefs[modelId] = tier;
  localStorage.setItem(CONTEXT_TIER_PREF_KEY, JSON.stringify(prefs));
}

export function NewSessionDialog({ open, onClose, onCreated }: Props) {
  const { t } = useTranslation('sessions');
  useEscape(open, onClose);
  const devices = useStore((s) => s.devices);
  const deviceAgents = useStore((s) => s.deviceAgents);

  // Before this page load's auth_ok the persisted online flags are stale:
  // every computer, each with a ring (this PC's spinner while it starts), as
  // the native pickers' one "Computers" group. This PC while its service
  // comes online is listed too (spinner), as its rows say "starting".
  const presenceKnown = useStore((s) => s.presenceKnown);
  const startingId = useStore((s) => s.thisPCStartingId);
  const tentacles = [...devices.values()].filter((d) => d.role === 'tentacle' && (d.online || !presenceKnown || d.id === startingId));
  const deviceVersions = useStore((s) => s.deviceVersions);
  const deviceUpdates = useStore((s) => s.deviceUpdates);
  const [selectedDevice, setSelectedDevice] = useState('');
  const [selectedAgent, setSelectedAgent] = useState('');
  const [model, setModel] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | undefined>();
  const [contextTier, setContextTier] = useState<ContextTier | undefined>();
  const listRef = useRef<HTMLDivElement>(null);
  const [creating, setCreating] = useState(false);
  useEffect(() => { if (!open) setCreating(false); }, [open]);

  // Default to last selected device, or single tentacle
  useEffect(() => {
    if (!open) return;
    const lastId = localStorage.getItem(LAST_DEVICE_KEY);
    const lastOnline = tentacles.find((d) => d.id === lastId);
    if (lastOnline) {
      setSelectedDevice(lastOnline.id);
    } else if (tentacles.length >= 1) {
      setSelectedDevice(tentacles[0].id);
    }
  }, [open, tentacles.length]);

  // Get agents for the selected device
  const agentsList = deviceAgents.get(selectedDevice) ?? [];
  const hasMultipleAgents = agentsList.length > 1;

  // Auto-select agent when device changes
  useEffect(() => {
    if (agentsList.length === 0) { setSelectedAgent(''); return; }
    // Single agent → auto-select it
    if (agentsList.length === 1) { setSelectedAgent(agentsList[0].id); return; }
    // Restore last agent pref, or pick first
    const lastAgent = localStorage.getItem(AGENT_PREF_KEY);
    if (lastAgent && agentsList.some(a => a.id === lastAgent)) {
      setSelectedAgent(lastAgent);
    } else {
      setSelectedAgent(agentsList[0].id);
    }
  }, [selectedDevice, agentsList.length]);

  // Filter models by selected agent
  const activeAgent = agentsList.find(a => a.id === selectedAgent);
  const models = activeAgent?.models ?? [];
  const modelDetails = activeAgent?.modelDetails ?? [];
  const selectedAgentId = selectedAgent || undefined;

  // Get reasoning effort info for selected model
  const selectedModelDetail = useMemo(
    () => modelDetails.find((d) => d.id === model),
    [modelDetails, model],
  );
  const supportedEfforts = selectedModelDetail?.supportedReasoningEfforts;
  const supportedContextTiers = selectedModelDetail?.supportedContextTiers;

  // Restore last model for this device+agent, or auto-select first
  useEffect(() => {
    if (!selectedDevice || !selectedAgent || models.length === 0) return;
    const prefs = getModelPrefs();
    const prefKey = `${selectedDevice}:${selectedAgent}`;
    const lastModel = prefs[prefKey] ?? prefs[selectedDevice];
    if (lastModel && models.includes(lastModel)) {
      setModel(lastModel);
    } else if (!model || !models.includes(model)) {
      setModel(models[0]);
    }
  }, [models, selectedDevice, selectedAgent]);

  // Restore or default reasoning effort when model changes
  useEffect(() => {
    if (!model || !selectedModelDetail?.supportsReasoningEffort) {
      setReasoningEffort(undefined);
      return;
    }
    const prefs = getEffortPrefs();
    const lastEffort = prefs[model];
    if (lastEffort && supportedEfforts?.includes(lastEffort)) {
      setReasoningEffort(lastEffort);
    } else {
      setReasoningEffort(selectedModelDetail.defaultReasoningEffort);
    }
  }, [model, selectedModelDetail, supportedEfforts]);

  // Restore or default context tier when model changes
  useEffect(() => {
    if (!model || !supportedContextTiers || supportedContextTiers.length <= 1) {
      setContextTier(undefined);
      return;
    }
    const prefs = getContextTierPrefs();
    const lastTier = prefs[model];
    if (lastTier && supportedContextTiers.includes(lastTier)) {
      setContextTier(lastTier);
    } else {
      setContextTier('default');
    }
  }, [model, supportedContextTiers]);

  // Scroll selected model into view
  useEffect(() => {
    if (!model || !listRef.current) return;
    const el = listRef.current.querySelector('[data-selected="true"]') as HTMLElement | null;
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [model, models]);

  const canSubmit = selectedDevice && model;

  const handleSelectDevice = (id: string) => {
    setSelectedDevice(id);
    localStorage.setItem(LAST_DEVICE_KEY, id);
  };

  const handleSelectAgent = (agentId: string) => {
    setSelectedAgent(agentId);
    localStorage.setItem(AGENT_PREF_KEY, agentId);
  };

  const handleSelectModel = (m: string) => {
    setModel(m);
    if (selectedDevice && selectedAgent) saveModelPref(`${selectedDevice}:${selectedAgent}`, m);
  };

  const handleSelectEffort = (effort: ReasoningEffort) => {
    setReasoningEffort(effort);
    saveEffortPref(model, effort);
  };

  const handleSelectContextTier = (tier: ContextTier) => {
    setContextTier(tier);
    saveContextTierPref(model, tier);
  };

  const handleSubmit = () => {
    if (!canSubmit || creating) return;
    wsClient.createSession({
      targetDeviceId: selectedDevice,
      model,
      reasoningEffort,
      contextTier: contextTier === 'long_context' ? contextTier : undefined,
      agentId: selectedAgentId,
    });
    if (onCreated) { setCreating(true); onCreated(); } else onClose();
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 backdrop-blur-sm md:items-center" onClick={onClose} onKeyDown={(e) => e.key === 'Escape' && onClose()} role="dialog" aria-modal="true" tabIndex={-1}>
      <div
        className="w-full max-w-md rounded-t-2xl border border-border-primary bg-surface-primary p-6 pb-[calc(1.5rem+env(safe-area-inset-bottom))] shadow-2xl md:mx-4 md:rounded-2xl md:pb-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-5 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-text-primary">{t('newDialog.title')}</h2>
          <button
            onClick={onClose}
            className="rounded-md p-1 text-text-muted transition-colors hover:bg-surface-tertiary hover:text-text-primary"
          >
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {tentacles.length === 0 ? (
          <div className="py-8 text-center">
            <p className="text-sm text-text-secondary">{t('newDialog.noComputers')}</p>
            <p className="mt-1 text-xs text-text-muted">{t('newDialog.connectComputer')}</p>
            <code className="mt-3 inline-block rounded bg-surface-tertiary px-2.5 py-1 text-[11px] text-text-secondary">
              curl -fsSL https://app.kraki.chat/install.sh | bash
            </code>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Device picker — pill buttons */}
            <div>
              <label className="mb-1.5 block text-xs font-medium text-text-secondary">{t('newDialog.device')}</label>
              <div className="flex flex-wrap gap-1.5">
                {tentacles.map((d) => (
                  <button
                    key={d.id}
                    onClick={() => handleSelectDevice(d.id)}
                    className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                      selectedDevice === d.id
                        ? 'bg-kraki-500 text-white'
                        : 'bg-surface-tertiary text-text-secondary hover:bg-surface-tertiary/80 hover:text-text-primary'
                    }`}
                  >
                    {presenceKnown && (d.online || d.id !== startingId)
                      ? <span className={`h-1.5 w-1.5 rounded-full ${d.online ? 'bg-emerald-400' : 'bg-slate-400'}`} />
                      : <DevicePresenceDot presence={d.id === startingId ? 'starting' : 'unknown'} className="k-pdot" />}
                    {d.name}
                    {availableUpdate(d, deviceUpdates, deviceVersions) && (
                      <span className="ml-0.5 h-1.5 w-1.5 rounded-full bg-kraki-400 ring-1 ring-white/70" title={t('newDialog.updateDetail')} aria-label={t('newDialog.update')} />
                    )}
                  </button>
                ))}
              </div>
            </div>

            {/* Agent picker — only shown when multiple agents */}
            {hasMultipleAgents && (
              <div>
                <label className="mb-1.5 block text-xs font-medium text-text-secondary">Agent</label>
                <div className="flex flex-wrap gap-1.5">
                  {agentsList.map((agent) => (
                    <button
                      key={agent.id}
                      onClick={() => handleSelectAgent(agent.id)}
                      className={`rounded-lg px-3 py-1.5 text-xs font-medium capitalize transition-colors ${
                        selectedAgent === agent.id
                          ? 'bg-kraki-500 text-white'
                          : 'bg-surface-tertiary text-text-secondary hover:bg-surface-tertiary/80 hover:text-text-primary'
                      }`}
                    >
                      {agent.id}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Model picker — filtered by selected agent */}
            <div>
              <label className="mb-1.5 block text-xs font-medium text-text-secondary">{t('newDialog.model')}</label>
              {models.length > 0 ? (
                <div ref={listRef} className="max-h-48 overflow-y-auto rounded-lg border border-border-primary bg-surface-secondary">
                  {models.map((m) => (
                    <button
                      key={m}
                      data-selected={model === m}
                      onClick={() => handleSelectModel(m)}
                      className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                        model === m
                          ? 'bg-ocean-500/15 text-ocean-400'
                          : 'text-text-secondary hover:bg-surface-tertiary hover:text-text-primary'
                      }`}
                    >
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${model === m ? 'bg-ocean-400' : 'bg-transparent'}`} />
                      {m}
                    </button>
                  ))}
                </div>
              ) : (
                <input
                  type="text"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={t('newDialog.modelPlaceholder')}
                  className="w-full rounded-lg border border-border-primary bg-surface-secondary px-3 py-2 text-sm text-text-primary outline-none transition-colors placeholder:text-text-muted focus:border-kraki-500"
                />
              )}
            </div>

            {/* Reasoning effort picker — only shown when model supports it */}
            {supportedEfforts && supportedEfforts.length > 0 && (
              <div>
                <label className="mb-1.5 block text-xs font-medium text-text-secondary">{t('newDialog.thinking')}</label>
                <div className="flex gap-1.5">
                  {supportedEfforts.map((effort) => (
                    <button
                      key={effort}
                      onClick={() => handleSelectEffort(effort)}
                      className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                        reasoningEffort === effort
                          ? 'bg-ocean-500 text-white'
                          : 'bg-surface-tertiary text-text-secondary hover:bg-surface-tertiary/80 hover:text-text-primary'
                      }`}
                    >
                      {t(`newDialog.effort.${effort}`, { defaultValue: effort })}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Context tier picker — only shown when model supports long_context */}
            {supportedContextTiers && supportedContextTiers.length > 1 && (
              <div>
                <label className="mb-1.5 block text-xs font-medium text-text-secondary">{t('newDialog.context')}</label>
                <div className="flex gap-1.5">
                  <button
                    onClick={() => handleSelectContextTier('default')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                      contextTier !== 'long_context'
                        ? 'bg-ocean-500 text-white'
                        : 'bg-surface-tertiary text-text-secondary hover:bg-surface-tertiary/80 hover:text-text-primary'
                    }`}
                  >
                    {t('newDialog.default')}
                  </button>
                  <button
                    onClick={() => handleSelectContextTier('long_context')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                      contextTier === 'long_context'
                        ? 'bg-ocean-500 text-white'
                        : 'bg-surface-tertiary text-text-secondary hover:bg-surface-tertiary/80 hover:text-text-primary'
                    }`}
                  >
                    {t('newDialog.tokens')}
                  </button>
                </div>
              </div>
            )}

            {/* Submit */}
            <button
              onClick={handleSubmit}
              disabled={!canSubmit || creating}
              className="w-full rounded-lg bg-kraki-500 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-kraki-600 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t('newDialog.start')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
