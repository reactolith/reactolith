import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { App, REACTOLITH_LOCATION_HEADER } from "../src";
import { ReactNode, act } from "react";
import { useRouter } from "../src/provider/RouterProvider";

function TestComponent({ is, children }: { is: string; children: ReactNode }) {
  const { loading } = useRouter();
  return (
    <pre data-is={is} data-loading={loading}>
      {children}
    </pre>
  );
}

const page = `<div id="reactolith-app" data-testid="reactolith-app">
  <my-component>Foo</my-component>
  <a href="/connect/start">Connect</a>
  <form action="/connect/start" method="POST"><button type="submit">Go</button></form>
</div>`;

const respondWith = (headers: Record<string, string>, status = 409) =>
  vi.fn(() =>
    Promise.resolve({
      ok: false,
      status,
      redirected: false,
      url: "/connect/start",
      headers: new Headers(headers),
      body: null,
      text: () => Promise.resolve("<p>must not be read</p>"),
    }),
  );

type Leaving = { assignLocation: (url: string) => void };

// Every App registers its router on the shared document; a router left over
// from an earlier test would answer the next test's clicks.
const apps: App[] = [];

async function boot(fetchMock: ReturnType<typeof respondWith>) {
  document.body.innerHTML = page;
  global.fetch = fetchMock as unknown as typeof fetch;
  const app = new App(TestComponent);
  apps.push(app);
  const assign = vi
    .spyOn(app.router as unknown as Leaving, "assignLocation")
    .mockImplementation(() => {});
  await act(async () => {});
  const root = await screen.findByTestId("reactolith-app");
  await waitFor(() => {
    expect(root.querySelector("pre")).not.toBeNull();
  });
  return { app, assign };
}

describe("X-Reactolith-Location (leaving for another document)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    for (const app of apps.splice(0)) app.router.destroy();
  });

  it("exports the header name", () => {
    expect(REACTOLITH_LOCATION_HEADER).toBe("X-Reactolith-Location");
  });

  it("navigates the document instead of rendering the response", async () => {
    const { app, assign } = await boot(
      respondWith({
        [REACTOLITH_LOCATION_HEADER]: "https://accounts.example.com/oauth?x=1",
      }),
    );
    const external = vi.fn();
    const ended = vi.fn();
    const rendered = vi.fn();
    app.router.on("nav:external", external);
    app.router.on("nav:ended", ended);
    app.router.on("render:success", rendered);

    let result: unknown;
    await act(async () => {
      result = await app.router.visit("/connect/start", { method: "POST" });
    });

    expect(assign).toHaveBeenCalledWith(
      "https://accounts.example.com/oauth?x=1",
    );
    expect(external).toHaveBeenCalledTimes(1);
    expect(external.mock.calls[0][3]).toBe(
      "https://accounts.example.com/oauth?x=1",
    );
    expect(ended).not.toHaveBeenCalled();
    expect(rendered).not.toHaveBeenCalled();
    expect(result).toEqual({
      external: true,
      result: false,
      url: "https://accounts.example.com/oauth?x=1",
    });
    expect(screen.getByTestId("reactolith-app").textContent).toContain("Foo");
  });

  it("works for a link click, whatever the status", async () => {
    const { assign } = await boot(
      respondWith(
        { [REACTOLITH_LOCATION_HEADER]: "https://pay.example.com/c/1" },
        200,
      ),
    );

    await act(async () => {
      fireEvent.click(screen.getByText("Connect"));
    });

    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith("https://pay.example.com/c/1"),
    );
  });

  it("works for a form submit (the OAuth-start case)", async () => {
    const fetchMock = respondWith({
      [REACTOLITH_LOCATION_HEADER]: "https://accounts.example.com/o/oauth2",
    });
    const { assign } = await boot(fetchMock);

    await act(async () => {
      fireEvent.submit(document.querySelector("form") as HTMLFormElement);
    });

    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        "https://accounts.example.com/o/oauth2",
      ),
    );
    const [, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(init.method).toBe("POST");
  });

  it("resolves a relative location against the document", async () => {
    const { app, assign } = await boot(
      respondWith({ [REACTOLITH_LOCATION_HEADER]: "/plain/page" }),
    );

    await act(async () => {
      await app.router.visit("/connect/start");
    });

    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign.mock.calls[0][0]).toMatch(/\/plain\/page$/);
  });

  it.each(["javascript:alert(1)", "data:text/html,<b>x</b>", "http://"])(
    "refuses %s and reports it as a navigation error",
    async (value) => {
      const { app, assign } = await boot(
        respondWith({ [REACTOLITH_LOCATION_HEADER]: value }),
      );
      const error = vi.fn();
      app.router.on("nav:error", error);

      await act(async () => {
        await app.router.visit("/connect/start").catch(() => {});
      });

      expect(assign).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledTimes(1);
    },
  );

  it("sends X-Reactolith so the server knows to answer this way", async () => {
    const fetchMock = respondWith({
      [REACTOLITH_LOCATION_HEADER]: "https://accounts.example.com/",
    });
    const { app } = await boot(fetchMock);

    await act(async () => {
      await app.router.visit("/connect/start", { method: "POST" });
    });

    const init = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init[1].headers).get("X-Reactolith")).toBe("1");
  });

  it("resets listeners when the page comes back from the bfcache", async () => {
    const { app } = await boot(
      respondWith({
        [REACTOLITH_LOCATION_HEADER]: "https://accounts.example.com/",
      }),
    );
    const cancelled = vi.fn();
    const restored = vi.fn();
    app.router.on("nav:cancelled", cancelled);
    app.router.on("nav:restored", restored);

    await act(async () => {
      await app.router.visit("/connect/start", { method: "POST" });
    });

    // Not persisted: a normal load, nothing to reset.
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: false }),
    );
    expect(restored).not.toHaveBeenCalled();

    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(restored).toHaveBeenCalledTimes(1);

    // Only once per departure.
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
    expect(restored).toHaveBeenCalledTimes(1);
  });

  it("leaves a response without the header alone", async () => {
    document.body.innerHTML = page;
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        redirected: false,
        url: "/next",
        headers: new Headers(),
        text: () =>
          Promise.resolve(
            `<div id="reactolith-app" data-testid="reactolith-app"><my-component>Bar</my-component></div>`,
          ),
      }),
    ) as unknown as typeof fetch;
    const app = new App(TestComponent);
    apps.push(app);
    const assign = vi
      .spyOn(app.router as unknown as Leaving, "assignLocation")
      .mockImplementation(() => {});
    await act(async () => {});

    await act(async () => {
      await app.router.visit("/next");
    });

    expect(assign).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByTestId("reactolith-app").textContent).toContain("Bar"),
    );
  });
});
