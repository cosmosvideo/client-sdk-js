import { describe, expect, it } from 'vitest';
import {
  type Measured,
  type Route,
  average,
  betterRoute,
  cleanUdp,
  lookForMs,
  orderRoutes,
  rankRoutes,
} from './routes';

const way = (url: string, loss: number, rttMs: number, more: Partial<Measured> = {}): Measured => ({
  route: { url },
  packets: 500,
  lossUp: loss,
  lossDown: 0,
  rttMs,
  ...more,
});
const relay = (url: string, urls: string) => ({ route: { url, relay: { urls } } });
const eu = { url: 'eu' };
const names = (list: Measured[]) => list.map((m) => m.route.url);
const ranked = (...all: Measured[]) => names(rankRoutes(all, eu));

describe('choice of a route', () => {
  it('puts loss before the round trip', () => {
    expect(ranked(way('eu', 0.015, 20), way('us', 0, 300))).toEqual(['us', 'eu']);
  });

  it('puts the own server first within half a point, then the round trip', () => {
    expect(ranked(way('us', 0, 90), way('ap', 0, 30), way('eu', 0.002, 120))).toEqual([
      'eu',
      'ap',
      'us',
    ]);
  });

  it('leaves out ways above 500 ms', () => {
    expect(ranked(way('eu', 0.02, 20), way('us', 0.01, 90), way('far', 0, 501))).toEqual([
      'us',
      'eu',
    ]);
  });

  it('takes them back when fewer than two are left', () => {
    expect(ranked(way('eu', 0.02, 20), way('far', 0, 700))).toEqual(['far', 'eu']);
  });

  it('leaves out ways that do not work', () => {
    expect(ranked(way('eu', 0.02, 20), way('us', 0, 90, { packets: 0 }))).toEqual(['eu']);
  });

  it('takes TCP only when nothing works over UDP', () => {
    const tcp = way('us', 0, 90, { tcp: true });
    expect(ranked(way('eu', 0.05, 20), tcp)).toEqual(['eu']);
    expect(ranked(way('eu', 0, 20, { packets: 0 }), tcp)).toEqual(['us']);
  });

  it('leaves TCP for a way over UDP', () => {
    const all = [way('eu', 0, 20, { tcp: true }), way('us', 0, 90)];
    expect(betterRoute(all, eu)?.route.url).toBe('us');
  });

  it('takes the clean way over UDP to the own server for who is on TCP', () => {
    const tcp = way('eu', 0, 20, { tcp: true });
    const turn = (loss: number, rttMs = 90) => way('eu', loss, rttMs, relay('eu', 'turn:cf'));
    expect(cleanUdp([tcp, turn(0.01), way('us', 0, 20)], eu)?.route.relay?.urls).toBe('turn:cf');
    expect(cleanUdp([tcp, turn(0.011), way('us', 0, 20)], eu)).toBe(undefined);
    expect(cleanUdp([tcp, turn(0, 501)], eu)).toBe(undefined);
    expect(cleanUdp([tcp, { ...turn(0), packets: 0 }], eu)).toBe(undefined);
  });

  it('compares ways over TCP by what comes late, which proves less when it comes in runs', () => {
    const tcp = (url: string, loss: number, proof: number) =>
      way(url, loss, 20, { tcp: true, lossDown: loss, proof, packets: 750 });
    expect(betterRoute([tcp('eu', 0.1, 40), tcp('us', 0, 750)], eu)).toBe(undefined);
    expect(betterRoute([tcp('eu', 0.2, 150), tcp('us', 0.01, 300)], eu)?.route.url).toBe('us');
  });

  it('stays when the best way is not half a point better', () => {
    expect(betterRoute([way('eu', 0.006, 90), way('us', 0.002, 20)], eu)).toBe(undefined);
  });

  it('never leaves for a shorter round trip', () => {
    expect(betterRoute([way('eu', 0, 300), way('us', 0, 20)], eu)).toBe(undefined);
  });

  it('does not take chance for a better way', () => {
    const all = [way('eu', 0.034, 20, { packets: 1488 }), way('us', 0.027, 90, { packets: 1488 })];
    expect(betterRoute(all, eu)).toBe(undefined);
    all[1].lossUp = 0.01;
    expect(betterRoute(all, eu)?.route.url).toBe('us');
  });

  it('finds a clean way next to 5 % of loss in 5 s', () => {
    const all = [way('eu', 0.05, 20, { packets: 250 }), way('us', 0, 90, { packets: 250 })];
    expect(betterRoute(all, eu)?.route.url).toBe('us');
  });

  it('looks for as long as 0.3 s of sound take to go missing', () => {
    expect([0.01, 0.03, 0.1, 0.3].map((loss) => lookForMs(loss, 5000, 15_000))).toEqual([
      15_000, 10_000, 5000, 5000,
    ]);
  });

  it('rather changes the way to the same server, also when another one is nearer', () => {
    const all = [way('eu', 0.03, 20), way('eu', 0, 300, relay('eu', 'turn:cf')), way('us', 0, 20)];
    expect(betterRoute(all, eu)?.route.relay?.urls).toBe('turn:cf');
  });

  it('leaves a way that has stopped working', () => {
    const all = [way('eu', 1, 20, { packets: 0 }), way('us', 0.01, 90)];
    expect(betterRoute(all, eu)?.route.url).toBe('us');
  });

  it('tries the ways in the order of what is known, ways that do not work last', () => {
    const measured = [
      way('dead', 1, Infinity, { packets: 0 }),
      way('tcp', 0, 20, { tcp: true }),
      way('far', 0, 501),
      way('bad', 0.05, 20),
      way('us', 0, 90),
      way('ap', 0, 30),
      way('eu', 0.002, 120, relay('eu', 'turn:cf')),
    ];
    const all: Route[] = [...measured.map((m) => m.route), { url: 'new' }];
    expect(orderRoutes(all, measured, eu).map((r) => r.url)).toEqual([
      'eu',
      'ap',
      'us',
      'new',
      'bad',
      'far',
      'tcp',
      'dead',
    ]);
  });

  it('keeps the order of the list while nothing is known, the own server first', () => {
    const all: Route[] = [{ url: 'us' }, relay('eu', 'turn:cf').route, { url: 'ap' }];
    expect(orderRoutes(all, [], eu).map((r) => r.url)).toEqual(['eu', 'us', 'ap']);
  });

  it('counts a turn in which a way did not work as lost', () => {
    const all = average([
      way('us', 0.01, 90, { packets: 200 }),
      way('us', 1, Infinity, { packets: 0, lossDown: 1 }),
      way('us', 0.01, 80, { packets: 200 }),
    ]);
    expect(all).toMatchObject({ packets: 400, rttMs: 80 });
    expect(all.lossUp).toBeCloseTo(0.34);
  });
});
