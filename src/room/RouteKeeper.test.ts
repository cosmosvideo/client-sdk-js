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
  /** ways that go over TCP, and the call itself */
  const tcp = new Set<string>();
  const net = { tcp: false, late: 0, answers: true };
  const name = (r: Route) => [new URL(r.url).hostname.split('.')[0], r.relay?.urls].join('|');
  type Look = { at: number; minMs?: number; ways: string[] };
  const looks: Look[] = [];
  /** the turns of the round: two ways for exactly 5 s */
  const turns: Look[] = [];
  const running: (AbortSignal | undefined)[] = [];
  vi.spyOn(routes, 'measureRoutes').mockImplementation(
    async (ways, _current, _token, options, signal) => {
      const { minMs, maxMs, adjust } = { adjust: (all: Measured[]) => all, ...options };
      const list = maxMs === 5000 ? turns : looks;
      list.push({ at: performance.now(), minMs, ways: ways.map(name) });
      expect(running.every((r) => r?.aborted)).toBe(true); // never two measurements side by side
      running.splice(0, 1, signal);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, minMs);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (running[0] === signal) running.length = 0;
      signal?.throwIfAborted();
      return adjust(
        ways.map((route): Measured => ({
          route,
          packets: 750,
          lossUp: world[name(route)] ?? 0,
          lossDown: 0,
          rttMs: 50,
          ...(tcp.has(name(route)) ? { tcp: true, proof: 100 } : {}),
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
    onPing: undefined as RTCEngine['onPing'],
    usesTcp: async () => net.tcp,
    /** late pings come in runs of three */
    ping: vi.fn((number: number) => {
      const late = net.late && Math.floor(number / 3) % Math.round(1 / net.late) === 0;
      if (net.answers) setTimeout(() => engine.onPing?.(number), late ? 400 : 60);
    }),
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
  return { world, tcp, net, looks, turns, engine, keeper, call, decisions, events, answers };
}

/** the round after the first connection, everything is clean */
async function connected(given?: Partial<ServerList>) {
  const s = setup(given);
  s.engine.emit(EngineEvent.Connected);
  await s.call(50, 0);
  s.turns.length = 0;
  s.decisions.length = 0;
  return s;
}

describe('RouteKeeper', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('measures every way in turns after the first connection and every 30 min, and moves nobody', async () => {
    const s = setup({ ownRelays: [ownTurn] });
    s.world['eu|'] = 0.03;
    s.engine.emit(EngineEvent.Connected);
    await s.call(65, 0);
    // another server is not reached through our own TURN: who gets there well gets to eu through it
    const one = [
      ['eu|', 'eu|turn:cf.test:3478'],
      ['eu|turn:us.test:3478', 'us|'],
      ['us|turn:cf.test:3478', 'ap|'],
      ['ap|turn:cf.test:3478'],
    ];
    expect(s.turns.map((t) => t.ways)).toEqual([...one, ...one, ...one]);
    expect(s.events()).toEqual(['round']);
    await s.call(29 * 60, 0);
    expect(s.turns).toHaveLength(12);
    await s.call(120, 0);
    expect(s.turns).toHaveLength(24);
    expect(s.looks).toHaveLength(0);
    expect(s.engine.changeWay).not.toHaveBeenCalled();
    expect(s.engine.joinElsewhere).not.toHaveBeenCalled();
  });

  it('begins with the ways that were clean in the round, three at a time', async () => {
    const s = setup({ ownRelays: [ownTurn] });
    Object.assign(s.world, { 'eu|turn:cf.test:3478': 0.05, 'eu|turn:us.test:3478': 0.05 });
    Object.assign(s.world, { 'us|': 0.05 });
    s.engine.emit(EngineEvent.Connected);
    await s.call(65, 0);
    // since then everything but one way has become bad
    for (const way of ['eu|', 'us|turn:cf.test:3478', 'ap|', 'ap|turn:cf.test:3478']) {
      s.world[way] = 0.1;
    }
    s.world['us|'] = 0;
    await s.call(25, 0.1);
    expect(s.looks.map((l) => l.ways)).toEqual([
      ['eu|', 'us|turn:cf.test:3478', 'ap|', 'ap|turn:cf.test:3478'],
      ['eu|', 'eu|turn:cf.test:3478', 'eu|turn:us.test:3478', 'us|'],
    ]);
    expect(s.engine.joinElsewhere).toHaveBeenCalledWith('wss://us.test', undefined);
  });

  it('looks at once when the line loses during the round, which goes on after it', async () => {
    const s = setup();
    s.world['eu|'] = 0.1;
    s.engine.emit(EngineEvent.Connected);
    await s.call(10, 0.1);
    expect(s.looks).toHaveLength(1);
    expect(s.looks[0].ways).toEqual(['eu|', 'eu|turn:cf.test:3478', 'us|', 'us|turn:cf.test:3478']);
    await s.call(60, 0);
    expect(s.engine.changeWay).toHaveBeenCalledWith(cloudflare);
    expect(s.events()).toEqual(['better way', 'round']);
    expect(s.turns).toHaveLength(9 + 1); // the one that was broken off once more
  });

  it('stops everything when the room is left', async () => {
    const s = setup();
    s.engine.emit(EngineEvent.Connected);
    await s.call(5, 0);
    const { length } = s.turns;
    s.keeper.stop();
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(s.turns).toHaveLength(length);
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
    expect(s.events()).toEqual(['stay', 'stay', 'stay']);
    expect(s.looks.map((l) => l.minMs)).toEqual([10_000, 10_000, 15_000, 15_000, 15_000, 15_000]);
    // from the end of one look to the beginning of the next
    for (const i of [2, 4]) {
      const pause = s.looks[i].at - s.looks[i - 1].at - s.looks[i - 1].minMs!;
      expect(pause).toBeGreaterThanOrEqual(60_000);
      expect(pause).toBeLessThan(65_000);
    }
  });

  it('looks at once when the loss has grown by a point, beyond chance', async () => {
    const s = await connected();
    Object.assign(s.world, { 'eu|': 0.03, 'eu|turn:cf.test:3478': 0.03, 'us|': 0.03, 'ap|': 0.03 });
    Object.assign(s.world, { 'us|turn:cf.test:3478': 0.03, 'ap|turn:cf.test:3478': 0.03 });
    await s.call(35, 0.03);
    expect(s.looks).toHaveLength(2);
    await s.call(20, 0.1);
    expect(s.looks).toHaveLength(4);
    expect(s.looks[2].at - s.looks[1].at).toBeLessThan(40_000);
    expect(s.decisions[1].why).toBe('loses more');
  });

  it('leaves a way that is not what it was measured to be; the way that was bad before comes last', async () => {
    const s = await connected();
    s.world['eu|'] = 0.05;
    await s.call(15, 0.05);
    expect(s.engine.changeWay).toHaveBeenLastCalledWith(cloudflare);
    s.world['eu|'] = 0;
    await s.call(25, 0.08); // measured clean, but not for the call
    expect(s.events()).toEqual(['better way', 'worse than measured', 'better way']);
    expect(s.looks[1].ways).toEqual(['eu|turn:cf.test:3478', 'us|', 'us|turn:cf.test:3478', 'ap|']);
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
    const lossHere = () =>
      s.engine.serverUrl === 'wss://eu.test' ? s.world[s.engine.relayOnly ? cf : 'eu|'] : 0;
    await s.call(5, 0.03); // short: moves nobody
    await s.call(30, 0);
    expect(s.looks).toHaveLength(0);
    for (let i = 0; i < 4; i++) {
      Object.assign(s.world, { 'eu|': i % 2 ? 0 : 0.05, [cf]: i % 2 ? 0.05 : 0 });
      for (let t = 0; t < 70; t += 2.5) await s.call(2.5, lossHere());
    }
    // both ways to the own server have been bad by then: another one, and that is the end of it
    expect(s.engine.changeWay).toHaveBeenCalledTimes(1);
    expect(s.engine.joinElsewhere).toHaveBeenCalledTimes(1);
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
    s.turns.length = 0;
    s.engine.isBroken = true;
    s.engine.emit(EngineEvent.Resuming, false);
    await vi.advanceTimersByTimeAsync(1100);
    expect(s.engine.joinElsewhere).toHaveBeenCalledWith('wss://ap.test'); // us lost 4 % before
    s.engine.isBroken = false;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(s.looks).toHaveLength(0);
    expect(s.turns[0].ways[0]).toBe('ap|'); // a new round
    expect(s.turns).toHaveLength(4);
  });

  it('stays when its connection broke and the server answers', async () => {
    const s = await connected();
    s.engine.isBroken = true;
    s.engine.emit(EngineEvent.Resuming, false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.engine.joinElsewhere).not.toHaveBeenCalled();
  });

  describe('over TCP', () => {
    /** the call and every way go over TCP */
    async function onTcp(late: number) {
      const s = setup();
      s.net.tcp = true;
      s.net.late = late;
      for (const url of ['eu', 'us', 'ap']) s.tcp.add(`${url}|`).add(`${url}|turn:cf.test:3478`);
      s.engine.emit(EngineEvent.Connected);
      await s.call(50, 0);
      return s;
    }

    it('does not ping over UDP', async () => {
      const s = await connected();
      await s.call(60, 0);
      expect(s.engine.ping).not.toHaveBeenCalled();
    });

    it('does nothing while no more than 5 % of the pings come late, whatever the server counts', async () => {
      const s = await onTcp(0.04);
      await s.call(60, 0.1);
      expect(s.engine.ping).toHaveBeenCalled();
      expect(s.looks).toHaveLength(0);
      expect(s.events()).toEqual(['on TCP', 'round']);
    });

    it('looks after 15 s in which more come late, and takes the way with the fewest', async () => {
      const s = await onTcp(0);
      Object.assign(s.world, { 'eu|': 0.2, 'eu|turn:cf.test:3478': 0.2 });
      s.net.late = 0.2;
      const start = performance.now();
      await s.call(10, 0);
      expect(s.looks.length).toBeLessThanOrEqual(1);
      await s.call(15, 0);
      expect(s.looks).toHaveLength(1);
      expect(s.looks[0].at - start).toBeLessThanOrEqual(15_000);
      expect(s.engine.joinElsewhere).toHaveBeenCalledWith('wss://us.test', undefined);
    });

    it('looks again a minute later while nothing is better', async () => {
      const s = await onTcp(0);
      for (const way of s.tcp) s.world[way] = 0.2;
      s.net.late = 0.2;
      await s.call(120, 0);
      expect(s.decisions.filter((d) => d.event === 'stay')).toHaveLength(2);
      expect(s.decisions.map((d) => d.why).filter(Boolean)).toEqual(['loses', 'still loses']);
    });

    it('judges nothing by a server that does not answer the pings', async () => {
      const s = await onTcp(0);
      s.keeper.stop();
      const old = setup();
      Object.assign(old.net, { tcp: true, answers: false });
      old.engine.emit(EngineEvent.Connected);
      await old.call(90, 0);
      expect(old.looks).toHaveLength(0);
    });

    it('does not count what comes late while the connection changes', async () => {
      const s = await onTcp(0);
      s.net.answers = false;
      s.engine.emit(EngineEvent.Resuming, true);
      await s.call(7.5, 0);
      s.net.answers = true;
      await s.call(60, 0);
      expect(s.looks).toHaveLength(0);
    });

    it('goes over to a clean way over UDP to the same server at the end of the round', async () => {
      const s = setup();
      s.net.tcp = true;
      s.tcp.add('eu|');
      s.engine.emit(EngineEvent.Connected);
      await s.call(42.5, 0);
      expect(s.engine.changeWay).not.toHaveBeenCalled();
      s.engine.changeWay.mockImplementationOnce((relay) => {
        s.net.tcp = false;
        s.engine.relayOnly = relay;
        s.engine.emit(EngineEvent.Resuming, true);
      });
      await s.call(60, 0);
      expect(s.engine.changeWay).toHaveBeenCalledTimes(1);
      expect(s.engine.changeWay).toHaveBeenCalledWith(cloudflare);
      expect(s.events()).toEqual(['on TCP', 'round', 'over UDP', 'on UDP']);
      expect(s.looks).toHaveLength(0);
    });

    it('takes the same way anew when only the call is on TCP', async () => {
      const s = setup();
      s.net.tcp = true;
      s.engine.emit(EngineEvent.Connected);
      await s.call(50, 0);
      expect(s.engine.changeWay).toHaveBeenCalledWith(undefined);
    });

    it('does not leave for UDP that loses, nor for another server, without need', async () => {
      const s = setup();
      s.net.tcp = true;
      s.tcp.add('eu|');
      s.world['eu|turn:cf.test:3478'] = 0.02;
      s.engine.emit(EngineEvent.Connected);
      await s.call(90, 0);
      expect(s.engine.changeWay).not.toHaveBeenCalled();
      expect(s.engine.joinElsewhere).not.toHaveBeenCalled();
    });

    it('remembers a way that did not bring it over to UDP', async () => {
      const s = setup();
      s.net.tcp = true;
      s.net.late = 0.2;
      s.tcp.add('eu|');
      s.world['eu|'] = 0.2;
      for (const way of ['us|', 'us|turn:cf.test:3478', 'ap|', 'ap|turn:cf.test:3478']) {
        s.tcp.add(way);
        s.world[way] = 0.2;
      }
      s.engine.emit(EngineEvent.Connected);
      await s.call(240, 0); // the call stays on TCP whatever is tried
      expect(s.events()).toContain('worse than measured');
      expect(s.engine.changeWay.mock.calls.length).toBeLessThanOrEqual(2);
    });
  });

  it('gives up a look when the connection starts anew', async () => {
    const s = await connected();
    await s.call(2.5, 0.2);
    expect(s.looks).toHaveLength(1);
    s.engine.emit(EngineEvent.Restarting);
    s.engine.emit(EngineEvent.Restarted);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(s.looks).toHaveLength(1);
    expect(s.events()).toEqual(['round']);
  });
});
