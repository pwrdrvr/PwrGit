import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createImageFetch } from "./image-fetch";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FetchGitHubAvatarThumbnailTransport } from "./github/avatar-thumbnail-cache";
import { FetchIconTransport } from "./profiles/domain-icon-store";

afterEach(() => vi.unstubAllGlobals());

const origin = "https://avatars.githubusercontent.com";

describe.each(["icon", "thumbnail"])("%s transport", (kind) => {
  it("uses only the injected fetch up to the first unsafe redirect at any depth", async () => {
    const direct = vi.fn().mockRejectedValue(new Error("Direct access unavailable"));
    vi.stubGlobal("fetch", direct);
    const limit = kind === "icon" ? 4 : 3;
    for (let depth = 0; depth <= limit; depth++) {
      const fetchImage = vi.fn(async (url: string, _init: RequestInit) => {
        const hop = Number(new URL(url).pathname.slice(1));
        const location = hop < depth ? `/${hop + 1}` : "http://avatars.githubusercontent.com/unsafe";
        return new Response(null, { status: 302, headers: { location } });
      });
      const start = origin + "/0";
      const result = kind === "icon"
        ? new FetchIconTransport(fetchImage).get(start, "icon", 128)
        : new FetchGitHubAvatarThumbnailTransport(fetchImage).fetchAvatar(start);
      await expect(result).rejects.toThrow(/redirect/);
      expect(direct).not.toHaveBeenCalled();
      expect(fetchImage).toHaveBeenCalledTimes(depth + 1);
      for (const [hop, [url, init]] of fetchImage.mock.calls.entries()) {
        expect(url).toBe(`${origin}/${hop}${kind === "icon" ? "" : "?s=64"}`);
        expect(init).toMatchObject({
          redirect: "manual",
          credentials: "omit",
          signal: expect.any(AbortSignal)
        });
        expect(Object.keys(init.headers!)).toEqual(["Accept"]);
      }
    }
  });
});

// Simulate Electron's request events without launching a browser or using the network.
function session() {
  const response = Object.assign(new PassThrough(), {
    statusCode: 200,
    headers: { "content-type": "image/png", "content-length": "3" }
  });
  const request = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(),
    end: vi.fn(),
    abort: vi.fn(() => response.destroy())
  });
  const net = { request: vi.fn(() => request as unknown as Electron.ClientRequest) };
  return { request, response, net, fetchImage: createImageFetch(net) };
}

describe("Chromium image fetch", () => {
  it.each(["icon", "thumbnail"])("bypasses the HTTP cache on every %s redirect hop", async (kind) => {
    const { request, net, fetchImage } = session();
    const next = session();
    next.request.end.mockImplementation(() => {
      next.request.emit("response", next.response);
      next.response.end(Buffer.from("abc"));
    });
    net.request.mockReturnValueOnce(request as unknown as Electron.ClientRequest)
      .mockReturnValueOnce(next.request as unknown as Electron.ClientRequest);
    const start = origin + "/0";
    const result = kind === "icon"
      ? new FetchIconTransport(fetchImage).get(start, "icon", 128)
      : new FetchGitHubAvatarThumbnailTransport(fetchImage).fetchAvatar(start);
    request.emit("redirect", 302, "GET", origin + "/1?secret=discard");
    expect(request.abort).toHaveBeenCalled();
    const bytes = Uint8Array.from(Buffer.from("abc"));
    await expect(result).resolves.toEqual(kind === "icon"
      ? { url: origin + "/1?secret=discard", status: 200, bytes }
      : { contentType: "image/png", bytes });
    const urls = kind === "icon"
      ? [start, origin + "/1?secret=discard"]
      : [start + "?s=64", origin + "/1?s=64"];
    expect(net.request.mock.calls).toEqual(urls.map((url) => [{
      url, credentials: "omit", redirect: "manual", cache: "no-store"
    }]));
  });

  it("stops the request when the icon exceeds its byte cap", async () => {
    const { request, response, fetchImage } = session();
    const result = new FetchIconTransport(fetchImage).get(origin, "icon", 2);
    request.emit("response", response);
    response.write(Buffer.from("abc"));
    await expect(result).rejects.toThrow(/size limit/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(request.abort).toHaveBeenCalled();
  });

  it.each([false, true])("aborts a pending request (headers received: %s)", async (received) => {
    const { request, response, fetchImage } = session();
    const controller = new AbortController();
    const result = fetchImage(origin, {
      signal: controller.signal, credentials: "omit", redirect: "manual", headers: { Accept: "image/png" }
    }).then((res) => res.bytes());
    if (received) request.emit("response", response);
    controller.abort();
    await expect(result).rejects.toThrow();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(request.abort).toHaveBeenCalledTimes(1);
  });
});

it.each([4, 8, 16])("bounds read-ahead with %i chunks while the consumer is paused", async (count) => {
  const { request, response, fetchImage } = session();
  const pending = fetchImage(origin, {
    signal: AbortSignal.timeout(5000), credentials: "omit", redirect: "manual", headers: { Accept: "image/png" }
  });
  request.emit("response", response);
  const result = await pending;
  const chunk = Buffer.alloc(4096);
  let transferred = 0;
  response.on("data", () => transferred++);
  for (let i = 0; i < count; i++) response.write(chunk);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await result.body?.cancel();
  expect(transferred).toBe(1);
});
