/**
 * Speech through the Realtime API: one connection per voice, phrases outside the conversation, a repeat after a
 * drop, cancellation, and the check of what was said. Port of aidispatch tests/test_speech.py (b3fa0a8).
 *
 * No network here: the socket is fake, and the event shapes are the live API's (checked 2026-11-27 with this
 * project's key: both voices, two phrases at once, word for word).
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  READ_RULE, RealtimeSpeech, SPEECH_URL, SpeechConnectionError, TTS_INSTRUCTIONS, TTS_MODEL, TTS_VOICES, log,
  type SpeechWs,
} from './speech.js';

log.level = 'silent';   // tests read the log through captureLog(), not from stdout

class FakeWs extends EventEmitter implements SpeechWs {
  readyState = 0;          // CONNECTING until the fake server accepts
  sent: any[] = [];
  closed = false;          // close() was called on it
  pings = 0;

  constructor(private readonly refuse = false) {
    super();
  }

  /** The handshake starts when the speech asks for the socket, as a real one's would. */
  dial(): this {
    setImmediate(() => {
      if (this.readyState !== 0) return;
      if (this.refuse) {
        this.readyState = 3;
        this.emit('error', new Error('no network'));
      } else {
        this.readyState = 1;
        this.emit('open');
      }
    });
    return this;
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('socket is not open');
    this.sent.push(JSON.parse(data));
  }

  close(): void {
    this.closed = true;
    this.drop();
  }

  /** The server went away: an hour of the session is up, or the network. */
  drop(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setImmediate(() => this.emit('close', 1006));
  }

  ping(): void {
    this.pings += 1;
  }

  feed(event: Record<string, unknown>): void {
    this.emit('message', Buffer.from(JSON.stringify(event)), false);
  }

  requests(): any[] {
    return this.sent.filter(m => m.type === 'response.create');
  }

  cancels(): any[] {
    return this.sent.filter(m => m.type === 'response.cancel');
  }

  created(request: any, id: string): void {
    this.feed({ type: 'response.created', response: { id, metadata: request.response.metadata } });
  }

  audio(id: string, chunk: string): void {
    this.feed({ type: 'response.output_audio.delta', response_id: id, delta: Buffer.from(chunk).toString('base64') });
  }

  finish(id: string, opts: { said?: string; status?: string; details?: unknown } = {}): void {
    if (opts.said !== undefined) this.feed({ type: 'response.output_audio_transcript.done', response_id: id, transcript: opts.said });
    this.feed({ type: 'response.done', response: { id, status: opts.status ?? 'completed', status_details: opts.details } });
  }

  speak(request: any, id: string, chunks: string[], opts: { said?: string; status?: string; details?: unknown } = {}): void {
    this.created(request, id);
    for (const chunk of chunks) this.audio(id, chunk);
    this.finish(id, opts);
  }
}

/** The sockets the speech opened, in order; `ready` are handed out first, then fresh ones. */
function make(ready: FakeWs[] = [], voice = 'cedar') {
  const sockets: FakeWs[] = [];
  const connects: Array<[string, Record<string, string>]> = [];
  const speech = new RealtimeSpeech({
    apiKey: 'sk-test', voice,
    connect: (url, headers) => {
      connects.push([url, headers]);
      const ws = (ready.shift() ?? new FakeWs()).dial();
      sockets.push(ws);
      return ws;
    },
  });
  return { speech, sockets, connects };
}

async function until(condition: () => unknown, timeout = 1.0): Promise<void> {
  const deadline = performance.now() + timeout * 1000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error('condition not reached in time');
    await sleep(1);
  }
}

async function collect(speech: RealtimeSpeech, text: string, opts?: { voice?: string; signal?: AbortSignal }): Promise<string[]> {
  const out: string[] = [];
  for await (const chunk of speech.stream(text, opts)) out.push(chunk.toString());
  return out;
}

function captureLog(t: TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(log as any, 'warn', (...args: unknown[]) => { lines.push(JSON.stringify(args)); });
  return lines;
}

test('a phrase is read outside the conversation and comes out in order', async () => {
  const { speech, sockets, connects } = make();
  const task = collect(speech, 'Can you come?');
  await until(() => sockets[0]?.requests().length);
  const ws = sockets[0];
  assert.deepEqual(connects, [[SPEECH_URL, { Authorization: 'Bearer sk-test' }]]);
  assert.ok(SPEECH_URL.includes(TTS_MODEL));
  assert.equal(TTS_MODEL, 'gpt-realtime-2.1-mini');            // gpt-4o-mini-tts is shut down on 2027-01-06
  const session = ws.sent[0].session;
  assert.equal(ws.sent[0].type, 'session.update');
  assert.deepEqual(session.output_modalities, ['audio']);
  assert.equal(session.audio.input.turn_detection, null);      // the server must not answer sound on its own
  assert.deepEqual(session.audio.output, { format: { type: 'audio/pcm', rate: 24000 }, voice: 'cedar' });
  const request = ws.requests()[0].response;
  assert.equal(request.conversation, 'none');
  assert.deepEqual(request.input, []);
  assert.deepEqual(request.output_modalities, ['audio']);
  assert.ok(request.instructions.includes(TTS_INSTRUCTIONS) && request.instructions.includes(READ_RULE));
  assert.ok(request.instructions.endsWith('<text>Can you come?</text>'));
  ws.speak(ws.requests()[0], 'r1', ['aa', 'bb'], { said: 'Can you come?' });
  assert.deepEqual(await task, ['aa', 'bb']);
  await speech.aclose();
});

test('two phrases at once share one connection and do not mix', async () => {
  const { speech, sockets, connects } = make();
  const first = collect(speech, 'One.');
  const second = collect(speech, 'Two.');
  await until(() => sockets[0]?.requests().length === 2);
  const ws = sockets[0];
  assert.equal(connects.length, 1);
  const [one, two] = ws.requests();
  assert.ok(one.response.instructions.includes('<text>One.</text>'));
  ws.created(two, 'r2');
  ws.created(one, 'r1');
  ws.audio('r2', '22');
  ws.audio('r1', '11');
  ws.finish('r2', { said: 'Two.' });
  ws.finish('r1', { said: 'One.' });
  assert.deepEqual(await first, ['11']);
  assert.deepEqual(await second, ['22']);
  await speech.aclose();
});

test('the voice belongs to the session: another voice gets a connection of its own', async () => {
  // The page can change the voice mid-call, and a phrase keeps the voice it was made with.
  const { speech, sockets } = make();
  const cedar = collect(speech, 'One.');
  const coral = collect(speech, 'Two.', { voice: 'coral' });
  await until(() => sockets.length === 2 && sockets.every(ws => ws.requests().length === 1));
  assert.deepEqual(sockets.map(ws => ws.sent[0].session.audio.output.voice), ['cedar', 'coral']);
  sockets[0].speak(sockets[0].requests()[0], 'r1', ['11'], { said: 'One.' });
  sockets[1].speak(sockets[1].requests()[0], 'r1', ['22'], { said: 'Two.' });   // response ids are per connection
  assert.deepEqual(await cedar, ['11']);
  assert.deepEqual(await coral, ['22']);
  const again = collect(speech, 'Three.', { voice: 'coral' });
  await until(() => sockets[1].requests().length === 2);
  assert.equal(sockets.length, 2);                              // the coral connection is reused
  sockets[1].speak(sockets[1].requests()[1], 'r2', ['33'], { said: 'Three.' });
  assert.deepEqual(await again, ['33']);
  await speech.aclose();
  assert.ok(sockets.every(ws => ws.closed));
});

test('warm-up opens the connection for the first phrase and survives a failure', async () => {
  const ws = new FakeWs();
  const { speech, sockets, connects } = make([new FakeWs(true), ws], 'marin');
  await speech.warmUp();                                        // the failure is silent
  assert.equal(connects.length, 1);
  await speech.warmUp();
  const task = collect(speech, 'One.');
  await until(() => ws.requests().length);
  assert.equal(connects.length, 2);                             // the first phrase did not open a new one
  assert.equal(sockets[1], ws);
  ws.speak(ws.requests()[0], 'r1', ['11'], { said: 'One.' });
  assert.deepEqual(await task, ['11']);
  await speech.aclose();
});

test('a failed response and an error event end the phrase with an exception', async t => {
  const lines = captureLog(t);
  const { speech, sockets } = make();
  let task = collect(speech, 'One.');
  await until(() => sockets[0]?.requests().length);
  const ws = sockets[0];
  ws.speak(ws.requests()[0], 'r1', [], { status: 'failed', details: { error: { code: 'insufficient_quota' } } });
  await assert.rejects(task, /insufficient_quota/);
  assert.ok(lines.some(line => line.includes('insufficient_quota')));

  task = collect(speech, 'Two.');
  await until(() => ws.requests().length === 2);
  ws.feed({ type: 'error', error: { code: 'rate_limit_exceeded', event_id: ws.requests()[1].event_id } });
  await assert.rejects(task, /rate_limit_exceeded/);

  // a cancel that lost the race with the response's own end is not a failure, and not worth a warning
  const before = lines.length;
  ws.feed({ type: 'error', error: { code: 'response_cancel_not_active', event_id: 'event_1' } });
  assert.equal(lines.length, before);
  await speech.aclose();
});

test('a cancelled phrase is cancelled on the server too', async () => {
  const { speech, sockets } = make();
  let abort = new AbortController();
  let task = collect(speech, 'One.', { signal: abort.signal });
  await until(() => sockets[0]?.requests().length);
  const ws = sockets[0];
  ws.created(ws.requests()[0], 'r1');
  ws.audio('r1', '11');
  await sleep(5);
  abort.abort(new Error('the speaker went on'));
  await assert.rejects(task, /the speaker went on/);
  assert.deepEqual(ws.cancels(), [{ type: 'response.cancel', response_id: 'r1' }]);
  ws.audio('r1', 'late');                                       // what left the server after the cancel is nobody's
  ws.finish('r1', { status: 'cancelled' });
  await sleep(5);
  assert.equal((speech as any).responses.size, 0);
  assert.equal((speech as any).phrases.size, 0);

  // cancelled before the server named the response: it is cancelled as soon as it does
  abort = new AbortController();
  task = collect(speech, 'Two.', { signal: abort.signal });
  await until(() => ws.requests().length === 2);
  abort.abort(new Error('the speaker went on'));
  await assert.rejects(task, /the speaker went on/);
  ws.created(ws.requests()[1], 'r2');
  await until(() => ws.cancels().length === 2);
  assert.deepEqual(ws.cancels()[1], { type: 'response.cancel', response_id: 'r2' });
  await speech.aclose();
});

test('a listener that stops reading cancels the phrase, and a finished phrase is not cancelled', async () => {
  const { speech, sockets } = make();
  const reading = (async () => {
    for await (const chunk of speech.stream('One.')) return chunk.toString();   // the engine returns out of its loop
  })();
  await until(() => sockets[0]?.requests().length);
  const ws = sockets[0];
  ws.created(ws.requests()[0], 'r1');
  ws.audio('r1', '11');
  assert.equal(await reading, '11');
  assert.deepEqual(ws.cancels(), [{ type: 'response.cancel', response_id: 'r1' }]);

  const task = collect(speech, 'Two.');
  await until(() => ws.requests().length === 2);
  ws.speak(ws.requests()[1], 'r2', ['22'], { said: 'Two.' });
  assert.deepEqual(await task, ['22']);
  assert.equal(ws.cancels().length, 1);
  await speech.aclose();
});

test('a dropped connection repeats the phrase only before the first sound', async () => {
  const { speech, sockets, connects } = make();
  const task = collect(speech, 'One.');
  await until(() => sockets[0]?.requests().length);
  sockets[0].drop();                                            // the session's hour is up, no sound yet
  await until(() => sockets.length === 2 && sockets[1].requests().length);
  const second = sockets[1];
  second.speak(second.requests()[0], 'r1', ['11'], { said: 'One.' });
  assert.deepEqual(await task, ['11']);

  // the listener has heard half of the phrase: it is not read again
  const got: string[] = [];
  const half = (async () => { for await (const chunk of speech.stream('Two.')) got.push(chunk.toString()); })();
  await until(() => second.requests().length === 2);
  second.created(second.requests()[1], 'r2');
  second.audio('r2', '22');
  await until(() => got.length === 1);
  second.drop();
  await assert.rejects(half, SpeechConnectionError);
  assert.equal(connects.length, 2);
  await speech.aclose();
});

test('a new connection does not lose a phrase to the old one closing', async () => {
  const old = new FakeWs();
  const fresh = new FakeWs();
  const { speech } = make([old, fresh], 'marin');
  await speech.warmUp();
  old.readyState = 3;                                           // the socket is closed, and its close event is still on its way
  const task = collect(speech, 'One.');
  await until(() => fresh.requests().length);
  old.emit('close', 1006);
  await sleep(5);
  fresh.speak(fresh.requests()[0], 'r1', ['11'], { said: 'One.' });
  assert.deepEqual(await task, ['11']);
  assert.equal(fresh.requests().length, 1);                     // no repeat
  await speech.aclose();
});

test('a socket that dies between phrases is replaced by the next phrase', async () => {
  const { speech, sockets, connects } = make();
  let task = collect(speech, 'One.');
  await until(() => sockets[0]?.requests().length);
  sockets[0].speak(sockets[0].requests()[0], 'r1', ['11'], { said: 'One.' });
  assert.deepEqual(await task, ['11']);
  sockets[0].drop();
  await sleep(5);
  task = collect(speech, 'Two.');
  await until(() => sockets[1]?.requests().length);
  sockets[1].speak(sockets[1].requests()[0], 'r1', ['22'], { said: 'Two.' });
  assert.deepEqual(await task, ['22']);
  assert.equal(connects.length, 2);
  await speech.aclose();
});

for (const [asked, said, warns] of [
  ['The address is 1234 Maple.', 'The address is 1 2 3 4 Maple', false],
  ['Двенадцатого в половине четвёртого.', 'Двенадцатого в половине четвертого', false],
  ['Are you a robot?', "No, I'm a virtual assistant.", true],
] as const) {
  test(`what the model said is checked and the words stay out of the log (${asked})`, async t => {
    const lines = captureLog(t);
    const { speech, sockets } = make();
    const task = collect(speech, asked);
    await until(() => sockets[0]?.requests().length);
    sockets[0].speak(sockets[0].requests()[0], 'r1', ['11'], { said });
    assert.deepEqual(await task, ['11']);                       // the sound is out already: the check does not hold it
    assert.equal(lines.some(line => line.includes('something else')), warns);
    assert.ok(lines.every(line => !line.includes(asked) && !line.includes(said)));
    await speech.aclose();
  });
}

test('closing ends a waiting phrase, closes the sockets and opens no new ones', async () => {
  const { speech, sockets, connects } = make();
  const task = collect(speech, 'One.');
  await until(() => sockets[0]?.requests().length);
  await speech.aclose();
  await assert.rejects(task, SpeechConnectionError);
  assert.ok(sockets[0].closed);
  await assert.rejects(collect(speech, 'Two.'), SpeechConnectionError);
  await speech.warmUp();                                        // silent, and opens nothing
  assert.equal(connects.length, 1);
});

test('an aborted signal ends the phrase before anything is sent', async () => {
  const { speech, sockets } = make();
  await speech.warmUp();
  await assert.rejects(collect(speech, 'One.', { signal: AbortSignal.abort(new Error('too late')) }), /too late/);
  assert.equal(sockets[0].requests().length, 0);
  await speech.aclose();
});

test('the voices are those of the Realtime model', () => {
  // fable, nova and onyx belonged to gpt-4o-mini-tts: a session asked for one of them is refused
  assert.deepEqual([...TTS_VOICES].sort(),
    ['alloy', 'ash', 'ballad', 'cedar', 'coral', 'echo', 'marin', 'sage', 'shimmer', 'verse']);
});

test('the voice is asked to sound like a person', () => {
  // Slava, 20.09: "so that it talks like a person". The manner of speech is set in words.
  assert.ok(TTS_INSTRUCTIONS.includes('announcer') && TTS_INSTRUCTIONS.includes('interpreter'));
});
