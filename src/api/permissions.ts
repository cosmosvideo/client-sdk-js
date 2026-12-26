// MESH: everything in this file is ours. Who hears whom is not decided by the clients. A client can ask for its own
// permissions over the open signal connection:
//
//   client → "permissions"
//   server → {"permissions": {…}}, or {"permissions": null} when this server lets everybody hear everybody

/** What this participant may do, as the server knows it. Nothing about others. */
export interface OwnPermissions {
  /** a label: participants with the same one are together. Not set: this participant is alone */
  conversation?: string;
  /** who may receive the tracks and data of this participant */
  heardBy: { space?: boolean; conversations?: string[]; people?: string[] };
  /** the identities of those whose tracks this participant may receive */
  mayHear: string[];
  /** false: nothing is known about this participant, so nobody hears it */
  listed: boolean;
  /** when this was decided, in ms since 1970, by the clock of the servers */
  at: number;
  /** the server it came from */
  engine: string;
}

export const permissionsQuestion = 'permissions';

const answerTimeoutMs = 5000;

/** Undefined: the text is something else. */
export function readPermissions(text: string): { permissions: OwnPermissions | null } | undefined {
  if (!text.startsWith('{"permissions":')) return undefined;
  return JSON.parse(text);
}

/** The questions that wait for an answer. All who ask at the same time get the same one. */
export class PermissionsQuestions {
  private waiting?: {
    promise: Promise<OwnPermissions | null>;
    answered: (permissions: OwnPermissions | null) => void;
    failed: (error: Error) => void;
  };

  /** Only the last one counts: the ones before it went over connections that are left. */
  private sent = 0;

  ask(send: (text: string) => Promise<void>): Promise<OwnPermissions | null> {
    if (this.waiting) return this.waiting.promise;
    let answered!: (permissions: OwnPermissions | null) => void;
    let failed!: (error: Error) => void;
    const promise = new Promise<OwnPermissions | null>((resolve, reject) => {
      const over = () => {
        clearTimeout(timeout);
        this.waiting = undefined;
      };
      answered = (permissions) => {
        over();
        resolve(permissions);
      };
      failed = (error) => {
        over();
        reject(error);
      };
      const timeout = setTimeout(
        () => failed(new Error('no answer about the permissions')),
        answerTimeoutMs,
      );
    });
    this.waiting = { promise, answered, failed };
    this.send(send);
    return promise;
  }

  /** There is a new connection: the answer to what went over the old one may never come. */
  askAgain(send: (text: string) => Promise<void>) {
    if (this.waiting) this.send(send);
  }

  private send(send: (text: string) => Promise<void>) {
    const number = ++this.sent;
    send(permissionsQuestion).catch((error) => {
      if (number === this.sent) this.waiting?.failed(error);
    });
  }

  /** Says whether the text was an answer. */
  take(text: string): boolean {
    const answer = readPermissions(text);
    if (!answer) return false;
    this.waiting?.answered(answer.permissions);
    return true;
  }
}
