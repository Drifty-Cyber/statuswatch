import { request as httpRequest, type IncomingMessage } from "node:http";
import { BlockList, connect as tcpConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { isIp } from "./ip-ranges";
import { BlockedTarget, type TargetGuard, type VettedTarget } from "./target-guard";

export type ProbeTarget = {
  type: "http" | "keyword" | "tcp";
  url: string | null;
  host: string | null;
  port: number | null;
  method: string;
  keyword: string | null;
  keyword_mode: string | null;
  expected_status_min: number;
  expected_status_max: number;
  timeout_seconds: number;
};

export type ProbeResult = {
  ok: boolean;
  responseTimeMs: number | null;
  statusCode: number | null;
  error: string | null;
};

export interface Prober {
  /** Never rejects. */
  probe(m: ProbeTarget): Promise<ProbeResult>;
}

type Options = {
  maxBodyBytes?: number;
  maxRedirects?: number;
  userAgent?: string;
  ca?: string;
};

/** A failure whose message is safe to show to the tenant. */
class ProbeFailure extends Error {}

type Run = { signal: AbortSignal; sockets: Socket[]; started: number };

const up = (responseTimeMs: number, statusCode: number | null = null): ProbeResult => ({
  ok: true,
  responseTimeMs,
  statusCode,
  error: null,
});

const down = (error: string, responseTimeMs: number | null = null, statusCode: number | null = null): ProbeResult => ({
  ok: false,
  responseTimeMs,
  statusCode,
  error: error.slice(0, 255),
});

const elapsed = (started: number) => Math.round(performance.now() - started);

export class NetworkProber implements Prober {
  private readonly maxBodyBytes: number;
  private readonly maxRedirects: number;
  private readonly userAgent: string;
  private readonly ca: string | undefined;

  constructor(
    private readonly guard: TargetGuard,
    opts: Options = {},
  ) {
    this.maxBodyBytes = opts.maxBodyBytes ?? 1024 * 1024;
    this.maxRedirects = opts.maxRedirects ?? 5;
    this.userAgent = opts.userAgent ?? "Statuswatch/1.0 (+uptime monitor)";
    this.ca = opts.ca;
  }

  async probe(m: ProbeTarget): Promise<ProbeResult> {
    // One deadline for DNS, every hop and the body, so slow servers cannot stretch a check.
    const seconds = Number.isFinite(m.timeout_seconds) && m.timeout_seconds > 0 ? Math.min(m.timeout_seconds, 300) : 10;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), seconds * 1000);
    const run: Run = { signal: abort.signal, sockets: [], started: performance.now() };

    try {
      return m.type === "tcp" ? await this.probeTcp(m, run) : await this.probeHttp(m, run);
    } catch (error) {
      if (error instanceof BlockedTarget) return down(`Blocked: ${error.message}`);
      // Unknown errors may carry internal details, so they are never passed through.
      return down(error instanceof ProbeFailure ? error.message : "Connection failed", elapsed(run.started));
    } finally {
      clearTimeout(timer);
      for (const socket of run.sockets) socket.destroy();
    }
  }

  private async probeTcp(m: ProbeTarget, run: Run): Promise<ProbeResult> {
    const target = await deadline(this.guard.vetHostPort(m.host ?? "", m.port ?? 0), run.signal);
    const started = performance.now();

    try {
      await deadline(this.open(target, run, false), run.signal, "ETIMEDOUT");
    } catch (error) {
      const reasons: Record<string, string> = {
        ECONNREFUSED: "Connection refused",
        ETIMEDOUT: "Connection timed out",
        ENETUNREACH: "Network is unreachable",
        EHOSTUNREACH: "No route to host",
      };
      const code = error instanceof ProbeFailure ? error.message : ((error as NodeJS.ErrnoException).code ?? "");
      return down(`TCP connect failed: ${reasons[code] ?? "Connection failed"}`, elapsed(started));
    }

    return up(elapsed(started));
  }

  private async probeHttp(m: ProbeTarget, run: Run): Promise<ProbeResult> {
    let url = m.url ?? "";

    for (let hop = 0; hop <= this.maxRedirects; hop++) {
      // Every hop is vetted again, so a redirect cannot reach an internal target.
      const target = await deadline(this.guard.vetUrl(url), run.signal);
      // The deadline may have passed while resolving: send nothing after it.
      if (run.signal.aborted) throw new ProbeFailure("Timed out");

      const response = await deadline(this.request(m, target, run), run.signal);
      const status = response.statusCode ?? 0;
      const location = response.headers.location;

      if (status >= 300 && status < 400 && location) {
        response.destroy();
        url = nextUrl(url, location);
        continue;
      }

      const ms = elapsed(run.started);

      if (status < m.expected_status_min || status > m.expected_status_max) {
        return down(`Unexpected status ${status}`, ms, status);
      }

      if (m.type === "keyword") {
        const body = await deadline(this.readBody(response), run.signal);
        const found = body.includes(Buffer.from(m.keyword ?? ""));
        const wanted = m.keyword_mode !== "absent";

        if (found !== wanted) {
          return down(wanted ? "Keyword not found" : "Keyword found but should be absent", ms, status);
        }
      }

      return up(ms, status);
    }

    return down("Too many redirects", elapsed(run.started));
  }

  /** Connects to the vetted address only. The host name is used for SNI and Host, never for DNS. */
  private open(target: VettedTarget, run: Run, secure: boolean): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const address = { host: target.ip, port: target.port };
      let connected = false;

      const socket: Socket = secure
        ? tlsConnect({
            ...address,
            // Explicit so NODE_TLS_REJECT_UNAUTHORIZED cannot switch verification off.
            rejectUnauthorized: true,
            ...(isIp(target.host) ? {} : { servername: target.host }),
            // Node checks the certificate against servername, or against the IP literal.
            ...(this.ca === undefined ? {} : { ca: this.ca }),
          })
        : tcpConnect(address);
      run.sockets.push(socket);

      socket.on("error", (error: NodeJS.ErrnoException) => {
        if (!secure) reject(error);
        else if (connected) reject(new ProbeFailure("TLS error"));
        else reject(new ProbeFailure(error.code === "ECONNREFUSED" ? "Connection refused" : "Connection failed"));
      });
      socket.on("close", () => reject(new ProbeFailure("Connection failed")));
      socket.once("connect", () => {
        connected = true;
        // Checked before any byte of the request is written.
        if (!sameAddress(target.ip, socket.remoteAddress)) {
          socket.destroy();
          reject(new ProbeFailure("Connection failed"));
        } else if (!secure) {
          resolve(socket);
        }
      });
      if (secure) socket.once("secureConnect", () => resolve(socket));
    });
  }

  private async request(m: ProbeTarget, target: VettedTarget, run: Run): Promise<IncomingMessage> {
    const method = m.type === "keyword" ? "GET" : (m.method || "GET").toUpperCase();
    if (method === "CONNECT") throw new ProbeFailure("Connection failed");

    let socket: Socket;
    try {
      socket = await this.open(target, run, target.scheme === "https");
    } catch (error) {
      if (error instanceof ProbeFailure) throw error;
      const refused = (error as NodeJS.ErrnoException).code === "ECONNREFUSED";
      throw new ProbeFailure(refused ? "Connection refused" : "Connection failed");
    }

    const url = new URL(target.url ?? "");
    const hostName = target.host.includes(":") ? `[${target.host}]` : target.host;
    const defaultPort = target.scheme === "https" ? 443 : 80;

    return new Promise((resolve, reject) => {
      // A socket per hop and no agent: nothing is pooled, reused or proxied.
      const request = httpRequest({
        createConnection: () => socket,
        method,
        path: url.pathname + url.search,
        setHost: false,
        headers: {
          host: target.port === defaultPort ? hostName : `${hostName}:${target.port}`,
          "user-agent": this.userAgent,
          "accept-encoding": "identity",
          connection: "close",
        },
      });
      const fail = () => reject(new ProbeFailure("Connection failed"));
      request.on("error", fail);
      request.on("close", fail);
      request.on("response", (response) => {
        response.on("error", () => {});
        resolve(response);
      });
      request.end();
    });
  }

  /** Reads at most maxBodyBytes, then drops the connection. */
  private readBody(response: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const done = () => resolve(Buffer.concat(chunks).subarray(0, this.maxBodyBytes));
      const fail = () => reject(new ProbeFailure("Connection failed"));

      response.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= this.maxBodyBytes) {
          done();
          response.destroy();
        }
      });
      response.on("end", done);
      response.on("error", fail);
      response.on("close", fail);
    });
  }
}

function deadline<T>(work: Promise<T>, signal: AbortSignal, reason = "Timed out"): Promise<T> {
  return new Promise((resolve, reject) => {
    const expire = () => reject(new ProbeFailure(reason));
    if (signal.aborted) expire();
    else signal.addEventListener("abort", expire, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", expire));
  });
}

function sameAddress(expected: string, actual: string | undefined): boolean {
  if (!actual || isIP(actual) !== isIP(expected)) return false;
  const family = isIP(expected) === 4 ? "ipv4" : "ipv6";
  const list = new BlockList();
  list.addAddress(expected, family);
  return list.check(actual, family);
}

function nextUrl(current: string, location: string): string {
  // Parsers disagree on backslashes and whitespace, so such a redirect is refused outright.
  if (/[\x00-\x20\x7f\\]/.test(location)) {
    throw new BlockedTarget("The URL contains characters that are not allowed.");
  }
  // Absolute targets go to the guard untouched, so it sees the raw host.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(location)) return location;
  if (location.startsWith("//")) return current.slice(0, current.indexOf(":") + 1) + location;

  try {
    return new URL(location, current).href;
  } catch {
    throw new BlockedTarget("The URL is not valid.");
  }
}
