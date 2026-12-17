// @vitest-environment jsdom
import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { emailIconDomain, ok, type Profile } from "@pwrgit/shared";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  handlers: new Map<string, (payload: unknown) => void>(),
  subscribe: vi.fn()
}));
vi.mock("./pwrgit", () => ({ dispatch: mocks.dispatch, subscribe: mocks.subscribe }));
import { resetDomainIconsForTests } from "./useDomainIcons";
import { ProfileAvatar } from "./ProfileAvatar";

type Tile = Pick<Profile, "id" | "email" | "mono">;

/**
 * Work bounds for profile avatar tiles in one window: main is asked once per
 * email domain, however many tiles draw it and however many profile:changed
 * repaints follow; and a domain's lookup finishing re-renders only the tiles
 * on that domain.
 */
describe("profile avatar tiles (scaling)", () => {
  it("ask main once per domain and repaint only that domain's tiles", async () => {
    const domain = fc.constantFrom("acme.dev", "ACME.dev", "northwind.io", "gmail.com", "side.co", "nope.c");
    await fc.assert(
      fc.asyncProperty(fc.array(domain, { minLength: 1, maxLength: 40 }), fc.nat(30), async (domains, repaints) => {
        resetDomainIconsForTests();
        mocks.dispatch.mockReset();
        mocks.subscribe.mockImplementation((channel: string, handler: (payload: unknown) => void) => {
          mocks.handlers.set(channel, handler);
          return () => mocks.handlers.delete(channel);
        });
        mocks.dispatch.mockImplementation(async (_name: string, req: { domain: string }) =>
          ok({ domain: req.domain, state: "checking", icons: [] })
        );
        const rendersById = new Map<string, number>();
        const container = document.createElement("div");
        const root = createRoot(container);
        // A profile:changed repaint hands every tile a fresh profile object.
        const draw = (generation: number) =>
          root.render(
            <>
              {domains.map((d, i) => {
                const tile: Tile & { generation: number } = { id: `p${i}`, email: `u${i}@${d}`, mono: "U", generation };
                return (
                  <Profiler key={tile.id} id={tile.id} onRender={(id) => rendersById.set(id, (rendersById.get(id) ?? 0) + 1)}>
                    <ProfileAvatar profile={tile} />
                  </Profiler>
                );
              })}
            </>
          );
        await act(async () => draw(0));
        for (let g = 1; g <= repaints; g += 1) await act(async () => draw(g));

        const distinct = new Set(domains.map((d) => emailIconDomain(`u@${d}`)).filter((d) => d !== null));
        expect(mocks.dispatch.mock.calls.filter(([name]) => name === "profile:domainIcons")).toHaveLength(distinct.size);

        const target = [...distinct][0];
        if (target !== undefined) {
          rendersById.clear();
          await act(async () =>
            mocks.handlers.get("profile:domainIconsChanged")!({
              domain: target,
              state: "ready",
              icons: [{ id: "a".repeat(24), src: "data:image/png;base64,AA", label: "icon" }]
            })
          );
          const onTarget = domains.flatMap((d, i) => (emailIconDomain(`u@${d}`) === target ? [`p${i}`] : []));
          expect([...rendersById.keys()].sort()).toEqual(onTarget.sort());
        }
        act(() => root.unmount());
      }),
      { numRuns: Number(process.env["MBT_RUNS"] ?? 40) }
    );
  });
});
