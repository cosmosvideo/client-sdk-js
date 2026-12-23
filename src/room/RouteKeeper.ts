import type { ServerList } from '../options';
import type { CoreRoom } from './CoreRoom';
import type RTCEngine from './RTCEngine';
import type { RegionStrategy } from './RTCEngine';
import { EngineEvent } from './events';
import {
  type LossSeen,
  type Measured,
  type Route,
  betterRoute,
  firstToAnswer,
  isMore,
  longestMeasureMs,
  lookForMs,
  lossOf,
  lossStep,
  measureRoutes,
  missingSoundMs,
  sameRoute,
  shortestMeasureMs,
} from './routes';

// MESH: everything in this file is ours. Keeps the room on the best way to the group of servers.
//
//   the room has connected     → every way to every server is measured for 15 s, the call goes on
//   the own line loses > 1 %   → the same for 5-15 s; again after a minute, or when it loses more
//   another way is clearly better → the same server: nobody notices; another one: a reconnect
//   the server dies            → another server that answers, without measuring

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
/** no better way: how long until the next look */
const repeatMs = 60_000;
/** the browser stays on the old way for some seconds after the change, up to 6 were seen */
const settleMs = 10_000;
/** a way that turns out bad that soon after the change to it was measured wrong */
const trialMs = 60_000;
/** how long the loss really seen on such a way counts more than what is measured */
const rememberMs = 60 * 60_000;
/** the own server gets that long to answer before the room looks elsewhere, and the best others too */
const answerMs = 1000;

const round = (m: Measured) => ({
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

  private busy = false;

  /** a look that waits for the end of the present one */
  private next?: () => void;

  /** the last look that found nothing better */
  private last?: { startedAt: number } & LossSeen;

  /** the last numbers of every way */
  private measured: Measured[] = [];

  /** ways that lost more than measured */
  private known: { route: Route; loss: number; at: number }[] = [];

  private changed?: { to: Route; at: number };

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
    const loss = (url: string) =>
      Math.min(1, ...all.filter((m) => m.route.url === url).map(lossOf));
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
    engine.onLineLoss = (loss) => this.onReport(engine, loss);
    engine.onServerStops = () => {
      this.leaveServer(engine, 'the server stops').catch(this.onError);
      return true;
    };
    engine.on(EngineEvent.Connected, () => this.onConnected(engine));
    engine.on(EngineEvent.Resuming, this.onResuming);
    engine.on(EngineEvent.Restarting, this.onRestarting);
    engine.on(EngineEvent.Restarted, () => this.onConnected(engine));
  }

  stop() {
    this.engine = undefined;
    this.abortLook();
  }

  private onError = (error: unknown) => this.tell({ event: 'failed', error: `${error}` });

  private tell(decision: object) {
    this.room.logRoute(decision);
    this.list.onDecision?.(decision);
  }

  // ---- when to look ----------------------------------------------------------

  /** The server was the first to answer, which says nothing about its loss. */
  private onConnected(engine: RTCEngine) {
    if (this.engine !== engine) return;
    if (this.changed && !this.leaving && this.changed.to.url === engine.serverUrl) return; // measured already
    this.look(engine, 'connected', undefined, longestMeasureMs);
  }

  private onReport(engine: RTCEngine, loss: LineLoss) {
    if (this.engine !== engine) return;
    const now = { ...loss, at: performance.now() };
    if (this.changed && now.at - this.changed.at < settleMs) return;
    const before = this.reports[this.reports.length - 1];
    if (before && (now.up.packets < before.up.packets || now.down.packets < before.down.packets)) {
      this.reports = []; // another session
    }
    this.reports.push(now);
    // a report comes every 2.5 s, and never on the dot
    while (now.at - this.reports[0].at > longestLookMs + 1000) this.reports.shift();
    if (this.busy) return;

    // the more is lost the sooner: 1 % for 30 s, 6 % for 5 s. Of all times the worst counts: a longer one
    // may begin before the loss did
    const bad = this.reports
      .filter((r) => now.at - r.at >= shortestLookMs - 1000)
      .map((r) => worse(r, now))
      .filter((l) => l.loss * l.ms >= missingSoundMs && l.loss * l.packets >= minLost)
      .sort((a, b) => b.loss - a.loss);
    if (!bad.length) return;
    const { last } = this;
    const more = bad.find((l) => !last || (l.loss - last.loss >= growth && isMore(l, last)));
    if (more) {
      this.look(engine, last ? 'loses more' : 'loses', more);
    } else if (now.at - last!.startedAt >= (this.list.repeatMs ?? repeatMs)) {
      this.look(engine, 'still loses', bad[0], longestMeasureMs);
    }
  }

  private look(engine: RTCEngine, why: string, seen?: LossSeen, minMs?: number) {
    if (this.engine !== engine) return;
    if (this.busy) {
      this.next = () => this.look(engine, why, seen, minMs);
      return;
    }
    this.busy = true;
    if (seen) this.changedForNothing(seen.loss);
    const { signal } = this.abort;
    this.search(engine, why, signal, seen, minMs)
      .catch((error) => signal.aborted || this.onError(error))
      .finally(() => {
        this.busy = false;
        this.reports = [];
        const { next } = this;
        this.next = undefined;
        next?.();
      });
  }

  private abortLook() {
    this.abort.abort();
    this.abort = new AbortController();
    this.next = undefined;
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
    seen?: LossSeen,
    minMs?: number,
  ) {
    const current: Route = { url: engine.serverUrl!, relay: engine.relayOnly };
    const routes = this.routes(current);
    if (routes.length < 2) return;
    const startedAt = performance.now();
    const all = await measureRoutes(
      routes,
      current,
      engine.accessToken!,
      {
        minMs: minMs ?? lookForMs(seen!.loss, shortestMeasureMs, longestMeasureMs),
        adjust: this.adjust,
      },
      signal,
    );
    if (this.engine !== engine || engine.serverUrl !== current.url) return;
    if (engine.relayOnly !== current.relay || engine.isBroken) return; // it was about another way
    this.measured = all;
    const best = betterRoute(all, current);
    this.tell({
      event: best ? 'better way' : 'stay',
      why,
      seen,
      to: best && round(best),
      tookMs: Math.round(performance.now() - startedAt),
      measured: all.map(round),
    });
    if (!best) {
      const own = { loss: lossOf(all[0]), packets: all[0].packets };
      this.last = { startedAt, ...(seen && seen.loss > own.loss ? seen : own) };
      return;
    }
    this.last = undefined;
    this.changed = { to: best.route, at: performance.now() };
    if (best.route.url === current.url) {
      engine.changeWay(best.route.relay);
    } else {
      this.leaving = true;
      await engine.joinElsewhere(best.route.url, best.route.relay);
    }
  }

  // ---- the server is gone ----------------------------------------------------

  private onResuming = (planned?: boolean) => {
    if (planned || !this.engine) return;
    this.leaveServer(this.engine, 'the connection broke').catch(this.onError);
  };

  private onRestarting = () => {
    this.abortLook(); // it is about the way that is left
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
    await engine.joinElsewhere(url);
  }
}
