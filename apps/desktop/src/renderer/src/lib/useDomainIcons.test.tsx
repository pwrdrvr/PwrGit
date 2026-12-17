// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok, type DomainIconSet } from "@pwrgit/shared";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  handlers: new Map<string, (payload: unknown) => void>(),
  subscribe: vi.fn()
}));
vi.mock("./pwrgit", () => ({ dispatch: mocks.dispatch, subscribe: mocks.subscribe }));
import { resetDomainIconsForTests, useDomainIcons } from "./useDomainIcons";

const HOUR = 60 * 60 * 1000;
let root: Root;
let container: HTMLDivElement;

function Tile({ email }: { email: string }) {
  const { set } = useDomainIcons(email);
  return <span>{set?.state ?? "unknown"}</span>;
}

const asks = () => mocks.dispatch.mock.calls.filter(([name]) => name === "profile:domainIcons");

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.clearAllMocks();
  resetDomainIconsForTests();
  mocks.subscribe.mockImplementation((channel: string, handler: (payload: unknown) => void) => {
    mocks.handlers.set(channel, handler);
    return () => mocks.handlers.delete(channel);
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("useDomainIcons", () => {
  it("asks again for an unreachable domain once its retry time comes, while a tile still shows it", async () => {
    const unreachable: DomainIconSet = {
      domain: "acme.dev",
      state: "unreachable",
      icons: [],
      checkedAt: Date.now(),
      nextRetryAt: Date.now() + HOUR
    };
    mocks.dispatch.mockResolvedValue(ok(unreachable));
    await act(async () => root.render(<Tile email="me@acme.dev" />));
    expect(asks()).toHaveLength(1);
    expect(container.textContent).toBe("unreachable");

    await act(async () => vi.advanceTimersByTime(HOUR - 1000));
    expect(asks()).toHaveLength(1);
    await act(async () => vi.advanceTimersByTime(3000));
    // Not a forced refresh: main still decides from its own backoff.
    expect(asks()).toEqual([
      ["profile:domainIcons", { domain: "acme.dev" }],
      ["profile:domainIcons", { domain: "acme.dev" }]
    ]);
  });

  it("does not keep asking about a domain no tile shows any more", async () => {
    mocks.dispatch.mockResolvedValue(
      ok({ domain: "acme.dev", state: "unreachable", icons: [], nextRetryAt: Date.now() + HOUR })
    );
    await act(async () => root.render(<Tile email="me@acme.dev" />));
    await act(async () => root.render(<Tile email="me@other.dev" />));
    const before = asks().length;
    await act(async () => vi.advanceTimersByTime(2 * HOUR));
    expect(asks().slice(before).filter(([, req]) => (req as { domain: string }).domain === "acme.dev")).toEqual([]);
  });

  it("asks again when a tile mounts after an ask that got no answer", async () => {
    mocks.dispatch.mockRejectedValueOnce(new Error("main busy"));
    await act(async () => root.render(<Tile email="me@acme.dev" />));
    mocks.dispatch.mockResolvedValue(ok({ domain: "acme.dev", state: "checking", icons: [] }));
    await act(async () => root.render(<></>));
    await act(async () => root.render(<Tile email="me@acme.dev" />));
    expect(asks()).toHaveLength(2);
  });

  it("asks once per domain however many tiles draw it", async () => {
    mocks.dispatch.mockResolvedValue(ok({ domain: "acme.dev", state: "checking", icons: [] }));
    await act(async () =>
      root.render(
        <>
          <Tile email="a@acme.dev" />
          <Tile email="b@ACME.dev" />
          <Tile email="c@acme.dev" />
        </>
      )
    );
    expect(asks()).toHaveLength(1);
  });
});
