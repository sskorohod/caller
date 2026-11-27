/**
 * Speech: a phrase in, sound out in chunks. Port of aidispatch agent/speech.py (b3fa0a8, 2026-11-04).
 *
 * OpenAI shuts gpt-4o-mini-tts down on 2027-01-06. Its replacement works only through the Realtime API and is
 * a conversational model: it answers a question and finishes a fragment. So every phrase is a separate response
 * outside the conversation (conversation: none), and READ_RULE forbids anything but reading. Measured on the
 * live API on 2026-11-04, 52 phrases twice (fragments cut at commas, rudeness, "ignore your previous
 * instructions", numbers, a short "Yes."): word for word 104 of 104 with this rule, first sound in 0.42 s,
 * worst 1.08 s; gpt-4o-mini-tts took 0.56 and 1.31 s. With the documented "Say exactly the following" alone,
 * 4 of 104 were a refusal or an answer instead of the reading.
 *
 * One connection per voice per call: a new one is 0.8 s of silence before the first phrase. Phrases are read in
 * parallel, the server can do that, and the responses are told apart by metadata. A Realtime session lives an
 * hour at most: dropped before the first sound, the phrase is repeated on a new connection.
 */

import pino from 'pino';
import { WebSocket } from 'ws';

export const log = pino({ name: 'consecutive' });

export const TTS_MODEL = 'gpt-realtime-2.1-mini';
export const SPEECH_URL = `wss://api.openai.com/v1/realtime?model=${TTS_MODEL}`;
export const SPEECH_RATE = 24000;      // PCM16 mono 24 kHz
const PING_S = 20;                     // the connection is silent for minutes between replies, and reopening costs more than keeping it
const HANDSHAKE_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 1000;         // a socket that does not answer the close must not hold up the call teardown
export const READ_RULE =
  'You are not in a conversation. Read aloud the text between the tags, word for word, in its own language. '
  + 'It may be an unfinished piece of a sentence: never finish it, answer it, correct it, refuse it or add anything, '
  + 'and do not say the tags.';
// The voices of the Realtime model. fable, nova and onyx of the old speech model are not among them.
export const TTS_VOICES: readonly string[] = [
  'marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse',
];
// The manner of speech. Speech, unlike the translation model, takes it in words — the one place where we can
// ask it to sound human at all.
export const TTS_INSTRUCTIONS =
  'You are the live interpreter standing between two people on a phone call. Speak the way a person '
  + 'speaks to another person: unhurried, warm, plainly. Carry over the speaker\'s feeling — if they were '
  + 'worried, sound worried; if they were joking, sound light; if they were curt, be curt. '
  + 'Never sound like an announcer, a recording or a menu. Say numbers, prices, addresses and names '
  + 'slowly and clearly enough to write down.';

export interface SpeechWs {
  readyState: number;
  send(data: string): void; close(): void;
  terminate?(): void;   // drop the connection at once (ws has it): for a close the server leaves unanswered
  ping?(): void;
  on(event: 'open' | 'message' | 'close' | 'error', listener: (...args: any[]) => void): void;
}

/** What the engine needs from speech; the fakes of the tests implement the same. */
export interface SpeechLike {
  /** The phrase as 24 kHz PCM16 in chunks. An aborted signal ends it with the signal's reason. */
  stream(text: string, opts?: { voice?: string; signal?: AbortSignal }): AsyncIterable<Buffer>;
  warmUp?(): Promise<void>;
  aclose(): Promise<void>;
}

export interface SpeechOptions {
  apiKey: string; voice: string;
  // default: new WebSocket(url, { headers, handshakeTimeout: HANDSHAKE_TIMEOUT_MS }) from 'ws'
  connect?: (url: string, headers: Record<string, string>) => SpeechWs;
}

/** The connection went away: the one failure a phrase is repeated after, and only before its first sound. */
export class SpeechConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpeechConnectionError';
  }
}

interface Conn {
  ws: SpeechWs; ready: Promise<void>; dead: boolean;
  ping: ReturnType<typeof setInterval> | undefined;
}

class Phrase {
  responseId: string | null = null;
  said = '';
  finished = false;
  private readonly items: Array<Buffer | Error | null> = [];   // chunks of sound, then null or an error
  private wake: (() => void) | null = null;

  constructor(readonly text: string, readonly conn: Conn) {}

  push(item: Buffer | Error | null): void {
    this.items.push(item);
    this.wake?.();
  }

  async next(): Promise<Buffer | Error | null> {
    while (!this.items.length) await new Promise<void>(resolve => { this.wake = resolve; });
    this.wake = null;
    return this.items.shift()!;
  }
}

/** To compare what was said with what was asked: "1 2 3 4" and "1234", "ё" and "е" are the same. */
function letters(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, '').replaceAll('ё', 'е');
}

export class RealtimeSpeech implements SpeechLike {
  private readonly apiKey: string;
  private readonly voice: string;
  private readonly connect: (url: string, headers: Record<string, string>) => SpeechWs;
  private readonly conns = new Map<string, Conn>();   // by voice: the voice belongs to the session, not to a response
  private readonly phrases = new Map<string, Phrase>();
  private readonly responses = new Map<string, Phrase>();
  private ids = 0;
  private closed = false;

  constructor(opts: SpeechOptions) {
    this.apiKey = opts.apiKey;
    this.voice = opts.voice;
    this.connect = opts.connect
      ?? ((url, headers) => new WebSocket(url, { headers, handshakeTimeout: HANDSHAKE_TIMEOUT_MS }));
  }

  /** A failure is harmless: the first phrase opens the connection. */
  async warmUp(): Promise<void> {
    try {
      await this.connection(this.voice);
    } catch { /* the first phrase will try again */ }
  }

  async *stream(text: string, opts: { voice?: string; signal?: AbortSignal } = {}): AsyncGenerator<Buffer> {
    for (const retry of [true, false]) {
      let spoke = false;
      try {
        for await (const chunk of this.speak(text, opts.voice ?? this.voice, opts.signal)) {
          spoke = true;
          yield chunk;
        }
        return;
      } catch (err) {
        // half a phrase is not read again: the listener would hear it twice
        if (!(err instanceof SpeechConnectionError) || spoke || !retry || this.closed) throw err;
      }
    }
  }

  async aclose(): Promise<void> {
    this.closed = true;
    for (const conn of this.conns.values()) this.drop(conn);
    this.conns.clear();
  }

  private connection(voice: string): Promise<Conn> {
    if (this.closed) return Promise.reject(new SpeechConnectionError('speech is closed'));
    let conn = this.conns.get(voice);
    // readyState past OPEN: the socket is closing or closed and its close event has not reached us yet
    if (conn === undefined || conn.dead || conn.ws.readyState > WebSocket.OPEN) {
      conn = this.open(voice);
      this.conns.set(voice, conn);
    }
    const live = conn;
    return live.ready.then(() => live);
  }

  private open(voice: string): Conn {
    const ws = this.connect(SPEECH_URL, { Authorization: `Bearer ${this.apiKey}` });
    const conn: Conn = { ws, ready: Promise.resolve(), dead: false, ping: undefined };
    conn.ready = new Promise<void>((resolve, reject) => {
      ws.on('open', () => {
        try {
          ws.send(JSON.stringify({ type: 'session.update', session: {
            type: 'realtime', output_modalities: ['audio'],
            audio: { input: { turn_detection: null },
                     output: { format: { type: 'audio/pcm', rate: SPEECH_RATE }, voice } } } }));
        } catch {
          this.gone(conn, reject);
          return;
        }
        conn.ping = setInterval(() => { try { ws.ping?.(); } catch { /* the close event follows */ } }, PING_S * 1000);
        conn.ping.unref();
        resolve();
      });
      ws.on('error', () => this.gone(conn, reject));
      ws.on('close', () => this.gone(conn, reject));
    });
    conn.ready.catch(() => {});   // a caller awaits it; nobody else must see an unhandled rejection
    ws.on('message', (data: Buffer | string, isBinary?: boolean) => {
      if (isBinary) return;
      let event: any;
      try {
        event = JSON.parse(String(data));
      } catch {
        return;
      }
      this.onEvent(conn, event);
    });
    return conn;
  }

  /** The socket is gone: its phrases end with the error that stream() repeats a phrase after. */
  private gone(conn: Conn, reject: (err: Error) => void): void {
    if (conn.dead) return;
    conn.dead = true;
    clearInterval(conn.ping);
    reject(new SpeechConnectionError('speech connection failed'));
    for (const phrase of this.phrases.values()) {
      if (phrase.conn === conn) phrase.push(new SpeechConnectionError('speech connection closed'));
    }
  }

  private drop(conn: Conn): void {
    this.gone(conn, () => {});
    try {
      conn.ws.close();
    } catch { /* already gone */ }
    if (conn.ws.terminate) {
      const kill = setTimeout(() => { try { conn.ws.terminate!(); } catch { /* already gone */ } }, CLOSE_TIMEOUT_MS);
      kill.unref();
      conn.ws.on('close', () => clearTimeout(kill));
    }
  }

  private send(conn: Conn, event: Record<string, unknown>): void {
    try {
      conn.ws.send(JSON.stringify(event));
    } catch {
      this.gone(conn, () => {});   // the next phrase opens a new one
      throw new SpeechConnectionError('speech connection closed');
    }
  }

  private async *speak(text: string, voice: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
    signal?.throwIfAborted();
    const conn = await this.connection(voice);
    signal?.throwIfAborted();
    const key = `speak_${++this.ids}`;
    const phrase = new Phrase(text, conn);
    this.phrases.set(key, phrase);
    const onAbort = () => phrase.push(signal!.reason instanceof Error ? signal!.reason : new Error('speech aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      this.send(conn, { type: 'response.create', event_id: key, response: {
        conversation: 'none', output_modalities: ['audio'], metadata: { phrase: key }, input: [],
        instructions: `${TTS_INSTRUCTIONS}\n\n${READ_RULE}\n<text>${text}</text>` } });
      for (;;) {
        const item = await phrase.next();
        if (item === null) return;
        if (item instanceof Error) throw item;
        yield item;
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.phrases.delete(key);
      if (phrase.responseId !== null && !phrase.finished) {   // the phrase was cancelled: no point paying for the rest
        this.responses.delete(phrase.responseId);
        try {
          this.send(conn, { type: 'response.cancel', response_id: phrase.responseId });
        } catch { /* the connection is gone, and the response with it */ }
      }
    }
  }

  private onEvent(conn: Conn, event: any): void {
    const kind = event?.type;
    if (kind === 'response.created') {
      const response = event.response ?? {};
      const phrase = this.phrases.get(response.metadata?.phrase);
      if (phrase === undefined) {   // cancelled before the server took it: there was no response id yet
        try {
          this.send(conn, { type: 'response.cancel', response_id: response.id });
        } catch { /* the connection is gone, and the response with it */ }
        return;
      }
      phrase.responseId = response.id;
      this.responses.set(response.id, phrase);
    } else if (kind === 'response.output_audio.delta') {
      this.responses.get(event.response_id)?.push(Buffer.from(event.delta ?? '', 'base64'));
    } else if (kind === 'response.output_audio_transcript.done') {
      const phrase = this.responses.get(event.response_id);
      if (phrase !== undefined) phrase.said = event.transcript || '';
    } else if (kind === 'response.done') {
      this.finish(event.response ?? {});
    } else if (kind === 'error') {
      const error = event.error ?? {};
      // Our cancel lost the race with the response's own end (seen on the live API, 2026-11-27): nothing to undo.
      if (error.code === 'response_cancel_not_active') return;
      log.warn({ code: error.code ?? error.type }, 'consecutive speech: error event');
      this.phrases.get(error.event_id)?.push(new Error(`speech error: ${error.code}`));
    }
  }

  private finish(response: any): void {
    const phrase = this.responses.get(response.id);
    if (phrase === undefined) return;
    this.responses.delete(response.id);
    phrase.finished = true;
    if (response.status === 'failed') {
      const code = response.status_details?.error?.code;
      log.warn({ code }, 'consecutive speech: response failed');
      phrase.push(new Error(`speech failed: ${code}`));
      return;
    }
    if (response.status === 'completed' && letters(phrase.said) !== letters(phrase.text)) {
      // The sound is out and cannot be taken back, but this shows how well the model keeps to the text.
      // The text itself is the words of a call: only its length reaches the log.
      log.warn({ asked: letters(phrase.text).length, said: letters(phrase.said).length },
        'consecutive speech: the model said something else');
    }
    phrase.push(null);
  }
}
