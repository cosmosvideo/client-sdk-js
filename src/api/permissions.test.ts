import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionsQuestions } from './permissions';

const answer = {
  conversation: 'X',
  heardBy: { conversations: ['X'] },
  mayHear: ['boris'],
  listed: true,
  at: 1,
  engine: 'eu',
};

describe('PermissionsQuestions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks once for all who wait, and again later', async () => {
    const questions = new PermissionsQuestions();
    const send = vi.fn(async () => {});
    const both = Promise.all([questions.ask(send), questions.ask(send)]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('permissions');
    expect(questions.take(JSON.stringify({ permissions: answer }))).toBe(true);
    expect(await both).toEqual([answer, answer]);
    const next = questions.ask(send);
    expect(send).toHaveBeenCalledTimes(2);
    questions.take('{"permissions":null}');
    expect(await next).toBeNull();
  });

  it('leaves messages of LiveKit alone', () => {
    const questions = new PermissionsQuestions();
    expect(questions.take('{"pong":"1"}')).toBe(false);
    expect(questions.take('{"permissions":null}')).toBe(true); // too late, but it is no message of LiveKit
  });

  it('fails without an answer or a connection, and can ask again', async () => {
    const questions = new PermissionsQuestions();
    const late = questions.ask(async () => {}).catch((e) => e.message);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await late).toBe('no answer about the permissions');
    const fails = async () => {
      throw new Error('there is no connection to the server');
    };
    await expect(questions.ask(fails)).rejects.toThrow('no connection');
    const next = questions.ask(async () => {});
    questions.take('{"permissions":null}');
    expect(await next).toBeNull();
  });

  it('asks again over a new connection, for all who wait', async () => {
    const questions = new PermissionsQuestions();
    const asked = questions.ask(async () => {}); // the old connection: no answer will come
    const send = vi.fn(async () => {});
    questions.askAgain(send);
    expect(send).toHaveBeenCalledTimes(1);
    questions.take('{"permissions":null}');
    expect(await asked).toBeNull();
    questions.askAgain(send);
    expect(send).toHaveBeenCalledTimes(1); // nobody waits
  });

  it('does not mind that the old connection fails after the answer', async () => {
    const questions = new PermissionsQuestions();
    let fails!: (error: Error) => void;
    const first = questions.ask(() => new Promise((_, no) => (fails = no)));
    questions.take('{"permissions":null}');
    await first;
    const second = questions.ask(async () => {});
    fails(new Error('closed'));
    questions.take(JSON.stringify({ permissions: answer }));
    expect(await second).toEqual(answer);
  });
});
