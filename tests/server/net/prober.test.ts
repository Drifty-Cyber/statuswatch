import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type RequestListener, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createServer as createTcpServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { NetworkProber, type ProbeTarget } from "../../../src/server/net/prober";
import { TargetGuard, type Resolver, type VettedTarget } from "../../../src/server/net/target-guard";

/* Every connection stays on 127.0.0.1: resolvers are fake and nothing external is contacted. */

/** OpenSSL from PATH or from Git for Windows; used to make a throwaway certificate, so no key is committed. */
function findOpenssl(): string | null {
  const git = ["usr", "mingw64"].map((dir) => `C:/Program Files/Git/${dir}/bin/openssl.exe`);
  return ["openssl", ...git].find((path) => spawnSync(path, ["version"]).status === 0) ?? null;
}

const openssl = findOpenssl();

function selfSigned(): { cert: string; key: string } {
  if (!openssl) throw new Error("openssl is required for the TLS tests.");
  const dir = mkdtempSync(join(tmpdir(), "statuswatch-tls-"));
  try {
    const key = join(dir, "key.pem");
    const cert = join(dir, "cert.pem");
    const made = spawnSync(openssl, [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
      "-subj", "/CN=app.example.com", "-addext", "subjectAltName=DNS:app.example.com", "-keyout", key, "-out", cert,
    ], { encoding: "utf8" });
    if (made.status !== 0) throw new Error(`openssl failed: ${made.stderr}`);
    return { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const servers: NetServer[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    (server as Server).closeAllConnections?.();
    server.close();
  }
});

async function listen(server: NetServer): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** A raw server. The prober may hang up with data unread, which resets the server's side of the connection. */
const rawServer = (handler: (socket: Socket) => void) =>
  createTcpServer((socket) => {
    socket.on("error", () => {});
    handler(socket);
  });

type Seen = { method?: string; url?: string; headers: IncomingHttpHeaders };

async function web(handler: RequestListener): Promise<{ port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const port = await listen(
    createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, headers: req.headers });
      handler(req, res);
    }),
  );
  return { port, seen };
}

function fakeResolver(map: Record<string, string[]>) {
  const calls: string[] = [];
  const resolve: Resolver = async (host) => {
    calls.push(host);
    return map[host] ?? [];
  };
  return { calls, map, resolve };
}

/** Strict guard, except that the named test hosts may live on loopback. */
class LoopbackGuard extends TargetGuard {
  private readonly permissive: TargetGuard;

  constructor(resolver: Resolver) {
    super(resolver);
    this.permissive = new TargetGuard(resolver, true);
  }

  override vetUrl(url: string): Promise<VettedTarget> {
    return /^https?:\/\/(app|other)\.example\.com[:/]/.test(url) ? this.permissive.vetUrl(url) : super.vetUrl(url);
  }
}

const local = () => fakeResolver({ "app.example.com": ["127.0.0.1"], "other.example.com": ["127.0.0.1"] });
const prober = (resolver = local()) => new NetworkProber(new LoopbackGuard(resolver.resolve));

const monitor = (attrs: Partial<ProbeTarget>): ProbeTarget => ({
  type: "http",
  url: null,
  host: null,
  port: null,
  method: "GET",
  keyword: null,
  keyword_mode: null,
  expected_status_min: 200,
  expected_status_max: 299,
  timeout_seconds: 5,
  ...attrs,
});

const reply = (status: number, body = "", headers: Record<string, string> = {}): RequestListener => (_req, res) => {
  res.writeHead(status, headers).end(body);
};

const at = (port: number, path = "/", host = "app.example.com") => `http://${host}:${port}${path}`;

describe("NetworkProber over HTTP", () => {
  it("reports up with status and response time", async () => {
    const { port } = await web(reply(200, "ok"));
    const result = await prober().probe(monitor({ url: at(port, "/health") }));

    expect(result).toMatchObject({ ok: true, statusCode: 200, error: null });
    expect(Number.isInteger(result.responseTimeMs)).toBe(true);
  });

  it("pins the connection to the vetted IP and keeps the host name", async () => {
    const { port, seen } = await web(reply(200));
    const resolver = local();
    const guard = new TargetGuard(resolver.resolve, true);

    const result = await new NetworkProber(guard).probe(monitor({ url: at(port, "/a?b=1"), method: "head" }));

    expect(result.ok).toBe(true);
    expect(resolver.calls).toEqual(["app.example.com"]);
    expect(seen[0]).toMatchObject({ method: "HEAD", url: "/a?b=1" });
    expect(seen[0].headers).toMatchObject({
      host: `app.example.com:${port}`,
      "user-agent": "Statuswatch/1.0 (+uptime monitor)",
      "accept-encoding": "identity",
    });
  });

  it("reports down on an unexpected status", async () => {
    const { port } = await web(reply(503, "boom"));
    const result = await prober().probe(monitor({ url: at(port) }));

    expect(result).toMatchObject({ ok: false, statusCode: 503, error: "Unexpected status 503" });
  });

  it("honours a custom expected status range", async () => {
    const { port } = await web(reply(401));
    const result = await prober().probe(
      monitor({ url: at(port), expected_status_min: 401, expected_status_max: 401 }),
    );

    expect(result.ok).toBe(true);
  });

  it("checks keywords that must be present or absent", async () => {
    const { port } = await web(reply(200, "<h1>All systems operational</h1>"));
    const check = (keyword: string, keyword_mode: string) =>
      prober().probe(monitor({ type: "keyword", url: at(port), keyword, keyword_mode }));

    expect((await check("operational", "present")).ok).toBe(true);
    expect((await check("Maintenance", "present")).error).toBe("Keyword not found");
    expect((await check("error", "absent")).ok).toBe(true);
    expect((await check("operational", "absent")).error).toBe("Keyword found but should be absent");
  });

  it("follows redirects to public hosts, resolving once per hop", async () => {
    const { port, seen } = await web((req, res) => {
      if (req.url === "/old") res.writeHead(301, { location: at(port, "/mid", "other.example.com") }).end();
      else if (req.url === "/mid") res.writeHead(302, { location: "new" }).end();
      else res.end("fine");
    });
    const resolver = local();

    const result = await prober(resolver).probe(monitor({ url: at(port, "/old") }));

    expect(result.ok).toBe(true);
    expect(seen.map((s) => s.url)).toEqual(["/old", "/mid", "/new"]);
    expect(resolver.calls).toEqual(["app.example.com", "other.example.com", "other.example.com"]);
  });

  it.each([
    "http://169.254.169.254/latest/meta-data/iam",
    "//169.254.169.254/latest/meta-data/",
    "http://2852039166/",
    "http://127.0.0.1/",
    "http:\\\\127.0.0.1\\",
    "file:///etc/passwd",
    "http://[",
    "//[",
  ])("refuses a redirect to %s without sending it", async (location) => {
    const { port, seen } = await web(reply(302, "", { location }));
    const resolver = local();

    const result = await prober(resolver).probe(monitor({ url: at(port, "/go") }));

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^Blocked: /);
    expect(seen).toHaveLength(1);
    expect(resolver.calls).toEqual(["app.example.com"]);
  });

  it("stops after too many redirects", async () => {
    const { port, seen } = await web(reply(302, "", { location: "/loop" }));

    expect((await prober().probe(monitor({ url: at(port, "/loop") }))).error).toBe("Too many redirects");
    expect(seen).toHaveLength(6);
  });

  it("re-resolves at check time and blocks a host that now points inside (DNS rebinding)", async () => {
    const resolver = fakeResolver({ "app.example.com": ["93.184.215.14"] });
    const guard = new TargetGuard(resolver.resolve);
    await guard.vetUrl("https://app.example.com/");

    resolver.map["app.example.com"] = ["169.254.169.254"];
    const result = await new NetworkProber(guard).probe(monitor({ url: "https://app.example.com/" }));

    expect(result.ok).toBe(false);
    expect(result.error).toContain("blocked address");
  });

  it("applies one deadline to a body that trickles", async () => {
    const { port } = await web((_req, res) => {
      res.writeHead(200);
      const drip = setInterval(() => res.write("."), 100);
      res.on("close", () => clearInterval(drip));
    });
    const started = Date.now();

    const result = await prober().probe(
      monitor({ type: "keyword", url: at(port), keyword: "never", timeout_seconds: 1 }),
    );

    expect(result.error).toBe("Timed out");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("applies the deadline to DNS", async () => {
    const guard = new TargetGuard(() => new Promise<string[]>(() => {}));
    const result = await new NetworkProber(guard).probe(
      monitor({ url: "http://app.example.com/", timeout_seconds: 0.2 }),
    );

    expect(result.error).toBe("Timed out");
  });

  it("shares the deadline between redirect hops", async () => {
    const { port } = await web((req, res) => {
      const next = Number(req.url?.slice(1)) + 1;
      setTimeout(() => res.writeHead(302, { location: `/${next}` }).end(), 400);
    });

    const result = await prober().probe(monitor({ url: at(port, "/0"), timeout_seconds: 1 }));

    expect(result.error).toBe("Timed out");
  });

  it("stops reading an oversized body at the cap", async () => {
    let closed = false;
    const { port } = await web((_req, res) => {
      res.writeHead(200);
      res.write("a".repeat(1024 * 1024));
      res.write("needle");
      // Never ended: only the cap can finish this probe in time.
      res.on("close", () => (closed = true));
    });

    const result = await prober().probe(monitor({ type: "keyword", url: at(port), keyword: "needle" }));

    expect(result.error).toBe("Keyword not found");
    await expect.poll(() => closed).toBe(true);
  });

  it("drops the connection after the headers of a plain http check", async () => {
    let closed = false;
    const { port } = await web((_req, res) => {
      res.writeHead(200);
      res.write("start");
      res.on("close", () => (closed = true));
    });

    expect((await prober().probe(monitor({ url: at(port) }))).ok).toBe(true);
    await expect.poll(() => closed).toBe(true);
  });

  it("reports a refused connection and a broken response", async () => {
    const gone = createTcpServer();
    const port = await listen(gone);
    await new Promise((resolve) => gone.close(resolve));
    expect((await prober().probe(monitor({ url: at(port) }))).error).toBe("Connection refused");

    const junk = await listen(rawServer((socket) => socket.end("junk\r\n\r\n")));
    expect((await prober().probe(monitor({ url: at(junk) }))).error).toBe("Connection failed");

    const silent = await listen(rawServer((socket) => socket.end()));
    expect((await prober().probe(monitor({ url: at(silent) }))).error).toBe("Connection failed");
  }, 15_000);

  // An unhandled socket error would end the whole process. Vitest fails the run on one.
  it.each<[string, (socket: Socket) => void]>([
    ["on connect", (socket) => socket.resetAndDestroy()],
    ["on the request", (socket) => socket.once("data", () => socket.resetAndDestroy())],
    ["in the body", (socket) => socket.once("data", () => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 999\r\n\r\npart");
      setTimeout(() => socket.resetAndDestroy(), 20);
    })],
  ])("survives a connection reset %s", async (_when, handler) => {
    const port = await listen(rawServer(handler));
    const keyword = { type: "keyword", keyword: "all good", keyword_mode: "present" } as const;

    expect(await prober().probe(monitor({ ...keyword, url: at(port) }))).toMatchObject({ ok: false, error: "Connection failed" });
    expect((await prober().probe(monitor({ ...keyword, url: at(port).replace("http:", "https:") }))).ok).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50)); // A late error must not escape either.
  });

  it("never rejects and never leaks unknown error details", async () => {
    const guard = new TargetGuard(async () => {
      throw new Error("internal resolver detail");
    });
    const result = await new NetworkProber(guard).probe(monitor({ url: "http://app.example.com/" }));

    expect(result).toMatchObject({ ok: false, error: "Connection failed" });
  });
});

describe.skipIf(!openssl && !process.env.CI)("NetworkProber over TLS", () => {
  let pair: { cert: string; key: string };
  beforeAll(() => {
    pair = selfSigned();
  });

  const secure = async () => {
    const names: (string | false | null)[] = [];
    const port = await listen(
      createTlsServer(pair, (req, res) => {
        names.push((req.socket as unknown as { servername: string | false | null }).servername);
        res.end("ok");
      }),
    );
    return { port, names };
  };
  const trusted = () => new NetworkProber(new LoopbackGuard(local().resolve), { ca: pair.cert });

  it("rejects an untrusted certificate", async () => {
    const { port, names } = await secure();
    const result = await prober().probe(monitor({ url: `https://app.example.com:${port}/` }));

    expect(result).toMatchObject({ ok: false, error: "TLS error" });
    expect(names).toHaveLength(0);
  });

  it("verifies against the original host name and sends it as SNI", async () => {
    const { port, names } = await secure();

    expect((await trusted().probe(monitor({ url: `https://app.example.com:${port}/` }))).ok).toBe(true);
    expect(names).toEqual(["app.example.com"]);
  });

  it("rejects a trusted certificate for another name", async () => {
    const { port } = await secure();
    const result = await trusted().probe(monitor({ url: `https://other.example.com:${port}/` }));

    expect(result.error).toBe("TLS error");
  });
});

describe("NetworkProber over TCP", () => {
  it("connects to a TCP port and reports it closed afterwards", async () => {
    const server = rawServer(() => {});
    const port = await listen(server);
    const p = new NetworkProber(new TargetGuard(local().resolve, true));
    const tcp = monitor({ type: "tcp", host: "127.0.0.1", port });

    expect((await p.probe(tcp)).ok).toBe(true);
    await new Promise((resolve) => server.close(resolve));
    const down = await p.probe(tcp);
    expect(down.ok).toBe(false);
    expect(down.error).toMatch(/^TCP connect failed: /);
  }, 15_000);

  it("blocks TCP checks to loopback by default", async () => {
    const result = await new NetworkProber(new TargetGuard(local().resolve)).probe(
      monitor({ type: "tcp", host: "127.0.0.1", port: 8443 }),
    );

    expect(result.error).toMatch(/^Blocked: /);
  });
});
