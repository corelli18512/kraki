import { useTranslation } from 'react-i18next';
import { PRESENCE_CLASS, type DevicePresence } from '../../lib/device-presence';

/** The dot before a computer's name: green, amber, gray, a hollow ring
 *  (unknown, read "Status unknown") or a small spinner (starting). All the
 *  same size, so the name never moves. `decorative` when text next to it
 *  already says the state, so a screen reader does not read it twice. */
export function DevicePresenceDot({ presence, className = 'ksr-devdot', decorative = false }: {
  presence: DevicePresence; className?: string; decorative?: boolean;
}) {
  const { t } = useTranslation('common');
  if (presence === 'starting') return <span className={`${className} is-starting`} aria-hidden><span className="kspinner" /></span>;
  if (presence === 'unknown') {
    return decorative
      ? <span className={`${className} is-unknown`} aria-hidden />
      : <span className={`${className} is-unknown`} role="img" aria-label={t('presence.unknown')} />;
  }
  return <span className={`${className} ${PRESENCE_CLASS[presence]}`} aria-hidden />;
}

/** The tag next to a session's title: "offline" or "starting" (with a tiny
 *  spinner); nothing otherwise. It never shrinks: the title truncates. */
export function DevicePresenceTag({ presence }: { presence: DevicePresence }) {
  const { t } = useTranslation('sessions');
  if (presence === 'offline') return <span className="ksr-offline">{t('row.offline')}</span>;
  if (presence === 'starting') return <span className="ksr-offline is-starting"><span className="kspinner" aria-hidden />{t('row.starting')}</span>;
  return null;
}
