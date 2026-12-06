import { parentPort, workerData } from "node:worker_threads";
import { directorySizeInWorker, pathSizeInWorker, type WorkerDirSizeOptions } from "./dir-size.ts";

export type SizeWorkerRequest =
  | string
  | ({
      root: string;
      pathMode?: boolean;
    } & WorkerDirSizeOptions);

const port = parentPort;
if (port === null) throw new Error("A prune sizing worker needs a parent port.");
const cancelled = workerData as Int32Array;

port.on("message", async (request: SizeWorkerRequest) => {
  if (typeof request === "string") {
    port.postMessage(await directorySizeInWorker(request, cancelled));
    return;
  }
  const options: WorkerDirSizeOptions = {
    ...(request.entryCap === undefined ? {} : { entryCap: request.entryCap }),
    ...(request.trackActivity === undefined
      ? {}
      : { trackActivity: request.trackActivity }),
    ...(request.excludePaths === undefined
      ? {}
      : { excludePaths: request.excludePaths })
  };
  port.postMessage(
    request.pathMode === true
      ? await pathSizeInWorker(request.root, cancelled, options)
      : await directorySizeInWorker(request.root, cancelled, options)
  );
});
