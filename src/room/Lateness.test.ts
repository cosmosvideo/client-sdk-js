import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Lateness, heardMs, usesTcp } from './Lateness';

/** sends every 100 ms; `rtt` says how long each packet takes, nothing: it never comes back */
function run(late: Lateness, count: number, rtt: (n: number) => number | undefined) {
  for (let n = 0; n < count; n++) {
    late.tick();
    late.sent(n);
    const ms = rtt(n);
    if (ms !== undefined) setTimeout(() => late.answered(n), ms);
    vi.advanceTimersByTime(100);
  }
}

describe('Lateness', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('counts what takes 100 ms more than the best time', () => {
    const late = new Lateness(100);
    run(late, 100, (n) => (n === 0 ? 40 : n % 10 === 5 ? 141 : 139));
    expect(late.seen()?.loss).toBeCloseTo(0.1);
  });

  it('counts what never comes back, but not what is still on its way', () => {
    const late = new Lateness(100);
    run(late, 50, (n) => (n >= 20 && n < 30 ? undefined : 40));
    late.tick();
    late.sent(50);
    expect(late.seen()).toMatchObject({ count: 50, loss: 0.2 });
  });

  it('lets packets that come late together prove as little as one', () => {
    const apart = new Lateness(100);
    run(apart, 100, (n) => (n % 10 === 5 ? 300 : 40));
    const together = new Lateness(100);
    run(together, 100, (n) => (n >= 50 && n < 60 ? 300 : 40));
    expect(apart.seen()).toMatchObject({ count: 100, packets: 100 });
    expect(together.seen()).toMatchObject({ count: 100, packets: 10 });
  });

  it('knows nothing before the first answer', () => {
    const late = new Lateness(100);
    run(late, 50, () => undefined);
    expect(late.seen()).toBe(undefined);
  });

  it('does not blame the way for a page that stood still', () => {
    const late = new Lateness(100);
    run(late, 50, () => 40);
    late.tick();
    late.sent(50);
    vi.advanceTimersByTime(3000);
    late.answered(50);
    late.tick();
    expect(late.seen()).toMatchObject({ count: 50, loss: 0 });
  });

  it('forgets what is old, but not the best time', () => {
    const late = new Lateness(100, 5000);
    run(late, 50, () => 40);
    run(late, 100, () => 200);
    expect(late.seen()?.loss).toBe(1);
    expect(late.seen()?.count).toBeLessThanOrEqual(51);
    late.reset();
    run(late, 50, () => 200);
    expect(late.seen()?.loss).toBe(0);
  });
});

describe('usesTcp', () => {
  const stats = (local: object) =>
    new Map<string, object>([
      ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
      ['p', { type: 'candidate-pair', localCandidateId: 'l' }],
      ['l', { type: 'local-candidate', ...local }],
    ]) as unknown as RTCStatsReport;

  it('looks at the way to the relay, not behind it', () => {
    expect(usesTcp(stats({ protocol: 'udp' }))).toBe(false);
    expect(usesTcp(stats({ protocol: 'tcp' }))).toBe(true);
    expect(usesTcp(stats({ protocol: 'udp', relayProtocol: 'tls' }))).toBe(true);
    expect(usesTcp(stats({ protocol: 'udp', relayProtocol: 'udp' }))).toBe(false);
    expect(usesTcp(new Map() as unknown as RTCStatsReport)).toBe(undefined);
  });
});

describe('heardMs', () => {
  const stats = (pair: object) =>
    new Map<string, any>([
      ['T', { type: 'transport', selectedCandidatePairId: 'P' }],
      ['P', { type: 'candidate-pair', timestamp: 10_000, ...pair }],
    ]) as unknown as RTCStatsReport;

  it('says how long ago anything came, if the browser knows', () => {
    expect(heardMs(stats({ lastPacketReceivedTimestamp: 9_400 }))).toBe(600);
    expect(heardMs(stats({ lastPacketReceivedTimestamp: 10_002 }))).toBe(0);
    expect(heardMs(stats({}))).toBeUndefined();
    expect(heardMs(new Map() as unknown as RTCStatsReport)).toBeUndefined();
  });
});
