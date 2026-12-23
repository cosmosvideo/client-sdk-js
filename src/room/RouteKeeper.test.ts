import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerList } from '../options';
import type { CoreRoom } from './CoreRoom';
import type RTCEngine from './RTCEngine';
import { RouteKeeper } from './RouteKeeper';
import { EngineEvent } from './events';
import * as routes from './routes';
import type { Measured, Route } from './routes';

const cloudflare = { urls: 'turn:cf.test:3478' };
const ownTurn = { urls: 'turn:us.test:3478' };

/** a room on `wss://eu.test`; `world` says what each way loses */
function setup(given: Partial<ServerList> = {}) {
  const world: Record<string, number> = {};
  const name = (r: Route) => [new URL(r.url).hostname.split('.')[0], r.relay?.urls].join('|');
  const looks: { at: number; minMs?: number; ways: string[] }[] = [];
  vi.spyOn(routes, 'measureRoutes').mockImplementation(
    async (ways, _current, _token, options, signal) => {
      const { minMs, adjust } = { adjust: (all: Measured[]) => all, ...options };
      looks.push({ at: performance.now(), minMs, ways: ways.map(name) });
      await new Promise((resolve) => setTimeout(resolve, minMs));
      signal?.throwIfAborted();
      return adjust(
        ways.map((route): Measured => ({
          route,
          packets: 750,
          lossUp: world[name(route)] ?? 0,
          lossDown: 0,
          rttMs: 50,
        })),
      );
    },
  );
  const answers = new Set(['wss://eu.test', 'wss://us.test', 'wss://ap.test']);
  vi.spyOn(routes, 'firstToAnswer').mockImplementation(async (urls) => {
    const url = urls.find((u) => answers.has(u));
    if (!url) await new Promise((resolve) => setTimeout(resolve, 1000));
    return url;
  });

  const engine = Object.assign(new EventEmitter(), {
    serverUrl: 'wss://eu.test',
    accessToken: 'token',
    isBroken: false,
    relayOnly: undefined as RTCIceServer | undefined,
    onLineLoss: undefined as RTCEngine['onLineLoss'],
    onServerStops: undefined as RTCEngine['onServerStops'],
    changeWay: vi.fn((relay?: RTCIceServer) => {
      engine.relayOnly = relay;
      engine.emit(EngineEvent.Resuming, true);
    }),
    joinElsewhere: vi.fn(async (url: string, relay?: RTCIceServer) => {
      engine.serverUrl = url;
      engine.relayOnly = relay;
      engine.emit(EngineEvent.Restarting);
      engine.emit(EngineEvent.Restarted);
    }),
  });
  const decisions: any[] = [];
  const keeper = new RouteKeeper({ logRoute: () => {} } as unknown as CoreRoom, {
    urls: ['wss://eu.test', 'wss://us.test', 'wss://ap.test'],
    relays: [cloudflare],
    ...given,
    onDecision: (d) => decisions.push(d),
  });
  keeper.watch(engine as unknown as RTCEngine);

  const up = { packets: 0, lost: 0 };
  /** the server reports every 2.5 s, 125 packets each time */
  const call = async (seconds: number, loss: number) => {
    for (let t = 0; t < seconds; t += 2.5) {
      up.packets += 125;
      up.lost += 125 * loss;
      engine.onLineLoss?.({ up: { ...up }, down: { packets: 0, lost: 0 } });
      await vi.advanceTimersByTimeAsync(2500);
    }
  };
  const events = () => decisions.map((d) => d.event);
  return { world, looks, engine, keeper, call, decisions, events, answers };
}

/** the look after the first connection, everything is clean */
async function connected(given?: Partial<ServerList>) {
  const s = setup(given);
  s.engine.emit(EngineEvent.Connected);
  await s.call(20, 0);
  s.looks.length = 0;
  s.decisions.length = 0;
  return s;
}

describe('RouteKeeper', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('measures every way for 15 s after the first connection', async () => {
    const s = setup({ ownRelays: [ownTurn] });
    s.world['eu|'] = 0.03;
    s.engine.emit(EngineEvent.Connected);
    await s.call(20, 0);
    expect(s.looks).toHaveLength(1);
    expect(s.looks[0].minMs).toBe(15_000);
    // another server is not reached through our own TURN: who gets there well gets to eu through it
    expect(s.looks[0].ways).toEqual([
      'eu|',
      'eu|turn:cf.test:3478',
      'eu|turn:us.test:3478',
      'us|',
      'us|turn:cf.test:3478',
      'ap|',
      'ap|turn:cf.test:3478',
    ]);
    expect(s.engine.changeWay).toHaveBeenCalledWith(cloudflare);
  });

  it('does nothing while the own line is clean', async () => {
    const s = await connected();
    s.world['eu|'] = 0.1; // somebody else would see it, the server does not
    await s.call(180, 0.005);
    expect(s.looks).toHaveLength(0);
  });

  it('looks sooner the more is lost, for 5 to 15 s', async () => {
    const bad = await connected();
    const start = performance.now();
    await bad.call(15, 0.1);
    expect(bad.looks[0].at - start).toBeLessThanOrEqual(5000);
    expect(bad.looks[0].minMs).toBe(5000);

    const slight = await connected();
    const start2 = performance.now();
    await slight.call(40, 0.012);
    expect(slight.looks[0].at - start2).toBeGreaterThan(20_000);
    expect(slight.looks[0].minMs).toBe(15_000);
  });

  it('looks again once a minute while nothing is better', async () => {
    const s = await connected();
    for (const way of ['eu|', 'eu|turn:cf.test:3478', 'us|', 'us|turn:cf.test:3478']) {
      s.world[way] = 0.03;
    }
    s.world['ap|'] = s.world['ap|turn:cf.test:3478'] = 0.03;
    await s.call(215, 0.03);
    expect(s.events()).toEqual(['stay', 'stay', 'stay', 'stay']);
    const pauses = s.looks.slice(1).map((l, i) => l.at - s.looks[i].at);
    pauses.forEach((p) => {
      expect(p).toBeGreaterThanOrEqual(60_000);
      expect(p).toBeLessThan(65_000);
    });
    expect(s.looks.slice(1).map((l) => l.minMs)).toEqual([15_000, 15_000, 15_000]);
  });

  it('looks at once when the loss has grown by a point, beyond chance', async () => {
    const s = await connected();
    Object.assign(s.world, { 'eu|': 0.03, 'eu|turn:cf.test:3478': 0.03, 'us|': 0.03, 'ap|': 0.03 });
    Object.assign(s.world, { 'us|turn:cf.test:3478': 0.03, 'ap|turn:cf.test:3478': 0.03 });
    await s.call(25, 0.03);
    expect(s.looks).toHaveLength(1);
    await s.call(20, 0.1);
    expect(s.looks).toHaveLength(2);
    expect(s.looks[1].at - s.looks[0].at).toBeLessThan(40_000);
    expect(s.decisions[1].why).toBe('loses more');
  });

  it('goes back and remembers a way that is not what it was measured to be', async () => {
    const s = await connected();
    s.world['eu|'] = 0.05;
    await s.call(15, 0.05);
    expect(s.engine.changeWay).toHaveBeenLastCalledWith(cloudflare);
    s.world['eu|'] = 0;
    await s.call(25, 0.08); // measured clean, but not for the call
    expect(s.events()).toEqual(['better way', 'worse than measured', 'better way']);
    expect(s.engine.changeWay).toHaveBeenLastCalledWith(undefined);
    s.world['eu|'] = 0.05;
    await s.call(25, 0.05); // now Cloudflare is measured clean again, and not believed
    expect(s.engine.joinElsewhere).toHaveBeenCalledWith('wss://us.test', undefined);
  });

  it('does not blame the new way for what is still lost on the old one', async () => {
    const s = await connected();
    s.world['eu|'] = 0.1;
    await s.call(10, 0.1);
    expect(s.engine.changeWay).toHaveBeenCalledTimes(1);
    await s.call(5, 0.1);
    await s.call(60, 0);
    expect(s.events()).toEqual(['better way']);
  });

  it('believes the measurement again after an hour', async () => {
    const s = await connected();
    Object.assign(s.world, { 'us|': 0.05, 'ap|': 0.05, 'us|turn:cf.test:3478': 0.05 });
    Object.assign(s.world, { 'ap|turn:cf.test:3478': 0.05, 'eu|': 0.05 });
    await s.call(15, 0.05);
    s.world['eu|'] = 0;
    await s.call(25, 0.08);
    s.world['eu|'] = 0.05;
    await s.call(120, 0.05);
    expect(s.engine.relayOnly).toBe(undefined);
    await s.call(3600, 0.05);
    expect(s.engine.relayOnly).toEqual(cloudflare);
  });

  it('does not run back and forth when the loss jumps from way to way', async () => {
    const s = await connected();
    const cf = 'eu|turn:cf.test:3478';
    const lossHere = () => s.world[s.engine.relayOnly ? cf : 'eu|'];
    await s.call(5, 0.03); // short: moves nobody
    await s.call(30, 0);
    expect(s.looks).toHaveLength(0);
    for (let i = 0; i < 4; i++) {
      Object.assign(s.world, { 'eu|': i % 2 ? 0 : 0.05, [cf]: i % 2 ? 0.05 : 0 });
      for (let t = 0; t < 70; t += 2.5) await s.call(2.5, lossHere());
    }
    expect(s.engine.changeWay).toHaveBeenCalledTimes(4); // once for each jump, never more
    expect(s.engine.joinElsewhere).not.toHaveBeenCalled();
  });

  it('joins another server when no way to the own one is clean, and measures no more there', async () => {
    const s = await connected();
    Object.assign(s.world, { 'eu|': 0.05, 'eu|turn:cf.test:3478': 0.05 });
    await s.call(15, 0.05);
    expect(s.engine.joinElsewhere).toHaveBeenCalledWith('wss://us.test', undefined);
    await s.call(60, 0);
    expect(s.looks).toHaveLength(1);
  });

  it('goes to another server that answers when its own is dead, then measures', async () => {
    const s = setup();
    s.world['us|'] = s.world['us|turn:cf.test:3478'] = 0.04;
    s.engine.emit(EngineEvent.Connected);
    await s.call(20, 0);
    s.answers.delete('wss://eu.test');
    s.engine.isBroken = true;
    s.engine.emit(EngineEvent.Resuming, false);
    await vi.advanceTimersByTimeAsync(1100);
    expect(s.engine.joinElsewhere).toHaveBeenCalledWith('wss://ap.test'); // us lost 4 % before
    s.engine.isBroken = false;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(s.looks).toHaveLength(2);
    expect(s.looks[1].minMs).toBe(15_000);
  });

  it('stays when its connection broke and the server answers', async () => {
    const s = await connected();
    s.engine.isBroken = true;
    s.engine.emit(EngineEvent.Resuming, false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.engine.joinElsewhere).not.toHaveBeenCalled();
  });

  it('gives up a look when the connection starts anew', async () => {
    const s = await connected();
    await s.call(2.5, 0.2);
    expect(s.looks).toHaveLength(1);
    s.engine.emit(EngineEvent.Restarting);
    s.engine.emit(EngineEvent.Restarted);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.looks).toHaveLength(2);
    expect(s.events()).toEqual(['stay']);
  });
});
