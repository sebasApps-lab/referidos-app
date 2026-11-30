export const ADMIN_TOKEN = "fixture-admin-access-token";

type Handler = (request: Request) => Response | Promise<Response>;
type ClientOptions = { global?: { fetch?: typeof fetch } };
type Transport = (request: Request) => Response | Promise<Response>;
type QueryResult = { data?: unknown; error?: unknown; status?: unknown };

export type FixtureOptions = {
  role?: string;
  profileMissing?: boolean;
  transport?: Transport;
  overrideResult?: QueryResult;
  overrideHeadUrl?: string;
  requestInput?: boolean;
};

export function makeFixture(options: FixtureOptions) {
  return {
    options,
    handler: undefined as Handler | undefined,
    clients: [] as { url: string; key: string }[],
    authTokens: [] as string[],
    profiles: [] as string[],
    reads: [] as { table: string; columns: string; head: boolean; limit?: number; signal?: AbortSignal }[],
    rpcCalls: [] as string[],
    requests: [] as { request: Request; cache?: RequestCache }[],
  };
}

let active: ReturnType<typeof makeFixture> | undefined;

function getFixture() {
  if (!active) throw new Error("An offline Edge fixture is required");
  return active;
}

export function installFixture(fixture: ReturnType<typeof makeFixture>) {
  active = fixture;
}

export function serve(handler: Handler) {
  getFixture().handler = handler;
}

export function corsHeaders() {
  return {};
}

export function jsonResponse(body: unknown, status: number, headers: HeadersInit) {
  return Response.json(body, { status, headers });
}

export function requireAuthUser(token: string) {
  getFixture().authTokens.push(token);
  return Promise.resolve(
    token === ADMIN_TOKEN ? { user: { id: "fixture-user-id" }, error: null } : { user: null, error: "unauthorized" },
  );
}

export function getUsuarioByAuthId(userId: string) {
  const fixture = getFixture();
  fixture.profiles.push(userId);
  return Promise.resolve(
    fixture.options.profileMissing
      ? { usuario: null, error: "profile_not_found" }
      : { usuario: { role: fixture.options.role ?? "admin" }, error: null },
  );
}

export async function captureTransport(input: string | URL | Request, init?: RequestInit) {
  const fixture = getFixture();
  const request = new Request(input, init);
  fixture.requests.push({ request: request.clone(), cache: init?.cache });
  const transport = fixture.options.transport;
  if (transport) return await transport(request);
  return request.method === "HEAD" ? new Response(null, { status: 200 }) : Response.json([]);
}

export function createClient(url: string, key: string, options: ClientOptions = {}) {
  const fixture = getFixture();
  new URL(url);
  fixture.clients.push({ url, key });
  const fetchImpl = options.global?.fetch ?? globalThis.fetch;

  async function query(path: URL, method: string, signal?: AbortSignal, body?: unknown): Promise<QueryResult> {
    const target = method === "HEAD" && fixture.options.overrideHeadUrl
      ? new URL(fixture.options.overrideHeadUrl)
      : path;
    const settings: RequestInit = {
      method,
      signal,
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    const transportOptions: RequestInit = { redirect: "follow", cache: "default" };
    const response = fixture.options.requestInput
      ? await fetchImpl(new Request(target, settings), transportOptions)
      : await fetchImpl(target, { ...settings, ...transportOptions });
    if (fixture.options.overrideResult) return fixture.options.overrideResult;
    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: "Fixture upstream error" }));
      return { data: null, error, status: response.status };
    }
    return { data: method === "HEAD" ? null : await response.json(), error: null, status: response.status };
  }

  return {
    from(table: string) {
      return {
        select(columns: string, selectOptions: { head?: boolean } = {}) {
          const read: typeof fixture.reads[number] = { table, columns, head: selectOptions.head === true };
          fixture.reads.push(read);
          const path = new URL(`/rest/v1/${table}`, url);
          path.searchParams.set("select", columns);
          const builder = {
            limit(count: number) {
              read.limit = count;
              path.searchParams.set("limit", String(count));
              return builder;
            },
            abortSignal(signal: AbortSignal) {
              read.signal = signal;
              return builder;
            },
            then(resolve: (value: QueryResult) => unknown, reject: (error: unknown) => unknown) {
              return query(path, read.head ? "HEAD" : "GET", read.signal).then(resolve, reject);
            },
          };
          return builder;
        },
      };
    },
    rpc(fn: string, args: unknown) {
      fixture.rpcCalls.push(fn);
      return query(new URL(`/rest/v1/rpc/${fn}`, url), "POST", undefined, args);
    },
  };
}
