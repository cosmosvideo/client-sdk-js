import { describe, expect, it } from 'vitest';
import { type Measured, betterRoute, lookForMs, rankRoutes } from './routes';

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
});
