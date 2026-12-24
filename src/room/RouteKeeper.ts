import { HeldSocket } from '../api/HeldSocket';
import type { ServerList } from '../options';
import type { CoreRoom } from './CoreRoom';
import { Lateness } from './Lateness';
import type RTCEngine from './RTCEngine';
import type { ServerChoice, ServerChooser } from './RTCEngine';
import { ServerSearch } from './ServerSearch';
import { ConnectionError, ConnectionErrorReason, SignalReconnectError } from './errors';
import { EngineEvent } from './events';
import {
  type LossSeen,
  type Measured,
  type Route,
  average,
  betterRoute,
  cleanUdp,
  isMore,
  longestMeasureMs,
  lookForMs,
  lossOf,
  lossStep,
  measureRoutes,
  missingSoundMs,
  orderRoutes,
  sameRoute,
  seenOn,
  shortestMeasureMs,
} from './routes';
import { sleep } from './utils';

// MESH: everything in this file is ours. Keeps the room on the best way to the group of servers. Every
// connection goes where it says: the first one, a move, after a break, a full reconnect.
//
//   connect()                  → a WebSocket to every server, the first that is ready gets the client
//   the room has connected     → the round: every way to every server, two at a time, again every 30 min.
//                                It moves nobody, it only tells a look where to begin. But who is on TCP
//                                goes over to a clean way over UDP to the same server: nobody notices
//   the own line loses > 1 %   → a look: the present way next to the three most likely ones for 5-15 s, then
//                                the next three; again a minute after the last, or when it loses more.
//                                Over TCP nothing is lost, it comes late: > 5 % of our pings do
//   another way is clearly better → the session goes over, to another server too
//   the connection breaks      → the same race, the own server is one of them. While sound or data still comes only
//                                the WebSocket is gone: then the own server alone is asked, for 5 s
//   the server stops           → the same race among the others, while it still serves
//   no sound and picture in 5 s → the next one that is ready, with the session; after the last one a new session

/** what the server says about the line of this client since it joined, both ways apart */
export interface LineLoss {
  up: { packets: number; lost: number };
  down: { packets: number; lost: number };
}

/** loss comes in runs: a shorter time tells little */
const shortestLookMs = 5000;
const longestLookMs = 30_000;
/** fewer lost packets may be chance */
const minLost = 10;
/** loss that has grown by that much is measured at once */
const growth = 0.01;
/** the present way and that many others at once: about 160 kbit/s */
const lookWays = 3;
/** in the round that many ways at once: about 80 kbit/s */
const roundWays = 2;
const turnMs = 5000;
/** every way gets its turns apart from each other, so that a short trouble does not spoil just one */
const turnsForEach = 3;
const roundEveryMs = 30 * 60_000;
/** no better way: how long until the next look */
const repeatMs = 60_000;
/** a way that turns out bad that soon after the change to it was measured wrong */
const trialMs = 60_000;
/** how long the loss really seen on such a way counts more than what is measured */
const rememberMs = 60 * 60_000;
/** over TCP: so many of the pings of so long a time come late */
const lateLimit = 0.05;
const lateForMs = 15_000;
const pingEveryMs = 100;
const minPings = 100;
/** the browser may go over to TCP, or back, at any time */
const transportEveryMs = 10_000;
/** a server has that long to bring sound and picture when there is another one to go to */
const attemptMs = 5000;
/** the last one gets the usual time */
const lastAttemptMs = 15_000;
/** nothing has come for so long: the server or the line is dead. The WebSocket needs 3 s to notice it, and a
 *  server that has died has been silent for longer than this by then */
const silentMs = 1500;
const stillHeardEveryMs = 500;
/** the clients of a server that has died come to another one together: they do not all measure at once */
const apartMs = 30_000;
/** the own server stops and no other one takes us yet */
const askAgainMs = 1000;

const shown = (m: Measured) => ({
  url: m.route.url,
  relay: m.route.relay?.urls,
  packets: m.packets,
  lossUp: Math.round(m.lossUp * 1000) / 10,
  lossDown: Math.round(m.lossDown * 1000) / 10,
  rttMs: Math.round(m.rttMs),
  ...(m.tcp ? { tcp: true } : {}),
  ...(m.refused ? { refused: true } : {}),
  ...(m.breaks?.length ? { breaks: m.breaks } : {}),
});

interface Reported extends LineLoss {
  at: number;
}

/** The worse direction between two reports. */
function worse(from: Reported, to: Reported): LossSeen & { ms: number } {
  const of = (way: 'up' | 'down') => {
    const packets = to[way].packets - from[way].packets;
    return { packets, loss: packets ? Math.max(0, to[way].lost - from[way].lost) / packets : 0 };
  };
  const [up, down] = [of('up'), of('down')];
  return { ...(up.loss > down.loss ? up : down), ms: Math.round(to.at - from.at) };
}

export class RouteKeeper implements ServerChooser {
  private engine?: RTCEngine;

  private reports: Reported[] = [];

  /** the present look */
  private looking?: Promise<void>;

  /** the present turn of the round */
  private turn?: AbortController;

  private nextRound?: ReturnType<typeof setTimeout>;

  /** the last look that found nothing better */
  private last?: { endedAt: number } & LossSeen;

  /** the last numbers of every way */
  private measured: Measured[] = [];

  /** ways that lost more than measured */
  private known: { route: Route; loss: number; at: number }[] = [];

  private changed?: { to: Route; at: number };

  /** the connection goes over TCP, so we ping and count what comes late */
  private tcp = false;

  private transportSeenAt = -Infinity;

  private lateness = new Lateness(pingEveryMs, lateForMs);

  private pings = 0;

  private pinging?: ReturnType<typeof setInterval>;

  /** to another way to the same server */
  private changing = false;

  private servers = new ServerSearch(
    (url, onChange) => new HeldSocket(url, this.engine!.accessToken!, onChange),
  );

  /** the server that has the session */
  private session?: string;

  /** where the present attempt goes */
  private current?: HeldSocket;

  /** servers that did not work since the session was last fine */
  private bad = new Set<string>();

  /** a measured way that is better, and a server that stops */
  private wanted?: Route;

  private stopping?: string;

  private abort = new AbortController();

  constructor(
    private room: CoreRoom,
    private list: ServerList,
  ) {}

  // ---- where a connection goes -----------------------------------------------

  async choose(full: boolean, signal?: AbortSignal): Promise<ServerChoice | undefined> {
    const own = this.session;
    const only = full ? undefined : await this.ownServer(signal);
    const socket = only ?? (await this.servers.next(this.candidates(), signal));
    if (!socket || signal?.aborted) {
      const { refusal } = this.servers;
      if (refusal && !signal?.aborted) throw refusal;
      return undefined;
    }
    this.servers.take(socket);
    this.current = socket;
    const { url } = socket;
    const { wanted, engine } = this;
    if (own && url !== own && url !== wanted?.url) {
      this.tell({
        event: 'another server',
        why: this.stopping === own ? 'the server stops' : 'the connection broke',
        from: own,
        to: url,
        tookMs: this.servers.tookMs,
      });
    }
    let relay: RTCIceServer | undefined;
    if (url === wanted?.url) relay = wanted.relay;
    else if (url === own && !full && engine?.transportsWork) relay = engine.relayOnly; // else it may be the reason
    const others = this.list.urls.some(
      (u) => u !== url && !this.bad.has(u) && (only || this.servers.isOpen(u)),
    );
    return { socket, relay, timeoutMs: others ? attemptMs : lastAttemptMs };
  }

  /** Only the WebSocket broke, sound still comes: the own server is worth waiting for as long as it does. */
  private async ownServer(signal?: AbortSignal) {
    const { engine, session, bad } = this;
    if (!engine || !session || this.wanted || this.stopping === session || bad.has(session)) return;
    const heard = async () => ((await engine.heardMs()) ?? Infinity) < silentMs;
    if (!(await heard())) return;
    const silent = new AbortController();
    const end = () => silent.abort();
    signal?.addEventListener('abort', end, { once: true });
    const watch = setInterval(async () => {
      if (!(await heard().catch(() => false))) end();
    }, stillHeardEveryMs);
    try {
      return await this.servers.next([[session]], silent.signal);
    } finally {
      clearInterval(watch);
      signal?.removeEventListener('abort', end);
    }
  }

  /** The servers to ask, those to take first in the first group. */
  private candidates(): string[][] {
    const { wanted, bad } = this;
    const all = this.list.urls.filter((url) => !bad.has(url));
    // those that lost clearly more than others when they were measured are for the case that no other answers
    const measured = this.adjust(this.measured);
    const loss = (url: string) => {
      const ways = measured.filter((m) => m.route.url === url);
      return ways.length ? Math.min(...ways.map(lossOf)) : 0; // not measured yet: may be clean
    };
    const first = wanted && all.includes(wanted.url) ? [wanted.url] : [];
    const rest = all.filter((url) => !first.includes(url));
    const least = Math.min(...rest.map(loss));
    const clean = rest.filter((url) => loss(url) < least + lossStep);
    const groups = [first, clean, rest.filter((url) => !clean.includes(url))];
    return groups.filter((group) => group.length);
  }

  failed(error: unknown, full: boolean): { full: boolean; now: boolean } {
    const { current } = this;
    this.current = undefined;
    current?.close('it did not work');
    if (current && !full && isLeave(error)) return { full: true, now: true }; // it wants a new session
    if (current) {
      this.changedForNothing(1);
      this.bad.add(current.url);
      // the browser has given up its connection to the server before
      if (!full && this.session) this.bad.add(this.session);
    }
    this.wanted = undefined;
    if (current && this.list.urls.some((url) => !this.bad.has(url))) return { full, now: true };
    const tried = this.bad.size > 0;
    this.bad.clear();
    // only the signal connection to the only server broke, the session is fine
    if (!full && current?.url === this.session && error instanceof SignalReconnectError)
      return { full, now: false };
    return { full: full || tried, now: tried && !full };
  }

  serverStops() {
    this.stopping = this.engine?.serverUrl;
    if (!this.engine?.isBroken) this.leaveStopping(this.engine!).catch(this.onError);
  }

  /** The server goes on serving until we have left. */
  private async leaveStopping(engine: RTCEngine) {
    const own = this.stopping!;
    const still = () => this.engine === engine && engine.serverUrl === own && !engine.isBroken;
    while (still()) {
      const others = this.candidates().map((group) => group.filter((url) => url !== own));
      if (await this.servers.next(others)) {
        if (still()) engine.move();
        return; // else the attempt that goes on has asked for itself
      }
      await sleep(askAgainMs);
    }
  }

  online() {
    this.servers.reopen();
  }

  /** Goes to this way, the present one works until then. @internal */
  async moveTo(route: Route) {
    const { engine } = this;
    if (!engine) return;
    this.last = undefined;
    this.changed = { to: route, at: performance.now() };
    if (route.url === engine.serverUrl) {
      await this.changeWay(engine, route);
      return;
    }
    const socket = await this.servers.next([[route.url]]);
    if (this.engine !== engine || engine.isBroken) return;
    if (!socket) {
      this.changedForNothing(1);
      this.servers.stop();
      return;
    }
    this.wanted = route;
    engine.move();
  }

  /** The server and the signal connection to it stay. */
  private async changeWay(engine: RTCEngine, { relay }: Route) {
    this.changing = true;
    const works = await engine.changeWay(relay).finally(() => {
      this.changing = false;
    });
    if (this.engine !== engine) return;
    this.newConnection();
    if (works) this.changed!.at = performance.now();
    else if (works === false) this.changedForNothing(1);
    else this.changed = undefined; // the break is not its fault
  }

  /** Sound and picture work. */
  private works(engine: RTCEngine) {
    if (this.engine !== engine) return;
    this.session = engine.serverUrl;
    this.current = undefined;
    this.wanted = undefined;
    this.bad.clear();
    this.servers.stop();
    if (this.stopping === this.session) this.leaveStopping(engine).catch(this.onError);
    else this.stopping = undefined;
  }

  /** The room has a new engine. */
  watch(engine: RTCEngine) {
    if (this.engine === engine) return;
    this.engine = engine;
    this.reports = [];
    this.setTcp(engine, false);
    this.transportSeenAt = -Infinity;
    let server = engine.serverUrl;
    engine.chooser = this;
    engine.onLineLoss = (loss) => this.onReport(engine, loss);
    engine.onPing = (number) => this.lateness.answered(number);
    engine.on(EngineEvent.SignalConnected, () => {
      this.session = engine.serverUrl;
    });
    engine.on(EngineEvent.Connected, () => {
      this.works(engine);
      server = engine.serverUrl;
      this.startRound(engine);
    });
    engine.on(EngineEvent.Resumed, () => {
      this.works(engine);
      if (engine.serverUrl === server) return;
      server = engine.serverUrl;
      this.reports = [];
      this.abortAll(); // it is about the ways of the other server
      this.startRoundLater(engine, Math.random() * apartMs);
    });
    engine.on(EngineEvent.Resuming, () => this.newConnection());
    engine.on(EngineEvent.Restarting, this.onRestarting);
    engine.on(EngineEvent.Restarted, () => {
      this.works(engine);
      server = engine.serverUrl;
      this.startRoundLater(engine, Math.random() * apartMs);
    });
  }

  stop() {
    this.engine = undefined;
    this.session = this.stopping = this.wanted = undefined;
    this.bad.clear();
    this.current?.close('the room is left');
    this.current = undefined;
    this.servers.stop();
    clearInterval(this.pinging);
    this.abortAll();
  }

  private onError = (error: unknown) => this.tell({ event: 'failed', error: `${error}` });

  private tell(decision: object) {
    this.room.logRoute(decision);
    this.list.onDecision?.(decision);
  }

  // ---- when to look ----------------------------------------------------------

  private onReport(engine: RTCEngine, loss: LineLoss) {
    if (this.engine !== engine) return;
    const now = { ...loss, at: performance.now() };
    if (this.changing || engine.isBroken) return; // it may be about the old way
    if (now.at - this.transportSeenAt >= transportEveryMs) {
      this.lookAtTransport(engine).catch(this.onError);
    }
    const before = this.reports[this.reports.length - 1];
    if (before && (now.up.packets < before.up.packets || now.down.packets < before.down.packets)) {
      this.reports = []; // another session
    }
    this.reports.push(now);
    // a report comes every 2.5 s, and never on the dot
    while (now.at - this.reports[0].at > longestLookMs + 1000) this.reports.shift();
    if (this.looking) return;

    const bad = this.tcp ? this.tooLate() : this.tooMuchLost(now);
    if (!bad.length) return;
    const { last } = this;
    const more = bad.find((l) => !last || (l.loss - last.loss >= growth && isMore(l, last)));
    if (more) {
      this.look(engine, last ? 'loses more' : 'loses', more);
    } else if (now.at - last!.endedAt >= (this.list.repeatMs ?? repeatMs)) {
      this.look(engine, 'still loses', bad[0], longestMeasureMs);
    }
  }

  private tooMuchLost(now: Reported): LossSeen[] {
    // the more is lost the sooner: 1 % for 30 s, 6 % for 5 s. Of all times the worst counts: a longer one
    // may begin before the loss did
    return this.reports
      .filter((r) => now.at - r.at >= shortestLookMs - 1000)
      .map((r) => worse(r, now))
      .filter((l) => l.loss * l.ms >= missingSoundMs && l.loss * l.packets >= minLost)
      .sort((a, b) => b.loss - a.loss);
  }

  private tooLate(): LossSeen[] {
    const late = this.lateness.seen();
    if (!late || late.count < minPings || late.ms < lateForMs - 1000) return [];
    return late.loss > lateLimit ? [{ loss: late.loss, packets: late.packets }] : [];
  }

  private async lookAtTransport(engine: RTCEngine) {
    this.transportSeenAt = performance.now();
    const tcp = await engine.usesTcp();
    if (this.engine !== engine || tcp === undefined || tcp === this.tcp) return;
    this.setTcp(engine, tcp);
    this.tell({ event: tcp ? 'on TCP' : 'on UDP', url: engine.serverUrl });
  }

  private setTcp(engine: RTCEngine, tcp: boolean) {
    this.tcp = tcp;
    this.last = undefined; // lost and late are not the same
    this.reports = [];
    this.lateness.reset();
    clearInterval(this.pinging);
    if (!tcp) return;
    this.pinging = setInterval(() => {
      if (engine.isBroken || this.changing) {
        this.lateness.reset();
        return;
      }
      this.lateness.tick();
      this.lateness.sent(this.pings);
      engine.ping(this.pings++);
    }, pingEveryMs);
  }

  /** The connection has changed: count anew, and see what it goes over. */
  private newConnection() {
    this.reports = [];
    this.transportSeenAt = -Infinity;
    this.lateness.reset();
  }

  private look(engine: RTCEngine, why: string, seen: LossSeen, minMs?: number) {
    this.changedForNothing(seen.loss);
    this.turn?.abort(); // the round waits
    const { signal } = this.abort;
    this.looking = this.search(engine, why, signal, seen, minMs)
      .catch((error) => {
        if (!signal.aborted) this.onError(error);
      })
      .finally(() => {
        this.looking = undefined;
        this.reports = [];
        this.lateness.forget();
      });
  }

  private abortAll() {
    this.abort.abort();
    this.abort = new AbortController();
    this.turn?.abort();
    clearTimeout(this.nextRound);
  }

  // ---- what is known ---------------------------------------------------------

  /** The room has just changed to a way because it was clean, and it is not. */
  private changedForNothing(loss: number) {
    const { changed } = this;
    if (!changed || performance.now() - changed.at > trialMs) return;
    this.known = this.known.filter((k) => !sameRoute(k.route, changed.to));
    this.known.push({ route: changed.to, loss, at: performance.now() });
    this.changed = undefined;
    this.tell({
      event: 'worse than measured',
      url: changed.to.url,
      relay: changed.to.relay?.urls,
      loss: Math.round(loss * 1000) / 10,
    });
  }

  private adjust = (all: Measured[]) =>
    all.map((m) => {
      const known = this.known.find((k) => sameRoute(k.route, m.route));
      if (!known || performance.now() - known.at > rememberMs) return m;
      return { ...m, lossUp: Math.max(m.lossUp, known.loss) };
    });

  private remember(all: Measured[]) {
    const answered = all.filter((m) => !m.refused);
    const others = this.measured.filter((m) => !answered.some((a) => sameRoute(a.route, m.route)));
    this.measured = [...others, ...answered];
  }

  // ---- the round -------------------------------------------------------------

  private startRoundLater(engine: RTCEngine, ms: number) {
    clearTimeout(this.nextRound);
    this.nextRound = setTimeout(() => this.startRound(engine), ms);
  }

  private startRound(engine: RTCEngine) {
    if (this.engine !== engine) return;
    clearTimeout(this.nextRound);
    const { signal } = this.abort;
    this.round(engine, signal)
      .catch(this.onError)
      .finally(() => {
        if (signal.aborted) return;
        this.startRoundLater(engine, roundEveryMs);
      });
  }

  /** Measures every way in turns. A look comes first: the turn it breaks off is done again after it. */
  private async round(engine: RTCEngine, signal: AbortSignal) {
    const routes = this.routes({ url: engine.serverUrl!, relay: engine.relayOnly });
    if (routes.length < 2) return;
    const startedAt = performance.now();
    const turns: Route[][] = [];
    for (let n = 0; n < turnsForEach; n++) {
      for (let i = 0; i < routes.length; i += roundWays) {
        turns.push(routes.slice(i, i + roundWays));
      }
    }
    const seen: Measured[] = [];
    const soFar = (route: Route) => average(seen.filter((m) => sameRoute(m.route, route)));
    while (turns.length) {
      while (this.looking) await this.looking;
      if (signal.aborted) return;
      const turn = new AbortController();
      this.turn = turn;
      const times = { minMs: turnMs, maxMs: turnMs };
      try {
        const [ways] = turns;
        seen.push(...(await measureRoutes(ways, ways[0], engine.accessToken!, times, turn.signal)));
        turns.shift();
        this.remember(ways.map(soFar));
      } catch (error) {
        if (!turn.signal.aborted) throw error;
      }
    }
    this.tell({
      event: 'round',
      tookMs: Math.round(performance.now() - startedAt),
      measured: routes.map(soFar).map(shown),
    });
    await this.leaveTcp(engine, routes.map(soFar), signal);
  }

  /** The one case in which the round moves: nobody notices, and UDP does not wait for what is lost. */
  private async leaveTcp(engine: RTCEngine, all: Measured[], signal: AbortSignal) {
    if (!(await engine.usesTcp())) return;
    while (this.looking) await this.looking;
    if (signal.aborted || this.engine !== engine || engine.isBroken) return;
    const best = cleanUdp(this.adjust(all), { url: engine.serverUrl! });
    if (!best) return;
    this.tell({ event: 'over UDP', to: shown(best) });
    await this.moveTo(best.route);
  }

  // ---- the look --------------------------------------------------------------

  /** Every server straight and through the relays, the present way first. */
  private routes(current: Route): Route[] {
    const { urls, relays = [] } = this.list;
    const all: Route[] = [current];
    for (const url of urls) {
      const ways: Route[] = [{ url }, ...relays.map((relay) => ({ url, relay }))];
      all.push(...ways.filter((way) => !sameRoute(way, current)));
    }
    return all;
  }

  private async search(
    engine: RTCEngine,
    why: string,
    signal: AbortSignal,
    seen: LossSeen,
    minMs?: number,
  ) {
    const current: Route = { url: engine.serverUrl!, relay: engine.relayOnly };
    const others = this.routes(current).slice(1);
    const order = orderRoutes(others, this.adjust(this.measured), current);
    const startedAt = performance.now();
    let own: Measured | undefined;
    let best: Measured | undefined;
    const measured: Measured[] = [];
    // the present way takes part each time: only what is measured at the same moment can be compared
    while (order.length && !best) {
      const ways = [current, ...order.splice(0, lookWays)];
      const { loss } = own ? { loss: lossOf(own) } : seen;
      const all = await measureRoutes(
        ways,
        current,
        engine.accessToken!,
        {
          minMs: minMs ?? lookForMs(loss, shortestMeasureMs, longestMeasureMs),
          adjust: this.adjust,
        },
        signal,
      );
      if (this.engine !== engine || engine.serverUrl !== current.url) return;
      if (engine.relayOnly !== current.relay || engine.isBroken) return; // it was about another way
      this.remember(all);
      measured.push(...all);
      [own] = all;
      // the call may be on TCP where a new connection gets UDP: the same way anew
      best = betterRoute(all, current) ?? (this.tcp ? cleanUdp(all, current) : undefined);
      if (own.refused) break; // nothing to compare with
      if (!own.tcp && lossOf(own) < lossStep) break; // nothing can be clearly better
    }
    if (!own) return;
    this.tell({
      event: best ? 'better way' : 'stay',
      why,
      seen,
      ...(this.tcp ? { tcp: true } : {}),
      to: best && shown(best),
      tookMs: Math.round(performance.now() - startedAt),
      measured: measured.map(shown),
    });
    if (!best) {
      const now = own.refused ? seen : seenOn(own);
      this.last = { endedAt: performance.now(), ...(seen.loss > now.loss ? seen : now) };
      return;
    }
    await this.moveTo(best.route);
  }

  private onRestarting = () => {
    this.abortAll(); // it is about the way that is left
    this.newConnection();
    this.last = undefined;
    if (!this.wanted) this.changed = undefined;
  };
}

const isLeave = (error: unknown) =>
  error instanceof ConnectionError && error.reason === ConnectionErrorReason.LeaveRequest;
