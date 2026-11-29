import { beforeEach, describe, expect, it } from 'vitest';
import { useStore } from '../hooks/useStore';
import { devicePresence, resolveDevicePresence } from './device-presence';

beforeEach(() => { useStore.getState().reset(); });

// One presence for every screen, as Swift DevicePresence (mockup v2).
describe('devicePresence', () => {
  it('resolves the five states; starting only beats not-online', () => {
    expect(resolveDevicePresence(undefined, false, false)).toBe('unknown');
    expect(resolveDevicePresence(false, false, false)).toBe('offline');
    expect(resolveDevicePresence(true, true, false)).toBe('awaitingGreeting');
    expect(resolveDevicePresence(true, false, false)).toBe('online');
    expect(resolveDevicePresence(false, false, true)).toBe('starting');
    expect(resolveDevicePresence(undefined, false, true)).toBe('starting');
    expect(resolveDevicePresence(true, false, true)).toBe('online');
  });

  it('is unknown before this page load\'s auth_ok and for a computer missing from the list', () => {
    useStore.setState({ devices: new Map([['d', { id: 'd', name: 'Mac', role: 'tentacle', online: false }]]) });
    expect(devicePresence(useStore.getState(), 'd')).toBe('unknown');
    useStore.getState().setDevices([{ id: 'd', name: 'Mac', role: 'tentacle', online: false }]);
    expect(devicePresence(useStore.getState(), 'd')).toBe('offline');
    expect(devicePresence(useStore.getState(), 'gone')).toBe('unknown');
    expect(devicePresence(useStore.getState(), undefined)).toBe('unknown');
  });

  it('this PC starting; other computers keep their own presence', () => {
    useStore.getState().setDevices([
      { id: 'pc', name: 'This PC', role: 'tentacle', online: false },
      { id: 'box', name: 'Build Box', role: 'tentacle', online: false },
    ]);
    useStore.getState().setThisPCStartingId('pc');
    expect(devicePresence(useStore.getState(), 'pc')).toBe('starting');
    expect(devicePresence(useStore.getState(), 'box')).toBe('offline');
  });
});
