import type { ServerList } from '../options';
import type { CoreRoom } from './CoreRoom';
import { Lateness } from './Lateness';
import type RTCEngine from './RTCEngine';
import type { RegionStrategy } from './RTCEngine';
import { EngineEvent } from './events';
import {
  type LossSeen,
  type Measured,
  type Route,
  average,
  betterRoute,
  cleanUdp,
  firstToAnswer,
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

// MESH: everything in this file is ours. Keeps the room on the best way to the group of servers.
//
//   the room has connected     → the round: every way to every server, two at a time, again every 30 min.
//                                It moves nobody, it only tells a look where to begin. But who is on TCP
//                                goes over to a clean way over UDP to the same server: nobody notices
//   the own line loses > 1 %   → a look: the present way next to the three most likely ones for 5-15 s, then
//                                the next three; again a minute after the last, or when it loses more.
//                                Over TCP nothing is lost, it comes late: > 5 % of our pings do
//   another way is clearly better → the session goes over, to another server too
//   the server dies            → the session goes to another server that answers, without measuring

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
/** the browser stays on the old way for some seconds after the change, up to 6 were seen */
const settleMs = 10_000;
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
/** the own server gets that long to answer before the room looks elsewhere, and the best others too */
const answerMs = 1000;

const shown = (m: Measured) => ({
  url: m.route.url,
  relay: m.route.relay?.urls,
  packets: m.packets,
  lossUp: Math.round(m.lossUp * 1000) / 10,
  lossDown: Math.round(m.lossDown * 1000) / 10,
  rttMs: Math.round(m.rttMs),
  ...(m.tcp ? { tcp: true } : {}),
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

export class RouteKeeper {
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

  /** the connection has just changed: what comes late now is about the old way */
  private quietUntil = 0;

  /** the next restart is our own */
  private leaving = false;

  private abort = new AbortController();

  constructor(
    private room: CoreRoom,
    private list: ServerList,
  ) {}

  /** The first server to answer. */
  first(exclude: string[] = [], timeoutMs?: number) {
    return firstToAnswer(
      this.list.urls.filter((url) => !exclude.includes(url)),
      timeoutMs,
    );
  }

  /** The first to answer of those that lost least when they were measured, then of all. */
  private async another(exclude: string[]) {
    const all = this.adjust(this.measured);
    const loss = (url: string) => {
      const ways = all.filter((m) => m.route.url === url);
      return ways.length ? Math.min(...ways.map(lossOf)) : 0; // not measured yet: may be clean
    };
    const others = this.list.urls.filter((url) => !exclude.includes(url));
    const least = Math.min(...others.map(loss));
    const worst = others.filter((url) => loss(url) >= least + lossStep);
    const best = worst.length ? await this.first([...exclude, ...worst], answerMs) : undefined;
    return best ?? this.first(exclude);
  }

  /** Where a full reconnect goes when the server does not take the client back. */
  strategy(engine: RTCEngine): RegionStrategy {
    const tried: string[] = [];
    return {
      getNextUrl: async () => {
        tried.push(engine.serverUrl!);
        return (await this.another(tried)) ?? null;
      },
      resetAttempts: () => {
        tried.length = 0;
      },
    };
  }

  /** The room has a new engine. */
  watch(engine: RTCEngine) {
    if (this.engine === engine) return;
    this.engine = engine;
    this.reports = [];
    this.setTcp(engine, false);
    this.transportSeenAt = -Infinity;
    let server = engine.serverUrl;
    engine.onLineLoss = (loss) => this.onReport(engine, loss);
    engine.onPing = (number) => this.lateness.answered(number);
    engine.onServerStops = () => {
      this.leaveServer(engine, 'the server stops').catch(this.onError);
      return true;
    };
    engine.onCarryFailed = () => {
      this.leaving = false; // the full reconnect that follows is because of the way
    };
    engine.on(EngineEvent.Connected, () => {
      server = engine.serverUrl;
      this.startRound(engine);
    });
    engine.on(EngineEvent.Resumed, () => {
      this.leaving = false;
      if (engine.serverUrl === server) return;
      server = engine.serverUrl;
      this.reports = [];
      this.abortAll(); // it is about the ways of the other server
      this.startRound(engine);
    });
    engine.on(EngineEvent.Resuming, this.onResuming);
    engine.on(EngineEvent.Restarting, this.onRestarting);
    engine.on(EngineEvent.Restarted, () => {
      server = engine.serverUrl;
      this.startRound(engine);
    });
  }

  stop() {
    this.engine = undefined;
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
    if (this.changed && now.at - this.changed.at < settleMs) return;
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
      if (engine.isBroken || performance.now() < this.quietUntil) {
        this.lateness.reset();
        return;
      }
      this.lateness.tick();
      this.lateness.sent(this.pings);
      engine.ping(this.pings++);
    }, pingEveryMs);
  }

  /** The connection changes: count anew when it has settled, and see what it goes over. */
  private newConnection() {
    this.quietUntil = performance.now() + settleMs;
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
    const others = this.measured.filter((m) => !all.some((a) => sameRoute(a.route, m.route)));
    this.measured = [...others, ...all];
  }

  // ---- the round -------------------------------------------------------------

  private startRound(engine: RTCEngine) {
    if (this.engine !== engine) return;
    clearTimeout(this.nextRound);
    const { signal } = this.abort;
    this.round(engine, signal)
      .catch(this.onError)
      .finally(() => {
        if (signal.aborted) return;
        this.nextRound = setTimeout(() => this.startRound(engine), roundEveryMs);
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
    if (this.changed && performance.now() - this.changed.at < settleMs) return; // has just been moved
    const best = cleanUdp(this.adjust(all), { url: engine.serverUrl! });
    if (!best) return;
    this.tell({ event: 'over UDP', to: shown(best) });
    this.changeTo(engine, best.route);
  }

  private changeTo(engine: RTCEngine, to: Route) {
    this.last = undefined;
    this.changed = { to, at: performance.now() };
    engine.changeWay(to.relay);
  }

  // ---- the look --------------------------------------------------------------

  /** Every server straight and through the relays, the present way first. */
  private routes(current: Route): Route[] {
    const { urls, relays = [], ownRelays = [] } = this.list;
    const all: Route[] = [current];
    for (const url of urls) {
      // who gets to the machine of another server well gets to the own server through it, unnoticed
      const through = url === current.url ? [...relays, ...ownRelays] : relays;
      const ways: Route[] = [{ url }, ...through.map((relay) => ({ url, relay }))];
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
      const now = seenOn(own);
      this.last = { endedAt: performance.now(), ...(seen.loss > now.loss ? seen : now) };
      return;
    }
    if (best.route.url === current.url) {
      this.changeTo(engine, best.route);
    } else {
      this.last = undefined;
      this.changed = { to: best.route, at: performance.now() };
      this.leaving = true;
      await engine.carryTo(best.route.url, best.route.relay);
    }
  }

  // ---- the server is gone ----------------------------------------------------

  private onResuming = (planned?: boolean) => {
    this.newConnection();
    if (planned || !this.engine) return;
    this.leaveServer(this.engine, 'the connection broke').catch(this.onError);
  };

  private onRestarting = () => {
    this.abortAll(); // it is about the way that is left
    this.newConnection();
    this.reports = [];
    this.last = undefined;
    if (this.leaving) {
      this.leaving = false;
      return;
    }
    this.changedForNothing(1);
    this.changed = undefined;
    if (this.engine) this.engine.relayOnly = undefined; // the way may be the reason
  };

  private async leaveServer(engine: RTCEngine, why: string) {
    const own = engine.serverUrl!;
    const started = performance.now();
    const others = this.another([own]);
    if (why !== 'the server stops' && (await firstToAnswer([own], answerMs))) {
      return; // the server is there: the connection resumes
    }
    const url = await others;
    if (this.engine !== engine || engine.serverUrl !== own || !url) return;
    if (!engine.isBroken && why !== 'the server stops') return; // it has come back meanwhile
    this.tell({
      event: 'another server',
      why,
      from: own,
      to: url,
      tookMs: Math.round(performance.now() - started),
    });
    this.changed = undefined;
    await engine.carryTo(url);
  }
}
