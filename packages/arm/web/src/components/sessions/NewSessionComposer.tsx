import { useTranslation } from 'react-i18next';
/**
 * New session: one composer — Kraki for Mac's NewSessionComposer.
 *
 * A message box first: type what the agent should do and press Enter.
 * Computer, agent, model and reasoning are compact pills under the text,
 * remembered per computer/agent, so most people never touch them. Send needs
 * some text. `StartSessionView` is the idle pane (nothing selected) built
 * around it.
 */
import { useCallback, useEffect, useMemo, useLayoutEffect, useRef, useState } from 'react';
import type { AgentCapabilities, DeviceSummary, ReasoningEffort } from '@kraki/protocol';
import { ArrowUp, Laptop, MoonStar, Smartphone, Check, ChevronDown } from 'lucide-react';
import { useStore } from '../../hooks/useStore';
import { wsClient } from '../../lib/ws-client';
import { NEW_SESSION_DRAFT_ID } from '../../lib/commands';
import { desktop } from '../../lib/desktop';
import { AgentGlyph, agentLabel } from '../common/AgentAvatar';
import { MicButton, VoiceError, VoiceRow, VoiceTranscript, useDictation, useStartDictation, useStopDictationOnLeave } from '../chat/Voice';
import { finishDictation, voiceSettings, type VoiceFinish } from '../../lib/voice/voice';
import { newSessionContext } from '../../lib/voice/context';
import './new-session.css';
import { updateComposerScrollFade } from '../chat/Composer';
import { isImeComposing } from '../../lib/ime';
import { useDevicePresence } from '../../lib/device-presence';
import { DevicePresenceDot } from './DevicePresenceViews';

const LAST_DEVICE_KEY = 'kraki:last-device';
const AGENT_PREF_KEY = 'kraki:last-agent-by-device';
const MODEL_PREF_KEY = 'kraki:last-model';
const EFFORT_PREF_KEY = 'kraki:last-effort';

const readJson = <T,>(key: string): Record<string, T> => {
  try { return JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, T>; } catch { return {}; }
};
const writeJson = (key: string, k: string, v: unknown) => {
  const all = readJson<unknown>(key);
  all[k] = v;
  localStorage.setItem(key, JSON.stringify(all));
};

/** Asks the composer to take focus and brighten its border ("+", Ctrl+N). */
export const FOCUS_COMPOSER_EVENT = 'kraki:focus-new-session-composer';
let nudgeRequestedAt = 0;
export function requestComposerFocus(): void {
  nudgeRequestedAt = Date.now();
  window.dispatchEvent(new Event(FOCUS_COMPOSER_EVENT));
}

export type AgentAvailability = 'ready' | 'connecting' | 'offline' | 'noAgents';

/** DeviceStore.agentAvailability on Mac/iOS. */
export function agentAvailability(device: DeviceSummary | undefined, agents: AgentCapabilities[] | undefined): AgentAvailability {
  if (agents && agents.length > 0) return 'ready';
  if (!device?.online) return 'offline';
  return agents === undefined ? 'connecting' : 'noAgents';
}

const EFFORT_FILL: Record<ReasoningEffort, number> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 3 };

/** SF desktopcomputer: filled display, slim stem and foot (not an outline monitor). */
function DesktopComputer({ className }: { className: string }) {
  return <svg viewBox="0 0 20 20" className={className} aria-hidden="true" fill="currentColor">
    <path fillRule="evenodd" d="M1.5 2h17A1.5 1.5 0 0 1 20 3.5v11a1.5 1.5 0 0 1-1.5 1.5h-17A1.5 1.5 0 0 1 0 14.5v-11A1.5 1.5 0 0 1 1.5 2ZM1.5 3v9.5h17v-9.5Z" />
    <rect x="1.5" y="3" width="17" height="9.5" fillOpacity="0.25" />
    <path d="M8 16h4v1.5h1.5V19h-7v-1.5H8z" />
  </svg>;
}

/** gauge.with.dots.needle.{0,33,67,100}percent */
function EffortGauge({ effort }: { effort?: ReasoningEffort }) {
  const level = effort ? EFFORT_FILL[effort] : 1;
  const angle = -150 + level * 40;
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <circle cx="8" cy="8" r="6.4" />
      {[-150, -90, -30, 30, 90, 150].map((degrees) => <circle key={degrees}
        cx={8 + 4.6 * Math.cos(degrees * Math.PI / 180)} cy={8 + 4.6 * Math.sin(degrees * Math.PI / 180)}
        r="0.65" fill="currentColor" stroke="none" />)}
      <line x1="8" y1="8" x2={8 + 4.2 * Math.cos((angle * Math.PI) / 180)} y2={8 + 4.2 * Math.sin((angle * Math.PI) / 180)} strokeLinecap="round" />
      <circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
    </svg>
  );
}

function useThisPCDeviceId(): string | null {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    if (!desktop?.builtIn) return;
    let live = true;
    void desktop.builtIn.state().then((s) => { if (live) setId(s?.deviceId ?? null); });
    return () => { live = false; };
  }, []);
  return id;
}

type Pill = 'device' | 'agent' | 'model' | 'effort';

function PillButton({ open, onOpen, enabled = true, children, testId, title }: {
  open: boolean; onOpen: () => void; enabled?: boolean; children: React.ReactNode; testId: string; title?: string;
}) {
  return (
    <button
      type="button"
      className={`ns-pill${enabled ? '' : ' ns-pill-static'}${open ? ' ns-pill-open' : ''}`}
      disabled={!enabled}
      onClick={onOpen}
      data-testid={testId}
      title={title}
    >
      {children}
      {enabled && <ChevronDown className="ns-pill-chevron" strokeWidth={3} />}
    </button>
  );
}

function Popover({ onClose, children, wide }: { onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    const timer = setTimeout(() => document.addEventListener('mousedown', down), 0);
    document.addEventListener('keydown', key, true);
    return () => { clearTimeout(timer); document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key, true); };
  }, [onClose]);
  return <div ref={ref} className={wide ? 'ns-popover ns-popover-wide' : 'ns-popover'} role="listbox">
    <svg className="ns-popover-arrow" width="28" height="12" viewBox="0 0 28 12" aria-hidden>
      <path d="M0 12C4 12 5 11 7 9L12 3Q14 1 16 3L21 9C23 11 24 12 28 12" />
    </svg>
    {children}
  </div>;
}

function ChoiceRow({ title, detail, selected, enabled = true, mark, onClick }: {
  title: string; detail?: string | null; selected?: boolean; enabled?: boolean; mark?: React.ReactNode; onClick?: () => void;
}) {
  return (
    <button type="button" className="ns-choice" disabled={!enabled} onClick={onClick} role="option" aria-selected={!!selected}>
      {mark !== undefined && <span className="ns-choice-mark">{mark}</span>}
      <span className="ns-choice-text">
        <span className={enabled ? 'ns-choice-title' : 'ns-choice-title ns-choice-disabled'}>{title}</span>
        {detail && <span className="ns-choice-detail">{detail}</span>}
      </span>
      {selected && <Check className="ns-choice-check" strokeWidth={2.6} />}
    </button>
  );
}

/** Space kept under the device list: the popover's padding and a margin. */
const DEVICE_LIST_BOTTOM_GAP = 24;
const DEVICE_LIST_MIN_HEIGHT = 120;

/** The computers in the device popover; it scrolls when the window is too
 *  short for all of them (ten computers in a 640 px window ran off-screen). */
function DeviceList({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [maxHeight, setMaxHeight] = useState<number>();
  useLayoutEffect(() => {
    const fit = () => {
      const top = ref.current?.getBoundingClientRect().top ?? 0;
      setMaxHeight(Math.max(DEVICE_LIST_MIN_HEIGHT, Math.floor(window.innerHeight - top - DEVICE_LIST_BOTTOM_GAP)));
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);
  return <div ref={ref} className="ns-device-list" style={maxHeight === undefined ? undefined : { maxHeight }}>{children}</div>;
}

function ChoiceSection({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <div className="ns-section">
      {title && <div className="ns-section-title">{title}</div>}
      {children}
    </div>
  );
}

export function NewSessionComposer({ placeholder, minRows = 3, onCreated }: {
  placeholder?: string; minRows?: number; onCreated?: () => void;
}) {
  const { t } = useTranslation(['sessions', 'common']);
  const devices = useStore((s) => s.devices);
  const deviceAgents = useStore((s) => s.deviceAgents);
  const localId = useThisPCDeviceId();
  const localName = desktop?.platform === 'win32' ? t('composer.thisPc') : t('composer.thisComputer');

  const tentacles = useMemo(() => [...devices.values()].filter((d) => d.role === 'tentacle'), [devices]);
  const online = useMemo(() => tentacles.filter((d) => d.online), [tentacles]);
  const offline = useMemo(() => tentacles.filter((d) => !d.online), [tentacles]);
  // Before this page load's auth_ok nobody is known to be online or offline:
  // one "Computers" group with rings, no offline hint (as iPhone and Mac).
  const presenceKnown = useStore((s) => s.presenceKnown);
  const startingId = useStore((s) => s.thisPCStartingId);
  // This PC while its service comes online: with the computers you can use
  // ("Starting…", spinner), never under Offline — its rows say "starting".
  const startingPC = startingId ? offline.find((d) => d.id === startingId) : undefined;
  const offlineListed = useMemo(() => offline.filter((d) => d.id !== startingPC?.id), [offline, startingPC]);
  // This PC while the user has it taken offline: Kraki is open here, so the
  // way back is to bring it online, not "open Kraki on a computer".
  const offlineByUserId = useStore((s) => s.thisPCOfflineByUserId);
  const offlineByUserPC = offlineByUserId && !startingPC ? offline.find((d) => d.id === offlineByUserId) : undefined;

  const text = useStore((s) => s.drafts.get(NEW_SESSION_DRAFT_ID) ?? '');
  const setDraft = useStore((s) => s.setDraft);
  const setText = (value: string) => setDraft(NEW_SESSION_DRAFT_ID, value);
  const [deviceId, setDeviceId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<ReasoningEffort | undefined>();
  const [openPill, setOpenPill] = useState<Pill | null>(null);
  const [focused, setFocused] = useState(false);
  const [nudged, setNudged] = useState(false);
  // Started, waiting for session_created. A failure or no answer puts the
  // prompt back into the draft (CommandState.clearRequest), which ends it.
  const [starting, setStarting] = useState(false);
  useEffect(() => { if (text) setStarting(false); }, [text]);
  const userPickedDevice = useRef(false);
  const textRef = useRef<HTMLTextAreaElement>(null);

  const device = tentacles.find((d) => d.id === deviceId);
  const devicePresenceNow = useDevicePresence(deviceId || undefined);
  const agents = deviceAgents.get(deviceId);
  const agentList = agents ?? [];
  const availability = agentAvailability(device, agents);
  const activeAgent = agentList.find((a) => a.id === agentId) ?? agentList[0];
  const models = activeAgent?.models ?? [];
  const modelDetails = activeAgent?.modelDetails ?? [];
  const modelName = useCallback((id: string) => modelDetails.find((d) => d.id === id)?.name ?? id, [modelDetails]);
  const detail = modelDetails.find((d) => d.id === model);
  const efforts = detail?.supportsReasoningEffort ? detail.supportedReasoningEfforts ?? [] : [];
  const canSubmit = !!text.trim() && availability === 'ready' && !!deviceId && !!agentId && !!model && !starting;

  // Last-used computer if online; else this PC if online; else any online one.
  const selectDefaults = useCallback(() => {
    const saved = localStorage.getItem(LAST_DEVICE_KEY);
    const next = online.find((d) => d.id === saved)?.id
      ?? online.find((d) => d.id === localId)?.id
      ?? online[0]?.id ?? tentacles[0]?.id ?? '';
    setDeviceId(next);
  }, [online, tentacles, localId]);

  // Computers come online after the composer appeared (first launch, a
  // restart, an update): until the user picks one by hand, keep the default
  // — last used, else this PC, else any online one — current. A computer the
  // user picked stays picked when it goes offline (the status line says so):
  // a typed prompt never moves to another computer silently.
  const onlineKey = online.map((d) => d.id).join(',');
  useEffect(() => {
    if (userPickedDevice.current && device) return;
    selectDefaults();
  }, [onlineKey, localId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Device → agent (remembered per computer).
  const agentIds = agentList.map((a) => a.id).join(',');
  useEffect(() => {
    if (!deviceId) return;
    const saved = readJson<string>(AGENT_PREF_KEY)[deviceId];
    if (saved && agentList.some((a) => a.id === saved)) setAgentId(saved);
    else if (!agentList.some((a) => a.id === agentId)) setAgentId(agentList[0]?.id ?? '');
  }, [deviceId, agentIds]); // eslint-disable-line react-hooks/exhaustive-deps

  // Agent → model (remembered per computer + agent).
  useEffect(() => {
    if (!agentId) { setModel(''); return; }
    const saved = readJson<string>(MODEL_PREF_KEY)[`${deviceId}:${agentId}`];
    if (saved && models.includes(saved)) setModel(saved);
    else if (!models.includes(model)) setModel(models[0] ?? '');
  }, [deviceId, agentId, models.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  // Model → reasoning (remembered per model; Medium by default).
  useEffect(() => {
    if (!model || efforts.length === 0) { setEffort(undefined); return; }
    const saved = readJson<ReasoningEffort>(EFFORT_PREF_KEY)[model];
    if (saved && efforts.includes(saved)) setEffort(saved);
    else if (!effort || !efforts.includes(effort)) setEffort(efforts.includes('medium') ? 'medium' : efforts[0]);
  }, [model, efforts.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  const nudge = useCallback(() => {
    nudgeRequestedAt = 0;
    textRef.current?.focus();
    setNudged(true);
    setTimeout(() => setNudged(false), 250);
  }, []);

  useEffect(() => {
    textRef.current?.focus();
    if (Date.now() - nudgeRequestedAt < 1000) nudge();
    const onFocus = () => nudge();
    window.addEventListener(FOCUS_COMPOSER_EVENT, onFocus);
    return () => window.removeEventListener(FOCUS_COMPOSER_EVENT, onFocus);
  }, [nudge]);

  const dictation = useDictation('new');
  useStopDictationOnLeave('new');

  // Same native 1pt editor inset, outside 8pt padding, and ten-line cap.
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    const fit = () => {
      el.style.height = '0px';
      el.style.height = `${Math.min(Math.max(el.scrollHeight, minRows * 18 + 2), 10 * 18 + 2)}px`;
      updateComposerScrollFade(el);
    };
    fit();
    const observer = new ResizeObserver(fit);
    if (el.parentElement) observer.observe(el.parentElement);
    return () => observer.disconnect();
  }, [text, minRows, dictation.active]);
  const onVoiceFinal = (spoken: string, mode: VoiceFinish) => {
    const full = [text.trimEnd(), spoken].filter(Boolean).join(' ');
    if (mode === 'send' && full.trim() && availability === 'ready' && deviceId && agentId && model) submit(full);
    else { setText(full); setTimeout(() => textRef.current?.focus(), 0); }
  };
  const startVoice = useStartDictation('new', () => newSessionContext(agentId, model ? modelName(model) : undefined, device?.name, [], voiceSettings.shareContext), onVoiceFinal);

  const submit = (override?: string) => {
    const prompt = (override ?? text).trim();
    if (!prompt || availability !== 'ready' || !deviceId || !agentId || !model) return;
    localStorage.setItem(LAST_DEVICE_KEY, deviceId);
    writeJson(AGENT_PREF_KEY, deviceId, agentId);
    writeJson(MODEL_PREF_KEY, `${deviceId}:${agentId}`, model);
    if (effort) writeJson(EFFORT_PREF_KEY, model, effort);
    wsClient.createSession({ targetDeviceId: deviceId, agentId, model, reasoningEffort: effort, prompt });
    setText('');
    setStarting(true);
    onCreated?.();
  };

  const deviceLabel = device ? (device.id === localId ? localName : device.name) : t('composer.chooseComputer');
  const close = () => setOpenPill(null);

  return (
    <div className="ns-composer-wrap">
      <div
        className={`ns-composer${focused || openPill ? ' ns-focused' : ''}${nudged ? ' ns-nudged' : ''}`}
        onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); textRef.current?.focus(); } }}
      >
        <VoiceError owner="new" />
        {dictation.active ? (
          <div className="ns-dictation"><VoiceTranscript owner="new" /><VoiceRow owner="new" /></div>
        ) : (
        <div className="ns-editor">
        <textarea
          ref={textRef}
          className="ns-text"
          value={text}
          rows={minRows}
          placeholder={placeholder ?? t('composer.placeholder')}
          aria-label={placeholder ?? t('composer.placeholder')}
          onChange={(e) => setText(e.target.value)}
          onScroll={(e) => updateComposerScrollFade(e.currentTarget)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !isImeComposing(e)) {
              e.preventDefault();
              submit();
            }
          }}
          data-testid="new-session-text"
        />
        </div>
        )}
        <div className="ns-bar">
          <div className="ns-pill-wrap">
            <PillButton open={openPill === 'device'} onOpen={() => setOpenPill('device')} testId="new-session-device" title={device?.name}>
              {device
                ? <DevicePresenceDot presence={devicePresenceNow} className="k-pdot" />
                : <span className="ns-dot" style={{ background: 'var(--color-text-muted)' }} />}
              <span className="ns-pill-text">{deviceLabel}</span>
            </PillButton>
            {openPill === 'device' && (
              <Popover onClose={close}>
                <DeviceList>
                {!presenceKnown ? (
                  <ChoiceSection title={t('common:presence.computers')}>
                    {tentacles.map((d) => (
                      <ChoiceRow
                        key={d.id}
                        title={d.id === localId ? localName : d.name}
                        detail={d.id === localId ? d.name : null}
                        selected={d.id === deviceId}
                        mark={<DevicePresenceDot presence={d.id === startingId ? 'starting' : 'unknown'} className="k-pdot" />}
                        onClick={() => { setDeviceId(d.id); userPickedDevice.current = true; close(); }}
                      />
                    ))}
                  </ChoiceSection>
                ) : <>
                <ChoiceSection title={t('composer.online')}>
                  {online.map((d) => (
                    <ChoiceRow
                      key={d.id}
                      title={d.id === localId ? localName : d.name}
                      detail={d.id === localId ? d.name : null}
                      selected={d.id === deviceId}
                      mark={d.id === localId ? <Laptop className="ns-online" /> : <DesktopComputer className="ns-online" />}
                      onClick={() => { setDeviceId(d.id); userPickedDevice.current = true; close(); }}
                    />
                  ))}
                  {startingPC && (
                    <ChoiceRow
                      title={startingPC.id === localId ? localName : startingPC.name}
                      detail={t('common:presence.starting')}
                      selected={startingPC.id === deviceId}
                      mark={<DevicePresenceDot presence="starting" className="k-pdot" />}
                      onClick={() => { setDeviceId(startingPC.id); userPickedDevice.current = true; close(); }}
                    />
                  )}
                </ChoiceSection>
                {offlineListed.length > 0 && (
                  <ChoiceSection title={t('composer.offline')}>
                    {offlineListed.slice(0, 6).map((d) => (
                      <ChoiceRow key={d.id} title={d.name} detail={t('composer.openKraki')} enabled={false} mark={<DesktopComputer className="ns-offline" />} />
                    ))}
                    {offlineListed.length > 6 && <div className="ns-more">{t('composer.moreOffline', { count: offlineListed.length - 6 })}</div>}
                  </ChoiceSection>
                )}
                </>}
                </DeviceList>
              </Popover>
            )}
          </div>
          {availability === 'ready' && (
            <>
              <div className="ns-pill-wrap">
                <PillButton open={openPill === 'agent'} onOpen={() => setOpenPill('agent')} enabled={agentList.length > 1} testId="new-session-agent">
                  <AgentGlyph agent={agentId} size={13} />
                  <span className="ns-pill-text">{agentLabel(agentId)}</span>
                </PillButton>
                {openPill === 'agent' && (
                  <Popover onClose={close}>
                    {agentList.map((a) => {
                      const n = a.models?.length ?? 0;
                      return (
                        <ChoiceRow
                          key={a.id}
                          title={agentLabel(a.id)}
                          detail={t('composer.models', { count: n })}
                          selected={a.id === agentId}
                          mark={<AgentGlyph agent={a.id} size={15} />}
                          onClick={() => { setAgentId(a.id); close(); }}
                        />
                      );
                    })}
                  </Popover>
                )}
              </div>
              <div className="ns-pill-wrap">
                <PillButton open={openPill === 'model'} onOpen={() => setOpenPill('model')} enabled={models.length > 1} testId="new-session-model">
                  <span className="ns-pill-text">{model ? modelName(model) : t('composer.model')}</span>
                </PillButton>
                {openPill === 'model' && (
                  <Popover onClose={close}>
                    <div className="ns-scroll">
                      {models.map((m) => (
                        <ChoiceRow
                          key={m}
                          title={modelName(m)}
                          detail={modelName(m) === m ? null : m}
                          selected={m === model}
                          onClick={() => { setModel(m); writeJson(MODEL_PREF_KEY, `${deviceId}:${agentId}`, m); close(); }}
                        />
                      ))}
                    </div>
                  </Popover>
                )}
              </div>
              {efforts.length > 0 && (
                <div className="ns-pill-wrap">
                  <PillButton open={openPill === 'effort'} onOpen={() => setOpenPill('effort')} testId="new-session-effort">
                    <EffortGauge effort={effort} />
                    <span className="ns-pill-text">{effort ? t(`composer.effortThinking.${effort}`, { defaultValue: effort }) : t('composer.thinking')}</span>
                  </PillButton>
                  {openPill === 'effort' && (
                    <Popover onClose={close}>
                      {efforts.map((e) => (
                        <ChoiceRow
                          key={e}
                          title={t(`composer.effort.${e}`, { defaultValue: e })}
                          detail={t(`composer.effortDetail.${e}`, { defaultValue: e })}
                          selected={e === effort}
                          mark={<span className="ns-muted-mark"><EffortGauge effort={e} /></span>}
                          onClick={() => { setEffort(e); if (model) writeJson(EFFORT_PREF_KEY, model, e); close(); }}
                        />
                      ))}
                    </Popover>
                  )}
                </div>
              )}
            </>
          )}
          <span className="ns-spacer" />
          {!dictation.active && <MicButton owner="new" onStart={startVoice} disabled={availability !== 'ready'} />}
          <button type="button" className="ns-send" disabled={dictation.active ? dictation.phase === 'finishing' : !canSubmit} onClick={() => (dictation.active ? finishDictation('send') : submit())} title={t('composer.startHint')} data-testid="new-session-create" aria-label={t('composer.start')}>
            <ArrowUp strokeWidth={3} />
          </button>
        </div>
      </div>
      <StatusLine
        presenceKnown={presenceKnown}
        thisPCStarting={startingPC && (deviceId === startingPC.id || online.length === 0)
          ? (startingPC.id === localId ? localName : startingPC.name) : undefined}
        thisPCOfflineByUser={!!offlineByUserPC && (deviceId === offlineByUserPC.id || online.length === 0)}
        starting={starting}
        anyOnline={online.length > 0}
        availability={availability}
        deviceName={device?.name}
        isThisPC={!!localId && deviceId === localId}
        agentWithoutModels={availability === 'ready' && activeAgent && models.length === 0 ? agentLabel(activeAgent.id) : undefined}
      />
    </div>
  );
}

function StatusLine({ presenceKnown, thisPCStarting, thisPCOfflineByUser, starting, anyOnline, availability, deviceName, isThisPC, agentWithoutModels }: {
  presenceKnown: boolean;
  /** This PC's name while its service comes online and it is chosen or the
   *  only hope: "This PC is starting…", not "No computer is online". */
  thisPCStarting?: string;
  /** The user took this PC offline, and it is chosen or the only hope. */
  thisPCOfflineByUser: boolean;
  starting: boolean; anyOnline: boolean; availability: AgentAvailability; deviceName?: string; isThisPC: boolean;
  /** The chosen agent lists no model (not signed in, or too old to read its
   *  models): Send stays off, so say why (QA p6 / B11). */
  agentWithoutModels?: string;
}) {
  const { t } = useTranslation('sessions');
  if (starting) {
    return <div className="ns-hint" role="status"><span className="ns-spinner" />{deviceName === undefined ? t('composer.startingUnknown') : t('composer.starting', { deviceName })}</div>;
  }
  // Before this page load's auth_ok nobody is known to be offline (the
  // sidebar says "Connecting…").
  if (!presenceKnown) return null;
  if (thisPCStarting !== undefined) {
    return <div className="ns-hint" role="status"><span className="ns-spinner" />{t('composer.thisPCStarting', { name: thisPCStarting })}</div>;
  }
  if (thisPCOfflineByUser) return <ThisPCOfflineHint />;
  if (!anyOnline) {
    return <div className="ns-hint"><MoonStar className="ns-hint-icon" />{t('composer.noComputers')}</div>;
  }
  if (availability === 'ready') {
    if (agentWithoutModels === undefined) return null;
    return (
      <div className="ns-hint" role="status" data-testid="new-session-no-models">
        {isThisPC
          ? t('composer.noModelsThisPc', { agent: agentWithoutModels })
          : deviceName === undefined
            ? t('composer.noModelsThisComputer', { agent: agentWithoutModels })
            : t('composer.noModels', { agent: agentWithoutModels, deviceName })}
      </div>
    );
  }
  if (availability === 'connecting') {
    return <div className="ns-hint"><span className="ns-spinner" />{deviceName === undefined ? t('composer.connectingUnknown') : t('composer.connecting', { deviceName })}</div>;
  }
  if (availability === 'offline') {
    return <div className="ns-hint"><MoonStar className="ns-hint-icon" />{deviceName === undefined ? t('composer.thisComputerOffline') : t('composer.deviceOffline', { deviceName })}</div>;
  }
  return <NoAgentsGuide deviceName={deviceName} isThisPC={isThisPC} />;
}

/** The user took this PC offline (QA win-retest N3): say so, with the way back. */
function ThisPCOfflineHint() {
  const { t } = useTranslation('sessions');
  const [bringing, setBringing] = useState(false);
  const bringOnline = () => {
    setBringing(true);
    const done = desktop?.settings?.goOnline?.() ?? desktop?.builtIn?.enable();
    void Promise.resolve(done).catch(() => {}).finally(() => setBringing(false));
  };
  return (
    <div className="ns-hint" data-testid="new-session-this-pc-offline">
      <MoonStar className="ns-hint-icon" />{t('composer.thisPCOfflineByUser')}
      <button type="button" className="ns-check" disabled={bringing} onClick={bringOnline}>{t('composer.bringThisPCOnline')}</button>
    </div>
  );
}

const INSTALL_LINKS = [
  { id: 'claude', name: 'Claude Code', url: 'https://code.claude.com/docs/en/quickstart' },
  { id: 'codex', name: 'Codex', url: 'https://github.com/openai/codex#readme' },
  { id: 'copilot', name: 'GitHub Copilot CLI', url: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli' },
  { id: 'pi', name: 'Pi', url: 'https://github.com/earendil-works/pi#readme' },
];

/** NoAgentsGuide on Mac: the selected computer runs, but has no coding agent. */
function NoAgentsGuide({ deviceName, isThisPC }: { deviceName?: string; isThisPC: boolean }) {
  const { t } = useTranslation('sessions');
  const [checking, setChecking] = useState(false);
  return (
    <div className="ns-noagents" data-testid="new-session-no-agents">
      <div className="ns-noagents-title">{isThisPC ? t('composer.noAgentThisPc') : deviceName === undefined ? t('composer.noAgentThisComputer') : t('composer.noAgent', { deviceName })}</div>
      <div className="ns-noagents-detail">
        {isThisPC
          ? t('composer.installLocal')
          : t('composer.installRemote')}
      </div>
      <div className="ns-noagents-links">
        {INSTALL_LINKS.map((l) => (
          <a key={l.id} href={l.url} target="_blank" rel="noreferrer" className="ns-install">
            <AgentGlyph agent={l.id} size={13} />
            <span>{l.name}</span>
          </a>
        ))}
      </div>
      {isThisPC && desktop?.builtIn && (
        <button
          type="button"
          className="ns-check"
          disabled={checking}
          onClick={() => { setChecking(true); void desktop!.builtIn!.restart().finally(() => setTimeout(() => setChecking(false), 4000)); }}
        >
          {checking ? t('composer.checking') : t('composer.checkAgain')}
        </button>
      )}
    </div>
  );
}

/**
 * The main window when no session is selected and Kraki is ready: a heading,
 * the composer, and a quiet way to add the phone (MacStartSessionView).
 */
export function StartSessionView({ firstTime, onConnectPhone }: { firstTime: boolean; onConnectPhone?: () => void }) {
  const { t } = useTranslation('sessions');
  return (
    <div className="ns-start" data-testid="start-session">
      <div className="ns-start-inner">
        <h1 className="ns-start-title">{firstTime ? t('composer.firstTask') : t('composer.nextTask')}</h1>
        <div className="ns-start-composer"><NewSessionComposer /></div>
        {firstTime && onConnectPhone && (
          <button type="button" className="ns-phone-link" onClick={onConnectPhone}>
            <Smartphone className="ns-hint-icon" />{t('composer.phone')}
          </button>
        )}
      </div>
    </div>
  );
}

