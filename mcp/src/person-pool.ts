import {ChildProcess, fork} from "node:child_process";
import {fileURLToPath} from "node:url";
import type {Boards} from "./people-store";

// The processes that serve people's requests (person-worker.ts), one for each person who's active,
// as the server sees them: at most `most` at once, each handed one request at a time with the boards
// that request may see, ended when a request runs past its deadline or its memory, or after a while
// with nothing to do. The server never reads a board.

const IDLE_MS = 5 * 60 * 1000;

// What a process gets of the server's environment: how Node itself is to run and whom it trusts. By
// name, so a secret the server is given some day isn't handed to what works on a stranger's board.
const PASSED_ON = ["NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "SSL_CERT_FILE", "SSL_CERT_DIR"];

// What every process is started with. No key or name of anyone's: a key comes with each request.
export interface WorkerSettings {
  simulationFlag?: string;
  editorUrl?: string;
  imageUrl?: string;
  projectsUrl?: string;
  projectServer: string;
}

export interface McpRequest {
  headers: Record<string, string>;
  body: string;
  key: string;
  readOnly: boolean;
}

export type ToWorker =
  | {type: "settings"; settings: WorkerSettings}
  | ({type: "request"} & McpRequest)
  | {type: "abort"}
  | {type: "board"; ask: number; text?: string; error?: string};

export type FromWorker =
  | {type: "call"; calls: string[]; id?: string | number; tool?: boolean}
  | {type: "board"; ask: number; id: string; text?: string}
  | {type: "reply"; status: number; headers: Record<string, string>; body: string};

// Which request a process is on, as it told: for the log, and to answer for it.
export type Call = Omit<Extract<FromWorker, {type: "call"}>, "type">;

type Failure = "deadline" | "memory" | "crash";

export type Outcome =
  | {kind: "reply"; status: number; headers: Record<string, string>; body: string}
  | {kind: "failed"; why: Failure}
  | {kind: "busy"}
  | {kind: "gone"};

interface Job {
  request: McpRequest;
  boards: Boards;
  told: (call: Call) => void;
  end: (outcome: Outcome) => void;
}

interface Person {
  child: ChildProcess;
  queue: Job[];
  current?: Job;
  // The current request's deadline, else the end of an idle process.
  timer?: NodeJS.Timeout;
  idleSince: number;
}

export interface PersonPool {
  // Serves one request of the person's. `gone` aborts when nobody waits for the answer any more, and
  // `told` is given the call once the process has read it.
  serve(person: string, boards: Boards, request: McpRequest, gone: AbortSignal, told: (call: Call) => void): Promise<Outcome>;
  // Ends every process, as the server ends.
  stop(): void;
}

// A message to a process that may just have ended: its end is dealt with, so the failure isn't. One
// that couldn't be started (no file descriptors left, say) has no `send` at all.
const tell = (child: ChildProcess, message: ToWorker) => void child.send?.(message, () => undefined);

export function personPool({script, settings, most, deadlineMs, memoryMb}: {
  script: URL;
  settings: WorkerSettings;
  most: number;
  deadlineMs: number;
  memoryMb: number;
}): PersonPool {
  const people = new Map<string, Person>();
  const env = Object.fromEntries(PASSED_ON.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));

  // Ends a person's process: the request it was on fails for `why`, and those waiting behind it are
  // served by a new one.
  function retire(name: string, person: Person, why?: Failure): void {
    if (people.get(name) !== person) return;
    people.delete(name);
    clearTimeout(person.timer);
    person.child.kill("SIGKILL");
    if (why) person.current?.end({kind: "failed", why});
    if (person.queue.length) next(name, start(name, person.queue));
  }

  function start(name: string, queue: Job[] = []): Person {
    const child = fork(fileURLToPath(script), [], {
      execArgv: [...process.execArgv, `--max-old-space-size=${memoryMb}`],
      serialization: "advanced",
      env,
    });
    const person: Person = {child, queue, idleSince: Date.now()};
    people.set(name, person);
    tell(child, {type: "settings", settings});
    child.on("message", (message: FromWorker) => {
      const job = person.current;
      if (!job || people.get(name) !== person) return;
      if (message.type === "call") {
        job.told(message);
      } else if (message.type === "board") {
        let answer: {text?: string; error?: string};
        try {
          answer = message.text === undefined ? {text: job.boards.get(message.id)} : (job.boards.put(message.id, message.text), {});
        } catch (error) {
          answer = {error: error instanceof Error ? error.message : "It couldn't be kept."};
        }
        tell(child, {type: "board", ask: message.ask, ...answer});
      } else {
        clearTimeout(person.timer);
        person.current = undefined;
        job.end({kind: "reply", status: message.status, headers: message.headers, body: message.body});
        next(name, person);
      }
    });
    child.on("exit", (code, signal) => {
      if (people.get(name) !== person) return;
      // Out of memory, V8 aborts; out of the machine's, Linux kills.
      const why = signal === "SIGABRT" || signal === "SIGTRAP" || signal === "SIGKILL" ? "memory" : "crash";
      console.error(JSON.stringify({error: "worker", why: signal ?? code}));
      retire(name, person, why);
    });
    // One that never started has no exit to hear of.
    child.on("error", error => {
      console.error(JSON.stringify({error: "worker", why: error.name}));
      if (child.pid === undefined) {
        const waiting = person.queue.splice(0);
        retire(name, person, "crash");
        for (const job of waiting) job.end({kind: "failed", why: "crash"});
      }
    });
    return person;
  }

  // Hands the process its next request, or starts counting how long it's had none.
  function next(name: string, person: Person): void {
    if (person.current) return;
    clearTimeout(person.timer);
    const job = person.queue.shift();
    if (!job) {
      person.idleSince = Date.now();
      person.timer = setTimeout(() => retire(name, person), IDLE_MS).unref();
      return;
    }
    person.current = job;
    person.timer = setTimeout(() => retire(name, person, "deadline"), deadlineMs);
    tell(person.child, {type: "request", ...job.request});
  }

  // The person's process, ending the longest idle one to make room for it; none when all are busy.
  function processFor(name: string): Person | undefined {
    const found = people.get(name);
    if (found) return found;
    if (people.size >= most) {
      let idlest: [string, Person] | undefined;
      for (const [other, person] of people) {
        if (!person.current && !person.queue.length && (!idlest || person.idleSince < idlest[1].idleSince)) idlest = [other, person];
      }
      if (!idlest) return undefined;
      retire(...idlest);
    }
    return start(name);
  }

  return {
    serve(name, boards, request, gone, told) {
      const person = processFor(name);
      if (!person) return Promise.resolve({kind: "busy"});
      const {promise, resolve} = Promise.withResolvers<Outcome>();
      const job: Job = {
        request, boards, told,
        end(outcome) {
          gone.removeEventListener("abort", abandon);
          resolve(outcome);
        },
      };
      function abandon() {
        const on = people.get(name);
        if (!on) return;
        // The one being served is told to stop asking others; a waiting one is never started.
        if (on.current === job) tell(on.child, {type: "abort"});
        else if (on.queue.includes(job)) {
          on.queue.splice(on.queue.indexOf(job), 1);
          job.end({kind: "gone"});
        }
      }
      gone.addEventListener("abort", abandon);
      person.queue.push(job);
      next(name, person);
      return promise;
    },
    stop() {
      for (const {child} of people.values()) child.kill("SIGKILL");
      people.clear();
    },
  };
}
