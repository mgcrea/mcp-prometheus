import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { vi } from "vitest";

import { loadConfig, type Config } from "#/config";
import { createServer } from "#/server";

/** 2026-01-31T12:00:00Z: every relative time in the suite resolves against this. */
export const NOW = 1_769_860_800;

export const BASE_ENV = { PROMETHEUS_URL: "https://prom.test" };

export const jsonResponse = (body: unknown, init: { status?: number } = {}): Response =>
  new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json" },
  });

export const success = (data: unknown, extra: Record<string, unknown> = {}): Response =>
  jsonResponse({ status: "success", data, ...extra });

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

/**
 * A fetch that answers by pathname. An unrouted path is a 404, so a tool that
 * calls something the test did not expect fails visibly instead of hanging.
 */
export const routes = (
  table: Record<string, Handler | Response | unknown>,
): ReturnType<typeof vi.fn> =>
  vi.fn(async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const entry = table[url.pathname];
    if (entry === undefined)
      return jsonResponse({ status: "error", error: "not routed" }, { status: 404 });
    if (typeof entry === "function") return (entry as Handler)(url, init);
    if (entry instanceof Response) return entry.clone();
    return success(entry);
  });

export const connect = async (
  env: Record<string, string> = BASE_ENV,
  fetchImpl?: ReturnType<typeof vi.fn>,
) => {
  const config: Config = loadConfig(env);
  const fetchMock = fetchImpl ?? routes({});
  const { server } = createServer({
    config,
    fetch: fetchMock as unknown as typeof fetch,
    now: () => NOW,
  });

  // Both halves of a linked pair must come from the SAME package: v2 exports
  // InMemoryTransport from both /client and /server, and the two copies keep
  // private state that does not cross. Mixing them makes the pair hang rather
  // than fail, which is a miserable thing to debug.
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const calls = () => fetchMock.mock.calls as [URL | string, RequestInit | undefined][];
  return {
    client,
    /**
     * Primitives rather than the mock itself: a vitest mock's type drags
     * @vitest/spy internals into this function's inferred return type, and
     * `tsc --noEmit` then fails with TS2883.
     */
    callCount: (): number => calls().length,
    urls: (): URL[] => calls().map((c) => new URL(String(c[0]))),
    methods: (): string[] => calls().map((c) => c[1]?.method ?? "GET"),
    headersAt: (index: number): Record<string, string> =>
      (calls()[index]?.[1]?.headers ?? {}) as Record<string, string>,
    bodyAt: (index: number): string | undefined => {
      const body = calls()[index]?.[1]?.body;
      return typeof body === "string" ? body : undefined;
    },
    toolNames: async (): Promise<string[]> =>
      (await client.listTools()).tools.map((t) => t.name).toSorted(),
    call: async (name: string, args: Record<string, unknown> = {}) => {
      // A schema violation is rejected by the SDK at the protocol layer and
      // never reaches the tool body — which is the behaviour we want, so the
      // harness reports it as an error rather than failing to parse it.
      let res;
      try {
        res = await client.callTool({ name, arguments: args });
      } catch (err) {
        return { isToolError: true, rejected: true, error: String(err) } as Record<string, any>;
      }
      const text = (res.content as { type: string; text: string }[])[0]?.text ?? "{}";
      try {
        return { ...JSON.parse(text), isToolError: res.isError === true } as Record<string, any>;
      } catch {
        return { isToolError: res.isError === true, error: text } as Record<string, any>;
      }
    },
  };
};
