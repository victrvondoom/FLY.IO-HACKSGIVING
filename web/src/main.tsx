import "./styles.css";
import { StrictMode, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { readToken, saveToken, makeApi, useWishbone, ago, short, type Api } from "./store";
import type { Projection, Wish, Timeline, LiveStatus, Alternative } from "../../shared/types";

type View = { name: "hearth" } | { name: "wish"; id: string } | { name: "board" } | { name: "ledger" } | { name: "machine" };

function Gate({ onToken }: { onToken: (t: string) => void }) {
  const [t, setT] = useState("");
  return (
    <div className="gate">
      <form className="gate-card" onSubmit={(e) => (e.preventDefault(), t.trim() && onToken(t.trim()))}>
        <h1 className="page-title">Wishbone</h1>
        <p className="muted">Paste the owner token printed in the Wishbone service log (<code>/.sprite/logs/services/wishbone.log</code>).</p>
        <input type="password" value={t} onChange={(e) => setT(e.target.value)} placeholder="wb_…" aria-label="Owner token" />
        <button className="btn primary" type="submit">Open Wishbone</button>
      </form>
    </div>
  );
}

function App() {
  const [token, setToken] = useState(readToken());
  const { projection: p, live, recent, conn, outputs, outputTick } = useWishbone(token);
  const [view, setView] = useState<View>({ name: "hearth" });
  const api = useMemo(() => (token ? makeApi(token) : null), [token]);
  if (!token || conn === "unauthorized") return <Gate onToken={(t) => (saveToken(t), setToken(t))} />;
  const openQ = Object.values(p.questions).filter((q) => q.status === "open").length;
  const waiting = Object.values(p.wishes).filter((w) => w.status === "awaiting_choice").length;
  const nav: [View["name"], string, number][] = [["hearth", "Wishes", waiting], ["board", "Board", openQ], ["ledger", "Ledger", 0], ["machine", "Machine", 0]];
  return (
    <div className="shell">
      <aside className="rail">
        <a className="brand" href="#" onClick={(e) => (e.preventDefault(), setView({ name: "hearth" }))}>
          <img src="/wishbone.svg" width={34} height={34} alt="" />
          <span className="brand-name">Wishbone</span>
        </a>
        <nav className="nav">
          {nav.map(([n, label, c]) => (
            <button key={n} aria-current={view.name === n || (n === "hearth" && view.name === "wish") ? "page" : undefined} onClick={() => setView({ name: n } as View)}>
              {label} {c > 0 && <span className="count">{c}</span>}
            </button>
          ))}
        </nav>
        <div className="rail-foot">
          <span><i className={`dot ${conn === "live" ? "live" : "warn"}`} />{conn === "live" ? "Live" : "Reconnecting…"}</span>
          {live && <span><i className={`dot ${live.llm.available ? "live" : "bad"}`} />{live.llm.available ? live.llm.model : "No model connected"}</span>}
          {live && <span><i className={`dot ${live.chain.ok ? "live" : "bad"}`} />Ledger {live.chain.ok ? "intact" : "broken"}, {p.headSeq + 1} events</span>}
        </div>
      </aside>
      <main>
        {view.name === "hearth" && api && <Hearth p={p} live={live} api={api} open={(id) => setView({ name: "wish", id })} />}
        {view.name === "wish" && api && p.wishes[view.id] && <WishView p={p} w={p.wishes[view.id]} api={api} outputs={outputs} tick={outputTick} />}
        {view.name === "board" && api && <BoardView p={p} api={api} />}
        {view.name === "ledger" && api && <LedgerView p={p} live={live} api={api} recent={recent} />}
        {view.name === "machine" && api && <Machine p={p} live={live} api={api} token={token} />}
      </main>
    </div>
  );
}

function Hearth({ p, live, api, open }: { p: Projection; live?: LiveStatus; api: Api; open: (id: string) => void }) {
  const canAuto = !!live?.llm.available;
  const [mode, setMode] = useState<"auto" | "explicit">("explicit");
  useEffect(() => setMode(canAuto ? "auto" : "explicit"), [canAuto]);
  const [goal, setGoal] = useState("");
  const [alts, setAlts] = useState<Alternative[]>([{ label: "First idea", commands: [] }, { label: "Second idea", commands: [] }]);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const wishes = Object.values(p.wishes).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  async function submit() {
    setErr("");
    setBusy(true);
    try {
      const r = await api<{ wishId: string }>("POST", "/api/wishes", { goal, mode, alternatives: mode === "explicit" ? alts : [] });
      setGoal("");
      open(r.wishId);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h1 className="page-title">Make a wish. Keep the best future.</h1>
      <p className="lede">Each agent tries a different approach in its own copy of your workspace. Nothing touches your real files until you keep one future, and Wishbone proves what it applied.</p>
      <div className="hearth">
        <section className="composer">
          <textarea className="wishline" value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="I wish my tests passed…" aria-label="Your wish" />
          {!!live?.suggestions.length && (
            <div className="chips">{live.suggestions.map((s) => <button key={s} className="chip" onClick={() => setGoal(s)}>{s}</button>)}</div>
          )}
          <div className="row spread">
            <div className="seg" role="group" aria-label="Who plans the futures">
              <button aria-pressed={mode === "auto"} disabled={!canAuto} onClick={() => setMode("auto")}>Agents plan</button>
              <button aria-pressed={mode === "explicit"} onClick={() => setMode("explicit")}>I write the alternatives</button>
            </div>
          </div>
          {!canAuto && <p className="note">Agents need a model. Connect Ollama Cloud under Sprites → Connectors and grant it to this Sprite. Until then, write the alternatives yourself.</p>}
          {mode === "explicit" && (
            <div style={{ display: "grid", gap: 10 }}>
              {alts.map((a, i) => (
                <div className="alt" key={i}>
                  <div className="alt-head">
                    <input type="text" value={a.label} aria-label="Alternative name" onChange={(e) => setAlts(alts.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
                    {alts.length > 1 && <button className="btn ghost small" onClick={() => setAlts(alts.filter((_, j) => j !== i))}>Remove</button>}
                  </div>
                  <textarea rows={3} placeholder="One shell command per line" value={a.commands.join("\n")} onChange={(e) => setAlts(alts.map((x, j) => (j === i ? { ...x, commands: e.target.value.split("\n") } : x)))} />
                </div>
              ))}
              {alts.length < 6 && <button className="btn ghost small" onClick={() => setAlts([...alts, { label: `Idea ${alts.length + 1}`, commands: [] }])}>Add an alternative</button>}
            </div>
          )}
          {err && <p className="error">{err}</p>}
          <div className="row"><button className="btn primary" disabled={busy || !goal.trim()} onClick={submit}>Fork the future</button></div>
        </section>
        <section>
          <h2 style={{ marginTop: 0 }}>Your wishes</h2>
          {wishes.length === 0 && <p className="empty">No wishes yet. The first one forks your workspace into parallel futures.</p>}
          <div className="wish-list">
            {wishes.map((w) => (
              <button key={w.id} className="wish-row" onClick={() => open(w.id)}>
                <span className="wish-goal">{w.goal}</span>
                <Status s={w.status} />
                <span className="wish-meta"><span>{w.timelines.length} futures</span><span>{ago(w.createdAt)}</span><span>{w.engine}</span></span>
              </button>
            ))}
          </div>
        </section>
      </div>
    </>
  );
}

const LABEL: Record<string, string> = { planning: "Agents planning", running: "Futures running", verifying: "Verifying", awaiting_choice: "Pick a future", committing: "Applying", fulfilled: "Kept", failed: "Failed", abandoned: "Abandoned" };
const Status = ({ s }: { s: string }) => <span className={`status ${["planning", "running", "verifying", "committing"].includes(s) ? "pulse" : ""}`} data-s={s}>{LABEL[s] ?? s}</span>;

function Fork({ tls, refs, kept }: { tls: Timeline[]; refs: React.MutableRefObject<(HTMLDivElement | null)[]>; kept?: string }) {
  const [ys, setYs] = useState<number[]>([]);
  const box = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const measure = () => setYs(refs.current.slice(0, tls.length).map((el) => (el ? el.offsetTop + 34 : 0)));
    requestAnimationFrame(measure);
    const ro = new ResizeObserver(measure);
    refs.current.forEach((el) => el && ro.observe(el));
    return () => ro.disconnect();
  }, [tls.length, refs]);
  if (!ys.length) return null;
  const mid = (Math.min(...ys) + Math.max(...ys)) / 2;
  const w = box.current?.clientWidth ?? 150;
  const color = (t: string) => `var(--t-${t})`;
  return (
    <>
      <svg ref={box} className="fork-svg" aria-hidden="true">
        {tls.map((t, i) => (
          <path key={t.id} className={`fork-path ${kept ? (t.id === kept ? "kept" : "dim") : ""}`} stroke={kept === t.id ? "var(--marigold)" : color(t.temperament)}
            d={`M 40 ${mid} C ${w * 0.6} ${mid}, ${w * 0.45} ${ys[i]}, ${w} ${ys[i]}`} style={{ animationDelay: `${i * 90}ms` }} />
        ))}
      </svg>
      <div className="now-node" style={{ top: mid }}><div className="knot" />now</div>
    </>
  );
}

function WishView({ p, w, api, outputs, tick }: { p: Projection; w: Wish; api: Api; outputs: Map<string, string>; tick: number }) {
  const tls = w.timelines.map((id) => p.timelines[id]).filter(Boolean);
  const order = w.ranking?.order ?? tls.map((t) => t.id);
  const sorted = [...tls].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const refs = useRef<(HTMLDivElement | null)[]>([]);
  const [approve, setApprove] = useState<Timeline | null>(null);
  const [err, setErr] = useState("");
  void tick;
  return (
    <>
      <header className="wish-head">
        <div className="row"><Status s={w.status} /><span className="faint">{w.engine}</span></div>
        <h1 className="goal">{w.goal}</h1>
        <div className="row faint" style={{ fontSize: 13 }}>Checks: {w.verify.length ? w.verify.map((v) => <code key={v}>{v}</code>) : "none detected"}</div>
      </header>
      {w.ranking && <div className={`verdict ${w.ranking.eligible.length ? "" : "none"}`}><p>{w.ranking.rationale}</p></div>}
      {w.commit && <div className="verdict"><p>Applied {w.commit.appliedFiles} file(s). Read-back {w.commit.readBack === "match" ? "matched every byte" : "did not match, so changes were reverted"}. Safety checkpoint <code>{w.commit.checkpointId}</code>.</p></div>}
      {w.error && <p className="note bad">{w.error}</p>}
      {err && <p className="error">{err}</p>}
      {tls.length === 0 && <p className="empty pulse">Agents are claiming approaches on the board…</p>}
      <div className="multiverse">
        <Fork tls={sorted} refs={refs} kept={w.chosen?.timelineId} />
        <div className="lanes">
          {sorted.map((t, i) => {
            const v = t.verification;
            const eligible = w.ranking?.eligible.includes(t.id);
            const out = outputs.get(t.id);
            return (
              <div key={t.id} ref={(el) => (refs.current[i] = el)} className={`lane ${t.status}`} data-t={t.temperament}>
                <div className="lane-top">
                  <span className="agent-name">{t.label}</span>
                  <span className="row">
                    {w.ranking && <span className="rank">{eligible ? `#${w.ranking.eligible.indexOf(t.id) + 1} · score ${w.ranking.scores[t.id]}` : "not eligible"}</span>}
                    <span className="status" data-s={t.status === "kept" ? "fulfilled" : v ? (v.passed ? "fulfilled" : "failed") : "running"}>{t.status === "kept" ? "Kept" : t.status === "discarded" ? "Discarded" : v ? (v.passed ? "Passed" : "Failed") : t.status === "failed" ? "Failed" : "Running"}</span>
                  </span>
                </div>
                <p className="approach">{t.approach}</p>
                {t.steps.length > 0 && <div className="steps">{t.steps.map((s) => <span key={s.idx} className={`step ${s.ok ? "" : "bad"}`} title={`${s.args}\n${s.summary}`}>{s.tool}</span>)}</div>}
                {out && !v && <pre className="term">{out.slice(-3000)}</pre>}
                {v && (
                  <div className="evidence">
                    {v.checks.map((c) => <span key={c.command} className={c.passed ? "ok" : "no"} title={c.outputTail}>{c.passed ? "✓" : "✗"} {c.command}</span>)}
                    <span>+{v.diff.linesAdded} / −{v.diff.linesRemoved} lines in {v.diff.added.length + v.diff.modified.length + v.diff.deleted.length} file(s)</span>
                    {Object.entries(v.metrics).map(([k, n]) => <span key={k}>{k} {n}</span>)}
                    {v.risk.flags.map((f) => <span key={f} className="no">{f}</span>)}
                  </div>
                )}
                {t.selfReport && <details><summary>What the agent says it did</summary><p className="muted">{t.selfReport}</p></details>}
                {w.status === "awaiting_choice" && eligible && <div><button className="btn primary small" onClick={() => setApprove(t)}>Review and keep this future</button></div>}
              </div>
            );
          })}
        </div>
      </div>
      {["planning", "running", "verifying"].includes(w.status) && <p style={{ marginTop: 24 }}><button className="btn danger small" onClick={() => api("POST", `/api/wishes/${w.id}/abandon`).catch((e) => setErr(e.message))}>Abandon wish</button></p>}
      {approve && <Approve t={approve} wishId={w.id} api={api} close={() => setApprove(null)} onErr={setErr} />}
    </>
  );
}

function Approve({ t, wishId, api, close, onErr }: { t: Timeline; wishId: string; api: Api; close: () => void; onErr: (s: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [diff, setDiff] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    ref.current?.showModal();
    api("GET", `/api/timelines/${t.id}/diff`).then(setDiff, (e) => onErr(e.message));
  }, [t.id]);
  const matches = diff && diff.diffHash === t.verification?.diffHash;
  return (
    <dialog ref={ref} onClose={close}>
      <div className="dlg">
        <header><h2 style={{ margin: 0 }}>Keep {t.label}'s future?</h2><p className="muted" style={{ margin: "6px 0 0" }}>These exact changes will be applied after a safety checkpoint, then read back byte for byte.</p></header>
        <div className="body">
          {!diff && <p className="empty pulse">Loading the change set…</p>}
          {diff?.files.map((f: any) => (
            <div className="diff-file" key={f.path}>
              <h4>{f.op} {f.path}</h4>
              <div className="diff">{f.lines.map((l: any, i: number) => <div key={i} className={l.op === "+" ? "add" : l.op === "-" ? "del" : l.op === "@" ? "gap" : ""}>{l.op === "@" ? "…" : `${l.op} ${l.text}`}</div>)}</div>
            </div>
          ))}
        </div>
        <footer>
          <span className="hash">approval hash {short(diff?.diffHash, 16)} {diff && (matches ? "matches what the verifier checked" : "does not match the verified change set")}</span>
          <span className="row">
            <button className="btn ghost" onClick={() => ref.current?.close()}>Cancel</button>
            <button className="btn primary" disabled={!matches || busy} onClick={async () => {
              setBusy(true);
              try { await api("POST", `/api/wishes/${wishId}/choose`, { timelineId: t.id, diffHash: diff.diffHash }); } catch (e) { onErr((e as Error).message); }
              ref.current?.close();
            }}>Keep this future</button>
          </span>
        </footer>
      </div>
    </dialog>
  );
}

function BoardView({ p, api }: { p: Projection; api: Api }) {
  const agents = Object.values(p.agents).filter((a) => a.status === "active").reverse();
  const claims = Object.values(p.claims).reverse();
  const overlaps = Object.values(p.overlaps).reverse();
  const questions = Object.values(p.questions).filter((q) => q.status === "open");
  const name = (id: string) => p.agents[id]?.name ?? id;
  return (
    <>
      <h1 className="page-title">The board</h1>
      <p className="lede">Agents declare what they are about to do. The board reports where two of them collide and holds the questions only you can answer. It never acts on its own.</p>
      {questions.map((q) => <QuestionCard key={q.id} q={q} who={name(q.agentId)} api={api} />)}
      <div className="cols">
        <section>
          <h2>Collisions</h2>
          {overlaps.length === 0 && <p className="empty">No collisions reported.</p>}
          {overlaps.slice(0, 30).map((o) => (
            <div key={o.id} className={`collision ${o.status}`}>
              <span>{name(o.agentIds[0])}</span><span className="vs">{o.status === "open" ? "!" : "✓"}</span><span>{name(o.agentIds[1])}</span>
              <span style={{ gridColumn: "1/-1" }}><span className="signal">{o.signal}</span> <span className="muted">{o.detail}{o.resolution ? `. ${o.resolution}` : ""}</span></span>
            </div>
          ))}
        </section>
        <section>
          <h2>Claims</h2>
          {claims.length === 0 && <p className="empty">Nothing claimed yet.</p>}
          <div className="list">{claims.slice(0, 30).map((c) => (
            <div className="item" key={c.id}><span className="who">{name(c.agentId)} <span className="faint">{c.status}{c.revision ? `, revised ${c.revision}×` : ""}</span></span><span className="muted">{c.objective}</span></div>
          ))}</div>
        </section>
        <section>
          <h2>Agents</h2>
          {agents.length === 0 && <p className="empty">No agents active.</p>}
          <div className="list">{agents.slice(0, 30).map((a) => (
            <div className="item" key={a.id}><span className="who">{a.name} <span className="faint">{a.role}{a.origin === "external" ? ", joined over MCP" : ""}</span></span><span className="fp">{a.id}</span></div>
          ))}</div>
        </section>
      </div>
    </>
  );
}

function QuestionCard({ q, who, api }: { q: Projection["questions"][string]; who: string; api: Api }) {
  const [a, setA] = useState("");
  const send = (x: string) => api("POST", `/api/questions/${q.id}/answer`, { answer: x });
  return (
    <div className="question">
      <strong>{who} asks: {q.text}</strong>
      {q.options.length > 0 && <div className="chips">{q.options.map((o) => <button key={o} className="chip" onClick={() => send(o)}>{o}</button>)}</div>}
      <div className="row"><input type="text" value={a} onChange={(e) => setA(e.target.value)} placeholder="Your answer" aria-label="Your answer" style={{ flex: 1 }} /><button className="btn small" disabled={!a.trim()} onClick={() => send(a)}>Answer</button></div>
    </div>
  );
}

function LedgerView({ p, live, api, recent }: { p: Projection; live?: LiveStatus; api: Api; recent: any[] }) {
  const [entries, setEntries] = useState<any[]>([]);
  const [report, setReport] = useState<any>(null);
  useEffect(() => { api("GET", `/api/ledger?after=${Math.max(-1, p.headSeq - 300)}&limit=300`).then((r) => setEntries(r.entries)); }, []);
  const all = [...entries, ...recent.filter((e) => !entries.some((x) => x.seq === e.seq))].sort((a, b) => b.seq - a.seq);
  return (
    <>
      <h1 className="page-title">Ledger</h1>
      <p className="lede">Every claim, step, verdict and choice is a signed entry chained to the one before it. Wishbone's state is rebuilt from this file after any crash or Sprite restore.</p>
      <div className="chain-head">
        <span><i className={`dot ${live?.chain.ok ? "live" : "bad"}`} />{p.headSeq + 1} entries, head <span className="hash">{short(p.headHash, 16)}</span></span>
        <button className="btn small" onClick={() => api("POST", "/api/ledger/verify").then(setReport)}>Verify every signature</button>
        {report && <span className={report.ok ? "" : "error"}>{report.ok ? `All ${report.entries} entries verified.` : report.errors.join("; ")}</span>}
      </div>
      {p.notices.length > 0 && <div className="note" style={{ marginBottom: 18 }}>{p.notices.at(-1)!.text}</div>}
      <div className="entries">{all.map((e) => (
        <div className="entry" key={e.seq}>
          <span className="seq">{e.seq}</span><span className="kind">{e.kind}</span>
          <span className="what">{p.agents[e.actor]?.name ?? e.actor} · {ago(e.ts)}</span>
          <span className="link">{short(e.hash, 10)}</span>
        </div>
      ))}</div>
    </>
  );
}

function Machine({ p, live, api, token }: { p: Projection; live?: LiveStatus; api: Api; token: string }) {
  const [msg, setMsg] = useState("");
  if (!live) return <p className="empty pulse">Connecting…</p>;
  const w = p.memory.weights;
  const max = Math.max(1, ...Object.values(w));
  const label: Record<string, string> = { checks: "Passing checks", metric: "Better metrics", smallDiff: "Small diffs", speed: "Fast runs", safety: "Safe commands" };
  return (
    <>
      <h1 className="page-title">The machine</h1>
      <p className="lede">Where Wishbone lives, what it can reach, and what it has learned about the futures you keep.</p>
      <div className="cols">
        <section>
          <h2>Runtime</h2>
          <dl className="facts">
            <dt>Computer</dt><dd>{live.runtime.label}</dd>
            <dt>Workspace</dt><dd><code>{live.runtime.workspace}</code></dd>
            <dt>Held awake</dt><dd>{live.runtime.held ? "Yes, a wish is running" : "No, free to sleep"}</dd>
            <dt>Model</dt><dd>{live.llm.available ? `${live.llm.model} (${live.llm.provider} via ${live.llm.via})` : live.llm.reason}</dd>
            <dt>Uptime</dt><dd>{Math.round(live.uptimeS / 60)} min</dd>
          </dl>
          <h2>Connectors</h2>
          {live.connectors.length === 0 && <p className="empty">No connectors found. On a Sprite, add them under Sprites → Connectors.</p>}
          <div className="list">{live.connectors.map((c) => (
            <div className="item" key={c.provider + c.name}><span className="who">{c.name} <span className="faint">{c.status}</span></span>{c.setupUrl && <a href={c.setupUrl} target="_blank" rel="noreferrer">Set up</a>}</div>
          ))}</div>
          <p><button className="btn small" onClick={() => api("POST", "/api/connectors/refresh").then(() => setMsg("Connectors refreshed."), (e) => setMsg(e.message))}>Look for connectors again</button></p>
        </section>
        <section>
          <h2>What Wishbone learned</h2>
          <div className="bars">{Object.entries(w).map(([k, v]) => [<span key={k + "l"}>{label[k] ?? k}</span>, <div key={k + "b"} className="bar"><i style={{ width: `${(v / max) * 100}%` }} /></div>, <span key={k + "v"}>{v.toFixed(2)}</span>])}</div>
          {p.memory.lessons.slice(-5).reverse().map((l) => <p key={l.at} className="muted">{l.text}</p>)}
          {p.memory.lessons.length === 0 && <p className="empty">Keep a future and Wishbone adjusts how it ranks the next ones.</p>}
          <h2>Checkpoints</h2>
          {p.checkpoints.slice(-6).reverse().map((c) => <div className="item" key={c.id}><span className="who">{c.id}</span><span className="muted">{c.comment}</span></div>)}
          <p><button className="btn small" onClick={() => api("POST", "/api/checkpoints", { comment: "manual checkpoint" }).then((c) => setMsg(`Checkpoint ${c.id} created.`), (e) => setMsg(e.message))}>Create checkpoint</button></p>
          <h2>Let other agents join the board</h2>
          <pre className="snippet">{`claude mcp add --transport http wishbone ${location.origin}/mcp \\\n  --header "Authorization: Bearer ${token.slice(0, 6)}…"`}</pre>
          {msg && <p className="muted">{msg}</p>}
        </section>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
