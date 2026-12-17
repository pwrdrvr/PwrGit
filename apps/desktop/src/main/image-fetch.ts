import { Readable } from "node:stream";

export type ImageFetch = (url: string, init: {
  headers: { Accept: string };
  credentials: "omit";
  redirect: "manual";
  signal: AbortSignal;
}) => Promise<Response>;

/**
 * Use Chromium's default session for system proxy and PAC resolution.
 * Electron 44's net.fetch rejects manual redirects ("Redirect was cancelled").
 * net.request exposes the target before following it, so the caller can
 * validate and normalize each new URL before issuing another GET.
 */
export function createImageFetch(net: Pick<Electron.Net, "request">): ImageFetch {
  return (url, { headers, credentials, redirect, signal }) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    // PwrGit's image caches decide when to refresh, including explicit retries.
    const request = net.request({ url, credentials, redirect, cache: "no-store" });
    request.setHeader("Accept", headers.Accept);

    const cleanup = () => signal.removeEventListener("abort", abort);
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const abort = () => {
      fail(signal.reason);
      request.abort();
    };
    signal.addEventListener("abort", abort, { once: true });
    request.on("error", fail);
    request.once("redirect", (status, _method, location) => {
      cleanup();
      request.abort();
      resolve(new Response(null, { status, headers: { location } }));
    });
    request.once("response", (response) => {
      try {
        const status = response.statusCode;
        const headers = new Headers();
        for (const key of ["content-type", "content-length"]) {
          const value = response.headers[key];
          if (value !== undefined) headers.set(key, String(value));
        }
        if (status === 204 || status === 205 || status === 304) {
          cleanup();
          request.abort();
          resolve(new Response(null, { status, headers }));
          return;
        }
        // Electron's IncomingMessage extends Readable at runtime. Preserve
        // backpressure and stop the loader when a capped reader cancels.
        if (!(response instanceof Readable)) throw new Error("Invalid image response stream");
        response.once("close", () => {
          cleanup();
          if (!signal.aborted && !response.readableEnded) request.abort();
        });
        // The default adapter treats the Node byte watermark as a chunk
        // count. Queue only one chunk ahead of the byte-limited readers.
        const body = Readable.toWeb(response, {
          strategy: { highWaterMark: 1 }
        }) as ReadableStream<Uint8Array>;
        resolve(new Response(body, { status, headers }));
      } catch (error) {
        cleanup();
        request.abort();
        reject(error);
      }
    });
    request.end();
  });
}
