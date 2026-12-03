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

  // Only computers (tentacles) send a greeting: a phone, a browser or this
  // app itself online is green, never amber forever (Settings › Devices).
  it('only a computer waits for its greeting; an online phone or app is green (through the store)', () => {
    const store = () => useStore.getState();
    store().setDevices([
      { id: 'box', name: 'Build Box', role: 'tentacle', online: true },
      { id: 'phone', name: 'iPhone', role: 'app', online: true },
    ]);
    expect(devicePresence(store(), 'phone')).toBe('online');
    expect(devicePresence(store(), 'box')).toBe('awaitingGreeting');
    store().setDeviceGreeted('box');
    expect(devicePresence(store(), 'box')).toBe('online');

    // Joining later (device_joined) or coming back online (device_left, then a rejoin).
    store().upsertDevice({ id: 'web', name: 'Browser', role: 'app', online: true });
    expect(devicePresence(store(), 'web')).toBe('online');
    store().setDeviceOnline('phone', false);
    store().setDeviceOnline('phone', true);
    expect(devicePresence(store(), 'phone')).toBe('online');
    store().setDeviceOnline('box', false);
    store().setDeviceOnline('box', true);
    expect(devicePresence(store(), 'box')).toBe('awaitingGreeting');
    expect([...store().pendingGreetingIds]).toEqual(['box']);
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

  // QA p13 F4: with the phone itself offline, its computer stayed green.
  it('is unknown while this app\'s own connection is down, until the next auth_ok', () => {
    const store = () => useStore.getState();
    store().setStatus('connected');
    store().setDevices([
      { id: 'box', name: 'Build Box', role: 'tentacle', online: true },
      { id: 'old', name: 'Old Mac', role: 'tentacle', online: false },
    ]);
    store().setDeviceGreeted('box');
    expect(devicePresence(store(), 'box')).toBe('online');
    expect(devicePresence(store(), 'old')).toBe('offline');

    store().setStatus('connecting');
    expect(devicePresence(store(), 'box')).toBe('unknown');
    expect(devicePresence(store(), 'old')).toBe('unknown');
    store().setStatus('disconnected');
    expect(devicePresence(store(), 'box')).toBe('unknown');

    // Reconnected: auth_ok sets connected, then its device list.
    store().setStatus('connected');
    store().setDevices([{ id: 'box', name: 'Build Box', role: 'tentacle', online: true }, { id: 'old', name: 'Old Mac', role: 'tentacle', online: false }]);
    expect(devicePresence(store(), 'box')).toBe('awaitingGreeting');
    expect(devicePresence(store(), 'old')).toBe('offline');
  });

  it('a computer on the local link stays known while the relay connection is down', () => {
    const store = () => useStore.getState();
    store().setStatus('connected');
    store().setDevices([
      { id: 'pc', name: 'This PC', role: 'tentacle', online: true },
      { id: 'box', name: 'Build Box', role: 'tentacle', online: true },
    ]);
    store().setDeviceGreeted('pc');
    store().setDeviceLinked('pc', true);
    store().setStatus('connecting');
    expect(devicePresence(store(), 'pc')).toBe('online');
    expect(devicePresence(store(), 'box')).toBe('unknown');
    store().setDeviceLinked('pc', false);
    expect(devicePresence(store(), 'pc')).toBe('unknown');
  });
});
