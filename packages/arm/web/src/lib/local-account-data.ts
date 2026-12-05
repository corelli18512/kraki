import { getStore, setStoreState } from './store-adapter';
import { resetVoice } from './voice/voice';
import { createLogger } from './logger';
import { clearCachedAvatar } from './account-avatar';

const logger = createLogger('local-account-data');

/**
 * Drop everything this browser keeps for the account it was signed in to: the
 * persisted store (sessions, previews, drafts, devices, unread counts, pins,
 * modes), unsent messages, voice state, the account's avatar and the cached
 * conversations (`kraki-messages`). Device-level preferences (theme, language, voice
 * settings) stay, and so does the relay's GitHub sign-in option.
 *
 * Used by sign-out, by a device that no longer belongs to its account (removed
 * on another device, account deleted) and when another account signs in on
 * this browser: the next account must never see the previous one's data.
 */
export function clearLocalAccountData(): void {
  const githubClientId = getStore().githubClientId;
  resetVoice();
  clearCachedAvatar();
  getStore().reset();
  setStoreState({ githubClientId });
  void import('./message-db')
    .then(({ clearAllMessages }) => clearAllMessages())
    .catch((err) => logger.warn('Could not clear cached conversations', err));
}
