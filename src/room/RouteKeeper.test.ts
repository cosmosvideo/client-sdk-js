import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerList } from '../options';
import type { CoreRoom } from './CoreRoom';
import type RTCEngine from './RTCEngine';
import { RouteKeeper } from './RouteKeeper';
import { SignalReconnectError } from './errors';
import { EngineEvent } from './events';
import * as routes from './routes';
import type { Measured, Route } from './routes';

/** a server says "ready" after 50 ms, one that does not answer never does, one that stops refuses */
const answers = new Map<string, 'ready' | 'silent' | 'refuses'>();
const sockets: { url: string; state: string }[] = [];
vi.mock('../api/HeldSocket', () => ({
  HeldSocket: class {
    state = 'opening';

    readyAt = 0;

    refusal?: Error;

    constructor(
      readonly url: string,
      token: string,
      private onChange: () => void,
    ) {
      expect(token).toBe('token');
      sockets.push(this);
      const how = answers.get(url) ?? 'ready';
      if (how === 'refuses') setTimeout(() => this.close(), 50);
      if (how === 'ready') {
        setTimeout(() => {
          if (this.state !== 'opening') return;
          this.state = 'ready';
          this.readyAt = performance.now();
          onChange();
        }, 50);
      }
    }

    close() {
      if (this.state === 'closed') return;
      this.state = 'closed';
      this.onChange();
    }
  },
}));

const cloudflare = { urls: 'turn:cf.test:3478' };

/** a room on `wss://eu.test`; `world` says what each way loses */
function setup(given: Partial<ServerList> = {}) {
  const world: Record<string, number> = {};
  /** ways that go over TCP, and the call itself */
  const tcp = new Set<string>();
  /** servers that have no room for one more measurement */
  const refused = new Set<string>();
  const net = { tcp: false, late: 0, answers: true, silentMs: 3500 as number | undefined };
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
          ...(refused.has(name(route)) ? { packets: 0, lossUp: 1, refused: true } : {}),
          ...(tcp.has(name(route)) ? { tcp: true, proof: 100 } : {}),
        })),
      );
    },
  );
  answers.clear();
  sockets.length = 0;
  vi.spyOn(Math, 'random').mockReturnValue(0);

  const engine = Object.assign(new EventEmitter(), {
    serverUrl: 'wss://eu.test',
    accessToken: 'token',
    isBroken: false,
    relayOnly: undefined as RTCIceServer | undefined,
    onLineLoss: undefined as RTCEngine['onLineLoss'],
    onPing: undefined as RTCEngine['onPing'],
    usesTcp: async () => net.tcp,
    /** late pings come in runs of three */
    ping: vi.fn((number: number) => {
      const late = net.late && Math.floor(number / 3) % Math.round(1 / net.late) === 0;
      if (net.answers) setTimeout(() => engine.onPing?.(number), late ? 400 : 60);
    }),
    transportsWork: true,
    /** ms since sound came, as the browser says it */
    heardMs: async (): Promise<number | undefined> => net.silentMs,
    chooser: undefined as RTCEngine['chooser'],
    /** the browser stays on the old way for some seconds */
    changeWay: vi.fn(async (relay?: RTCIceServer): Promise<boolean | undefined> => {
      engine.relayOnly = relay;
      await new Promise((resolve) => setTimeout(resolve, 5000));
      return true;
    }),
    carryTo: vi.fn(),
    /** what the engine does, without the connection */
    attempt: async (full: boolean) => {
      engine.isBroken = true;
      const choice = await engine.chooser!.choose(full);
      if (!choice) return choice;
      const { url } = choice.socket;
      if (url === engine.serverUrl) engine.changeWay(choice.relay);
      else engine.carryTo(url, choice.relay);
      engine.serverUrl = url;
      engine.relayOnly = choice.relay;
      return choice;
    },
    works: () => {
      engine.isBroken = false;
      engine.emit(EngineEvent.Resumed);
    },
    move: vi.fn(() => {
      engine.emit(EngineEvent.Resuming, true);
      engine.attempt(false).then(engine.works);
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
  return { world, refused, tcp, net, looks, turns, engine, keeper, call, decisions, events };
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
    const s = setup();
    s.world['eu|'] = 0.03;
    s.engine.emit(EngineEvent.Connected);
    await s.call(50, 0);
    const one = [
      ['eu|', 'eu|turn:cf.test:3478'],
      ['us|', 'us|turn:cf.test:3478'],
      ['ap|', 'ap|turn:cf.test:3478'],
    ];
    expect(s.turns.map((t) => t.ways)).toEqual([...one, ...one, ...one]);
    expect(s.events()).toEqual(['round']);
    await s.call(29 * 60, 0);
    expect(s.turns).toHaveLength(9);
    await s.call(120, 0);
    expect(s.turns).toHaveLength(18);
    expect(s.looks).toHaveLength(0);
    expect(s.engine.changeWay).not.toHaveBeenCalled();
    expect(s.engine.carryTo).not.toHaveBeenCalled();
  });

  it('begins with the ways that were clean in the round, three at a time', async () => {
    const s = setup();
    Object.assign(s.world, { 'eu|turn:cf.test:3478': 0.05, 'us|': 0.05 });
    s.engine.emit(EngineEvent.Connected);
    await s.call(50, 0);
    // since then everything but one way has become bad
    for (const way of ['eu|', 'us|turn:cf.test:3478', 'ap|', 'ap|turn:cf.test:3478']) {
      s.world[way] = 0.1;
    }
    s.world['us|'] = 0;
    await s.call(17.5, 0.1);
    expect(s.looks.map((l) => l.ways)).toEqual([
      ['eu|', 'us|turn:cf.test:3478', 'ap|', 'ap|turn:cf.test:3478'],
      ['eu|', 'eu|turn:cf.test:3478', 'us|'],
    ]);
    expect(s.engine.carryTo).toHaveBeenCalledWith('wss://us.test', undefined);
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

  it('takes a refused measurement for none: the numbers from before stay', async () => {
    const s = setup();
    s.world['us|'] = s.world['us|turn:cf.test:3478'] = 0.04;
    s.engine.emit(EngineEvent.Connected);
    await s.call(50, 0);
    s.refused.add('ap|').add('us|');
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(s.events()).toEqual(['round', 'round']);
    s.refused.clear();
    await s.call(30, 0.03);
    expect(s.looks[0].ways.slice(0, 2)).toEqual(['eu|', 'eu|turn:cf.test:3478']);
    expect(s.looks[0].ways).toContain('ap|'); // still known as clean
    expect(s.looks[0].ways).not.toContain('us|');
  });

  it('does not leave because its own server had no room for the measurement', async () => {
    const s = await connected();
    s.world['eu|'] = 0.03;
    s.refused.add('eu|');
    await s.call(35, 0.03);
    expect(s.looks).toHaveLength(1);
    expect(s.events()).toEqual(['stay']);
    expect(s.engine.move).not.toHaveBeenCalled();
    s.refused.clear();
    await s.call(65, 0.03); // the next look can compare
    expect(s.events()).toContain('better way');
  });

  it('spreads the rounds of those who came to a server together', async () => {
    const s = await connected();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    s.engine.serverUrl = 'wss://us.test';
    s.engine.emit(EngineEvent.Resumed);
    await vi.advanceTimersByTimeAsync(14_900);
    expect(s.turns).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.turns).toHaveLength(1);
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
    await s.call(17.5, 0.08); // measured clean, but not for the call
    expect(s.events()).toEqual(['better way', 'worse than measured', 'better way']);
    expect(s.looks[1].ways).toEqual(['eu|turn:cf.test:3478', 'us|', 'us|turn:cf.test:3478', 'ap|']);
    expect(s.engine.carryTo).toHaveBeenCalledWith('wss://us.test', undefined);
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

  it('leaves alone a way that does not work, for an hour', async () => {
    const s = await connected();
    s.world['eu|'] = 0.1;
    s.engine.changeWay.mockResolvedValue(false); // the engine is back on the old one
    await s.call(17.5, 0.1);
    expect(s.engine.changeWay.mock.calls).toEqual([[cloudflare]]);
    expect(s.events()).toEqual(['better way', 'worse than measured', 'better way']);
    expect(s.decisions[1]).toMatchObject({ relay: cloudflare.urls, loss: 100 });
    await s.call(2.5, 0);
    expect(s.engine.serverUrl).toBe('wss://us.test');
  });

  it('does not blame the new way when the connection breaks during the change', async () => {
    const s = await connected();
    s.world['eu|'] = 0.1;
    s.engine.changeWay.mockResolvedValue(undefined);
    await s.call(7.5, 0.1);
    await s.call(20, 0);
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
    expect(s.engine.carryTo).toHaveBeenCalledTimes(1);
  });

  it('joins another server when no way to the own one is clean, and measures no more there', async () => {
    const s = await connected();
    Object.assign(s.world, { 'eu|': 0.05, 'eu|turn:cf.test:3478': 0.05 });
    await s.call(15, 0.05);
    expect(s.engine.carryTo).toHaveBeenCalledWith('wss://us.test', undefined);
    await s.call(60, 0);
    expect(s.looks).toHaveLength(1);
  });

  describe('where a connection goes', () => {
    /** the connection has broken */
    async function broken(given?: Partial<ServerList>) {
      const s = await connected(given);
      sockets.length = 0;
      s.engine.transportsWork = false;
      s.engine.emit(EngineEvent.Resuming, false);
      return s;
    }
    const open = () => sockets.filter((x) => x.state !== 'closed').map((x) => x.url);
    const failure = new Error('no sound');

    it('asks all servers at once, joins the first that is ready and closes the others when it works', async () => {
      const s = setup();
      answers.set('wss://eu.test', 'silent');
      const attempt = s.engine.attempt(true);
      expect(sockets).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(50);
      expect((await attempt)?.socket.url).toBe('wss://us.test');
      await vi.advanceTimersByTimeAsync(2000);
      expect(open()).toHaveLength(3);
      s.engine.isBroken = false;
      s.engine.emit(EngineEvent.Connected);
      expect(open()).toEqual(['wss://us.test']); // it is the signal connection now
    });

    it('goes to another server that answers when its own is dead, then measures', async () => {
      const s = setup();
      s.world['us|'] = s.world['us|turn:cf.test:3478'] = 0.04;
      s.engine.emit(EngineEvent.Connected);
      await s.call(50, 0);
      answers.set('wss://eu.test', 'silent');
      s.turns.length = 0;
      s.engine.emit(EngineEvent.Resuming, false);
      const attempt = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(100); // nobody waits for the dead one
      expect((await attempt)?.socket.url).toBe('wss://ap.test'); // us lost 4 % before
      expect(s.events()).toContain('another server');
      s.engine.works();
      await vi.advanceTimersByTimeAsync(16_000);
      expect(s.looks).toHaveLength(0);
      expect(s.turns[0].ways[0]).toBe('ap|'); // a new round
      expect(s.turns).toHaveLength(4);
    });

    it('stays when its connection broke and the server answers, but not on the relay that broke', async () => {
      const s = await broken();
      s.engine.relayOnly = cloudflare;
      const attempt = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(50);
      expect((await attempt)?.socket.url).toBe('wss://eu.test');
      expect(s.engine.relayOnly).toBeUndefined();
    });

    it('resumes again on the only server when just the signal connection broke', async () => {
      const s = await broken({ urls: ['wss://eu.test'] });
      const first = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(50);
      await first;
      const severed = new SignalReconnectError('severed');
      expect(s.keeper.failed(severed, false)).toEqual({ full: false, now: false });
      const second = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(50);
      await second;
      expect(s.keeper.failed(failure, false)).toEqual({ full: true, now: true });
    });

    it('asks only its own server while sound still comes, for 5 s', async () => {
      const s = await broken();
      s.engine.transportsWork = true;
      s.net.silentMs = 20;
      answers.set('wss://eu.test', 'silent');
      const attempt = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(4900);
      expect(sockets.map((x) => x.url)).toEqual(['wss://eu.test']);
      await vi.advanceTimersByTimeAsync(200);
      expect((await attempt)?.socket.url).toBe('wss://us.test');
    });

    it('stays on its own server while sound still comes, and leaves it when it does not take us', async () => {
      const s = await broken();
      s.net.silentMs = 20;
      const attempt = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(50);
      const choice = await attempt;
      expect(choice?.socket.url).toBe('wss://eu.test');
      expect(choice?.timeoutMs).toBe(5000); // there are others
      expect(sockets).toHaveLength(1);
      expect(s.keeper.failed(failure, false)).toEqual({ full: false, now: true });
      const second = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(50);
      expect((await second)?.socket.url).toBe('wss://us.test');
    });

    it('asks all servers as soon as the sound stops too', async () => {
      const s = await broken();
      s.net.silentMs = 20;
      answers.set('wss://eu.test', 'silent');
      const attempt = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(700);
      expect(sockets).toHaveLength(1);
      s.net.silentMs = 1600;
      await vi.advanceTimersByTimeAsync(400);
      expect((await attempt)?.socket.url).toBe('wss://us.test');
    });

    it('asks all servers when the browser does not say whether sound comes', async () => {
      const s = await broken();
      s.net.silentMs = undefined;
      const attempt = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(50);
      await attempt;
      expect(sockets).toHaveLength(3);
    });

    it('keeps the relay when only the signal connection broke', async () => {
      const s = await broken();
      s.engine.relayOnly = cloudflare;
      s.engine.transportsWork = true;
      const attempt = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(50);
      expect((await attempt)?.relay).toEqual(cloudflare);
    });

    it('takes the session to the next server at once when one opens but brings no sound', async () => {
      const s = await broken();
      const first = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(50);
      expect((await first)?.timeoutMs).toBe(5000);
      expect(s.keeper.failed(failure, false)).toEqual({ full: false, now: true });
      const second = await s.engine.attempt(false); // open already
      expect(second?.socket.url).toBe('wss://us.test');
      expect(s.keeper.failed(failure, false)).toEqual({ full: false, now: true });
      const third = await s.engine.attempt(false);
      expect(third?.socket.url).toBe('wss://ap.test');
      expect(third?.timeoutMs).toBe(15_000); // nobody else is left
      // now a new session, on any server
      expect(s.keeper.failed(failure, false)).toEqual({ full: true, now: true });
      const again = s.engine.attempt(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(await again).toBeDefined();
      // and after a round of these the usual pauses
      expect(s.keeper.failed(failure, true)).toEqual({ full: true, now: true });
      await s.engine.attempt(true);
      expect(s.keeper.failed(failure, true)).toEqual({ full: true, now: true });
      await s.engine.attempt(true);
      expect(s.keeper.failed(failure, true)).toEqual({ full: true, now: false });
    });

    it('waits when nobody answers, and asks anew when the network is back', async () => {
      const s = await broken();
      for (const url of ['wss://eu.test', 'wss://us.test', 'wss://ap.test']) {
        answers.set(url, 'silent');
      }
      const first = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await first).toBeUndefined();
      expect(open()).toEqual([]);
      expect(s.keeper.failed(failure, false)).toEqual({ full: false, now: false });
      const second = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(1500);
      answers.clear();
      s.keeper.online();
      await vi.advanceTimersByTimeAsync(50);
      expect((await second)?.socket.url).toBe('wss://eu.test');
    });

    it('leaves a server that stops, which works until another one is ready', async () => {
      const s = await connected();
      for (const url of ['wss://eu.test', 'wss://us.test', 'wss://ap.test']) {
        answers.set(url, 'refuses');
      }
      s.keeper.serverStops();
      await vi.advanceTimersByTimeAsync(3000);
      expect(s.engine.move).not.toHaveBeenCalled();
      expect(s.engine.isBroken).toBe(false);
      answers.set('wss://ap.test', 'ready');
      await vi.advanceTimersByTimeAsync(1200);
      expect(s.engine.serverUrl).toBe('wss://ap.test');
      expect(s.decisions[0]).toMatchObject({ event: 'another server', why: 'the server stops' });
    });

    it('comes back to the only server there is after it has stopped', async () => {
      const s = await connected({ urls: ['wss://eu.test'] });
      answers.set('wss://eu.test', 'refuses');
      s.keeper.serverStops();
      await vi.advanceTimersByTimeAsync(2000);
      s.engine.emit(EngineEvent.Resuming, false);
      const first = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(50);
      expect(await first).toBeUndefined();
      answers.clear();
      const second = s.engine.attempt(false);
      await vi.advanceTimersByTimeAsync(50);
      expect((await second)?.socket.url).toBe('wss://eu.test');
    });

    it('stays where it is when the better way does not open', async () => {
      const s = await connected();
      answers.set('wss://us.test', 'silent');
      s.keeper.moveTo({ url: 'wss://us.test' });
      await vi.advanceTimersByTimeAsync(5100);
      expect(s.engine.move).not.toHaveBeenCalled();
      expect(s.events()).toEqual(['worse than measured']);
      expect(open()).toEqual([]);
    });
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
      expect(s.engine.carryTo).toHaveBeenCalledWith('wss://us.test', undefined);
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
      s.engine.isBroken = true;
      s.engine.emit(EngineEvent.Resuming, true);
      await s.call(7.5, 0);
      s.net.answers = true;
      s.engine.works();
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
      s.engine.changeWay.mockImplementationOnce(async () => {
        s.net.tcp = false;
        return true;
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
      expect(s.engine.carryTo).not.toHaveBeenCalled();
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
