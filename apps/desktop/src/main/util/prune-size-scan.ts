import { lstat, readFile } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { logMain } from "../logs";
import {
  directorySize,
  pathSize,
  type DirSizeResult,
  type WorkerDirSizeOptions
} from "./dir-size";

type Measure = (root: string) => Promise<DirSizeResult>;

export type SizeSessionMeasureOptions = WorkerDirSizeOptions & {
  signal?: AbortSignal;
};

export type SizeWorkerSession = {
  measureDir: (
    root: string,
    options?: SizeSessionMeasureOptions
  ) => Promise<DirSizeResult>;
  measurePath: (
    target: string,
    options?: SizeSessionMeasureOptions
  ) => Promise<DirSizeResult>;
};

const isAborted = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true;

const abortedResult = (): DirSizeResult => ({
  bytes: 0,
  entries: 0,
  partial: true,
  inaccessible: 0,
  hardLinks: 0
});

/** One worker handles a stream of candidates from the sweep. It shares a
 * cancellation flag with main because a blocking filesystem call cannot
 * process a message, and returns a partial measurement when the flag flips. */
export async function runPruneSizeWorker(
  workerModule: string | URL,
  signal: AbortSignal,
  run: (measure: Measure) => Promise<void>
): Promise<void> {
  if (signal.aborted) return;
  const fallback: Measure = (root) => directorySize(root, { signal, trackActivity: true });
  const cancelled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  let worker: Worker;
  try {
    // The production asset lives in app.asar. Read it through Electron's
    // filesystem and run those bytes in the worker's standalone ESM loader.
    const entry = typeof workerModule === "string"
      ? new URL(`data:text/javascript;base64,${await readFile(workerModule, "base64")}`)
      : workerModule;
    if (signal.aborted) return;
    worker = new Worker(entry, { workerData: cancelled });
  } catch (error) {
    logMain("warn", "prune", `Could not start the sizing worker: ${String(error)}`);
    await run(fallback);
    return;
  }

  const cancel = (): void => { Atomics.store(cancelled, 0, 1); };
  signal.addEventListener("abort", cancel, { once: true });

  let failure: Error | undefined;
  let pending: {
    resolve: (result: DirSizeResult) => void;
    reject: (error: Error) => void;
  } | undefined;
  const fail = (error: Error): void => {
    failure ??= error;
    pending?.reject(failure);
  };
  worker.on("error", fail);
  worker.once("exit", (code) => fail(new Error(`Sizing worker exited with code ${code}.`)));
  worker.on("message", (result: DirSizeResult) => pending?.resolve(result));

  let measure: Measure = (root) => new Promise((resolve, reject) => {
    if (failure !== undefined) {
      reject(failure);
      return;
    }
    pending = { resolve, reject };
    worker.postMessage(root);
  });
  try {
    await run(async (root) => {
      try {
        return await measure(root);
      } catch (error) {
        logMain("warn", "prune", `Sizing worker failed: ${String(error)}`);
        measure = fallback;
        return fallback(root);
      } finally {
        pending = undefined;
      }
    });
  } finally {
    signal.removeEventListener("abort", cancel);
    await worker.terminate();
  }
}

/**
 * Run one lazy, serialized sizing worker for an operation (such as repository
 * removal review or reclaim preview).
 *
 * Keeping sizing to one synchronous worker avoids both the main-thread async
 * `fs/promises` libuv threadpool burst and multi-thread VFS contention, while
 * starting lazily so operations that never measure a directory spawn nothing.
 */
export async function runDirectorySizeSession<T>(
  workerModule: string | URL | undefined,
  signal: AbortSignal | undefined,
  run: (session: SizeWorkerSession) => Promise<T>
): Promise<T> {
  const cancelled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const cancel = (): void => {
    Atomics.store(cancelled, 0, 1);
  };
  if (isAborted(signal)) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });

  let closed = false;
  let worker: Worker | undefined;
  let useFallback = workerModule === undefined;
  let failure: Error | undefined;
  let pending: {
    resolve: (result: DirSizeResult) => void;
    reject: (error: Error) => void;
  } | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  const serialize = <R>(work: () => Promise<R>): Promise<R> => {
    const next = queue.then(work, work);
    queue = next.then(() => undefined, () => undefined);
    return next;
  };

  const isCallStopped = (callSignal: AbortSignal | undefined): boolean =>
    closed || isAborted(signal) || isAborted(callSignal);

  const combineSignal = (
    callSignal: AbortSignal | undefined
  ): AbortSignal | undefined => {
    if (signal === undefined) return callSignal;
    if (callSignal === undefined || callSignal === signal) return signal;
    return AbortSignal.any([signal, callSignal]);
  };

  const fail = (error: Error): void => {
    failure ??= error;
    pending?.reject(failure);
  };

  const ensureWorker = async (): Promise<Worker | null> => {
    if (useFallback || workerModule === undefined || closed || isAborted(signal)) {
      return null;
    }
    if (worker !== undefined) return failure === undefined ? worker : null;
    try {
      const entry = typeof workerModule === "string"
        ? new URL(`data:text/javascript;base64,${await readFile(workerModule, "base64")}`)
        : workerModule;
      if (closed || isAborted(signal)) return null;
      const created = new Worker(entry, { workerData: cancelled });
      created.on("error", fail);
      created.once("exit", (code) => fail(new Error(`Sizing worker exited with code ${code}.`)));
      created.on("message", (result: DirSizeResult) => pending?.resolve(result));
      worker = created;
      return created;
    } catch (error) {
      if (closed || isAborted(signal)) return null;
      useFallback = true;
      logMain("warn", "prune", `Could not start the sizing worker: ${String(error)}`);
      return null;
    }
  };

  const dirOptions = (
    options: SizeSessionMeasureOptions | undefined
  ) => {
    const mergedSignal = combineSignal(options?.signal);
    return {
      ...(mergedSignal === undefined ? {} : { signal: mergedSignal }),
      ...(options?.entryCap === undefined ? {} : { entryCap: options.entryCap }),
      ...(options?.trackActivity === undefined
        ? {}
        : { trackActivity: options.trackActivity }),
      ...(options?.excludePaths === undefined
        ? {}
        : { excludePaths: options.excludePaths })
    };
  };

  const measureDir = (
    root: string,
    options?: SizeSessionMeasureOptions
  ): Promise<DirSizeResult> =>
    serialize(async () => {
      const callSignal = options?.signal;
      if (isCallStopped(callSignal)) return abortedResult();
      const activeWorker = await ensureWorker();
      if (isCallStopped(callSignal)) return abortedResult();
      if (activeWorker === null) {
        return directorySize(root, dirOptions(options));
      }
      const hasDistinctCallSignal =
        callSignal !== undefined && callSignal !== signal;
      const onCallAbort = (): void => cancel();
      if (hasDistinctCallSignal) {
        if (isAborted(callSignal)) return abortedResult();
        callSignal.addEventListener("abort", onCallAbort, { once: true });
      }
      try {
        return await new Promise<DirSizeResult>((resolve, reject) => {
          if (closed || isAborted(signal) || isAborted(callSignal)) {
            resolve(abortedResult());
            return;
          }
          if (failure !== undefined) {
            reject(failure);
            return;
          }
          pending = { resolve, reject };
          activeWorker.postMessage({
            root,
            ...(options?.entryCap === undefined ? {} : { entryCap: options.entryCap }),
            trackActivity: options?.trackActivity ?? false,
            ...(options?.excludePaths === undefined
              ? {}
              : { excludePaths: options.excludePaths })
          });
        });
      } catch (error) {
        if (closed || isAborted(signal)) return abortedResult();
        useFallback = true;
        logMain("warn", "prune", `Sizing worker failed: ${String(error)}`);
        if (isAborted(callSignal)) return abortedResult();
        return directorySize(root, dirOptions(options));
      } finally {
        pending = undefined;
        if (hasDistinctCallSignal) {
          callSignal.removeEventListener("abort", onCallAbort);
          if (!closed && !isAborted(signal)) {
            Atomics.store(cancelled, 0, 0);
          }
        }
      }
    });

  const measurePath = async (
    target: string,
    options?: SizeSessionMeasureOptions
  ): Promise<DirSizeResult> => {
    const callSignal = options?.signal;
    if (isCallStopped(callSignal)) return abortedResult();
    if (useFallback || workerModule === undefined) {
      return pathSize(target, dirOptions(options));
    }
    let stats;
    try {
      stats = await lstat(target);
    } catch {
      return {
        bytes: 0,
        entries: 0,
        partial: false,
        inaccessible: 1,
        hardLinks: 0
      };
    }
    if (isCallStopped(callSignal)) return abortedResult();
    if (stats.isDirectory()) return measureDir(target, options);
    const bytes = stats.isFile() ? stats.size : 0;
    return { bytes, entries: 1, partial: false, inaccessible: 0, hardLinks: 0 };
  };

  try {
    return await run({ measureDir, measurePath });
  } finally {
    closed = true;
    cancel();
    signal?.removeEventListener("abort", cancel);
    if (worker !== undefined) await worker.terminate();
  }
}
