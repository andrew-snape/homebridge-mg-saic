import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MgSaicPlatform } from '../src/platform.ts';
import { SaicError } from '../src/saic-client.ts';

const MIN = 60_000;

function makePlatform(config = {}) {
  const log = { info: vi.fn(), debug: vi.fn(), warn: vi.fn() };
  const platform = new MgSaicPlatform(log, { username: 'a@example.com', password: 'x', ...config }, { on: vi.fn() });
  platform.client = {
    token: '',
    get isLoggedIn() { return Boolean(this.token); },
    login: vi.fn(async function login() { this.token = 't'; }),
    vehicleList: vi.fn().mockResolvedValue({ vinList: [{ vin: 'TESTVIN123' }] }),
  };
  platform.registerAccessory = vi.fn();
  platform.startPolling = vi.fn();
  return platform;
}

describe('startup', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('starts once when everything answers', async () => {
    const p = makePlatform();
    await p.didFinishLaunching();
    await vi.advanceTimersByTimeAsync(120 * MIN);
    expect(p.registerAccessory).toHaveBeenCalledExactlyOnceWith('TESTVIN123');
    expect(p.startPolling).toHaveBeenCalledTimes(1);
  });

  it('tries again a minute later when the internet is down', async () => {
    const p = makePlatform();
    p.client.login.mockRejectedValueOnce(new TypeError('fetch failed'));
    await p.didFinishLaunching();
    expect(p.startPolling).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(p.registerAccessory).toHaveBeenCalledWith('TESTVIN123');
    expect(p.startPolling).toHaveBeenCalledTimes(1);
  });

  it('does not log in again when only the vehicle list failed', async () => {
    const p = makePlatform();
    p.client.vehicleList.mockRejectedValueOnce(new TypeError('fetch failed'));
    await p.didFinishLaunching();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(p.client.login).toHaveBeenCalledTimes(1);
    expect(p.startPolling).toHaveBeenCalledTimes(1);
  });

  it('waits the full poll interval after SAIC refuses the login', async () => {
    const p = makePlatform();
    p.client.login.mockRejectedValue(new SaicError('wrong password', 401));
    await p.didFinishLaunching();
    await vi.advanceTimersByTimeAsync(14 * MIN);
    expect(p.client.login).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(p.client.login).toHaveBeenCalledTimes(2);
  });

  it('starts straight away offline when the VIN is configured', async () => {
    const p = makePlatform({ vin: 'MYVIN' });
    p.client.login.mockRejectedValue(new TypeError('fetch failed'));
    p.client.vehicleList.mockRejectedValue(new TypeError('fetch failed'));
    await p.didFinishLaunching();
    expect(p.registerAccessory).toHaveBeenCalledWith('MYVIN');
    expect(p.startPolling).toHaveBeenCalledTimes(1);
  });
});
