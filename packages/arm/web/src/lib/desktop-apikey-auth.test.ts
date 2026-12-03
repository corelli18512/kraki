/**
 * QA f1 #2: a PC set up with an API key (`kraki setup --auth apikey`, a
 * self-hosted relay's AUTH_MODE=apikey) gave Kraki for Windows no sign-in.
 * The window now signs in with the built-in Kraki's key, the way the daemon
 * does (`{ method: 'apikey', key }`), so both are the same account.
 */
import { afterEach, expect, it, vi } from 'vitest';

const keyStore = {
  getSigningPublicKey: async () => 'signing-key',
  getPublicKey: async () => 'encryption-key',
} as unknown as import('./e2e').AppKeyStore;

async function sentAuth(credentials: unknown): Promise<Record<string, unknown>> {
  vi.resetModules();
  (window as unknown as { krakiDesktop?: unknown }).krakiDesktop = {
    deviceName: 'Kraki Windows', builtIn: { credentials: () => credentials },
  };
  const { sendAuth } = await import('./auth');
  const send = vi.fn();
  await sendAuth(send, keyStore, undefined, undefined, undefined);
  return send.mock.calls[0][0].auth as Record<string, unknown>;
}

afterEach(() => { delete (window as unknown as { krakiDesktop?: unknown }).krakiDesktop; localStorage.clear(); });

it('signs in with the built-in Kraki\'s API key as an API key', async () => {
  expect(await sentAuth({ relay: 'wss://r', token: 'relay-key', method: 'apikey' })).toEqual({ method: 'apikey', key: 'relay-key' });
});

it('keeps sending a GitHub token as one (also from shells that do not say the method)', async () => {
  expect(await sentAuth({ relay: 'wss://r', token: 'gho_x', method: 'github_token' })).toEqual({ method: 'github_token', token: 'gho_x' });
  expect(await sentAuth({ relay: 'wss://r', token: 'gho_y' })).toEqual({ method: 'github_token', token: 'gho_y' });
});
