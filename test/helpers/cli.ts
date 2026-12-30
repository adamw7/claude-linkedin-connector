import { PassThrough } from 'node:stream';
import { onTestFinished, vi } from 'vitest';

/** What the CLI listens to of the process. */
const EVENTS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'uncaughtException', 'unhandledRejection'] as const;
type ProcessEvent = (typeof EVENTS)[number];

/** Makes `env` the whole environment. In place, as Node.js looks for the programs it starts in the PATH of the object it came with. */
function setEnvironment(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, env);
}

/** A command of the CLI that runs in this process. */
export class RunningCli {
  /** What it has written so far, up to its exit. */
  stdout = '';
  stderr = '';
  /** Its exit code: that of its exit or, when it ended by itself, `process.exitCode`. Undefined while it goes on. */
  status: number | undefined;
  /** The codes of all its exits, as one that is only noted doesn't end it. */
  readonly exits: number[] = [];
  readonly stdin: PassThrough & { isTTY?: boolean };
  /** Settles once its command is done or, for one that goes on, has started. */
  readonly started: Promise<void>;
  private readonly exit = Promise.withResolvers<number>();
  /** Resolves with its exit code once it calls process.exit(). */
  readonly exited = this.exit.promise;
  private readonly before = {
    env: { ...process.env },
    argv: process.argv,
    exitCode: process.exitCode,
    streams: (['stdin', 'stdout'] as const).map((name) => [name, Object.getOwnPropertyDescriptor(process, name)!] as const),
    listeners: new Map(EVENTS.map((event) => [event, process.rawListeners(event)])),
    errorListeners: process.stderr.rawListeners('error'),
  };
  private readonly spies = [
    vi.spyOn(console, 'log').mockImplementation((text: string) => void this.write('stdout', `${text}\n`)),
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => this.write('stderr', text)),
    vi.spyOn(process, 'exit').mockImplementation(((code = 0) => {
      this.exits.push(Number(code));
      this.status ??= Number(code);
      this.exit.resolve(this.status);
    }) as typeof process.exit),
  ];

  constructor(args: string[], env: Record<string, string>, { terminal = false } = {}) {
    onTestFinished(() => this.restore());
    this.stdin = Object.assign(new PassThrough(), terminal && { isTTY: true });
    const stdout = new PassThrough().on('data', (chunk) => this.write('stdout', chunk));
    for (const [name, value] of Object.entries({ stdin: this.stdin, stdout })) Object.defineProperty(process, name, { value, configurable: true });
    setEnvironment(env);
    process.argv = [process.execPath, ...args];
    process.exitCode = undefined;
    this.started = this.run();
  }

  private async run(): Promise<void> {
    // Its modules anew, as in a process of its own.
    vi.resetModules();
    await (await import('../../src/cli.js')).started;
    // One that goes on waits to be told to end.
    if (this.added('SIGTERM').length === 0) this.status ??= Number(process.exitCode ?? 0);
    if (this.status !== undefined) this.restore();
  }

  private write(stream: 'stdout' | 'stderr', chunk: unknown): boolean {
    // Its exit is only noted here, and lets it go on, which a real one doesn't.
    if (this.status === undefined) this[stream] += String(chunk);
    return true;
  }

  private added(event: ProcessEvent) {
    return process.rawListeners(event).filter((listener) => !this.before.listeners.get(event)!.includes(listener));
  }

  /** Has the CLI, and nobody else, hear of `event`. */
  emit(event: ProcessEvent, ...args: unknown[]): void {
    for (const listener of this.added(event)) listener.apply(process, args);
  }

  /** Puts back what it has changed of the process. */
  private restore(): void {
    const { env, argv, exitCode, streams, errorListeners } = this.before;
    for (const spy of this.spies.splice(0)) spy.mockRestore();
    for (const event of EVENTS) for (const listener of this.added(event)) process.off(event, listener as () => void);
    for (const listener of process.stderr.rawListeners('error')) if (!errorListeners.includes(listener)) process.stderr.off('error', listener as () => void);
    for (const [name, stream] of streams) Object.defineProperty(process, name, stream);
    Object.assign(process, { argv, exitCode });
    setEnvironment(env);
  }
}

/** Runs a command to its end, as `node ...args` with nothing in the environment but `env`. */
export async function runCli(args: string[], env: Record<string, string>, options?: { terminal?: boolean }): Promise<{ status: number; stdout: string; stderr: string }> {
  const cli = new RunningCli(args, env, options);
  await cli.started;
  const status = cli.status ?? (await cli.exited);
  return { status, stdout: cli.stdout, stderr: cli.stderr };
}
