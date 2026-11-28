import { useEffect, useReducer, useRef, useState } from "react";
import { reduce, emptyProjection } from "../../shared/reduce";
import type { Projection, LiveStatus, StreamMessage, LedgerEntry } from "../../shared/types";

const KEY = "wishbone.token";

export function readToken(): string | null {
  const m = location.hash.match(/token=([\w-]+)/);
  if (m) {
    try {
      localStorage.setItem(KEY, m[1]);
    } catch {
      /* private mode */
    }
    history.replaceState(null, "", location.pathname + location.search);
    return m[1];
  }
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function saveToken(t: string | null) {
  try {
    if (t) localStorage.setItem(KEY, t);
    else localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function makeApi(token: string) {
  return async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await fetch(path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new ApiError(r.status, j.error ?? `request failed (${r.status})`);
    return j as T;
  };
}
export type Api = ReturnType<typeof makeApi>;

interface S {
  projection: Projection;
  live?: LiveStatus;
  recent: LedgerEntry[];
}
type A = { t: "hello"; p: Projection; live: LiveStatus } | { t: "entry"; e: LedgerEntry } | { t: "live"; live: LiveStatus };

function reducer(s: S, a: A): S {
  switch (a.t) {
    case "hello":
      return { projection: a.p, live: a.live, recent: s.recent };
    case "entry":
      if (a.e.seq <= s.projection.headSeq) return s;
      return { ...s, projection: reduce(s.projection, a.e), recent: [...s.recent, a.e].slice(-400) };
    case "live":
      return { ...s, live: a.live };
  }
}

export type Conn = "connecting" | "live" | "offline" | "unauthorized";

/** Live state: the same reducer as the server, fed by the server's ledger stream. */
export function useWishbone(token: string | null) {
  const [s, dispatch] = useReducer(reducer, { projection: emptyProjection(), recent: [] });
  const [conn, setConn] = useState<Conn>("connecting");
  const outputs = useRef(new Map<string, string>());
  const [outputTick, setOutputTick] = useState(0);

  useEffect(() => {
    if (!token) return;
    let stop = false;
    let ctrl: AbortController | null = null;
    let pending = false;
    const flush = () => {
      pending = false;
      setOutputTick((n) => n + 1);
    };
    async function loop(delay = 0) {
      if (stop) return;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      ctrl = new AbortController();
      try {
        const res = await fetch("/api/stream", { headers: { authorization: `Bearer ${token}` }, signal: ctrl.signal });
        if (res.status === 401) return setConn("unauthorized");
        if (!res.ok || !res.body) throw new Error(String(res.status));
        setConn("live");
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const line = frame.split("\n").find((l) => l.startsWith("data: "));
            if (!line) continue;
            const m = JSON.parse(line.slice(6)) as StreamMessage;
            if (m.type === "hello") dispatch({ t: "hello", p: m.hello.projection, live: m.hello.live });
            else if (m.type === "entry") dispatch({ t: "entry", e: m.entry });
            else if (m.type === "live") dispatch({ t: "live", live: m.live });
            else if (m.type === "output") {
              const prev = outputs.current.get(m.timelineId) ?? "";
              outputs.current.set(m.timelineId, (prev + m.chunk).slice(-20000));
              if (!pending) {
                pending = true;
                requestAnimationFrame(flush);
              }
            }
          }
        }
        throw new Error("stream ended");
      } catch {
        if (stop) return;
        setConn("offline");
        loop(Math.min(8000, delay ? delay * 2 : 1000));
      }
    }
    loop();
    return () => {
      stop = true;
      ctrl?.abort();
    };
  }, [token]);

  return { ...s, conn, outputs: outputs.current, outputTick };
}

export function ago(iso?: string): string {
  if (!iso) return "";
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

export const short = (h?: string, n = 10) => (h ? h.slice(0, n) : "");
