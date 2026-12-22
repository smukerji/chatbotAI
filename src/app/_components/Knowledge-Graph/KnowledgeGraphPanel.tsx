"use client";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./knowledge-graph.scss";

type SourceType = "table" | "text" | "picture";
type GNode = { id: string; label: string; group: string; links: number; hop?: number };
type GLink = { source: string; target: string; relation: string; sourceType: SourceType };
type GFact = { subject: string; relation: string; object: string; sourceType: SourceType; context?: string; filename: string };
type Summary = {
  enabled: boolean;
  total: number;
  bySource: Record<SourceType, number>;
  files: { filename: string; links: number }[];
  items: number;
  suggestions: string[];
};
type View = {
  enabled: boolean;
  focus: GNode | null;
  nodes: GNode[];
  links: GLink[];
  facts: GFact[];
  groups: { group: string; count: number }[];
  truncated: boolean;
};
type Placed = GNode & { x: number; y: number; r: number; anchor: "start" | "middle" | "end"; lx: number; ly: number };

const PALETTE = [
  { fill: "#e8edfb", stroke: "#1f3fae" },
  { fill: "#ffeadd", stroke: "#c2410c" },
  { fill: "#e6f7f1", stroke: "#0f6b4d" },
  { fill: "#f1edff", stroke: "#5b3fd1" },
  { fill: "#fde8f1", stroke: "#be185d" },
  { fill: "#e0f4f8", stroke: "#0e7490" },
];
const OTHER = { fill: "#f3efe9", stroke: "#8a8178" };
const NEUTRAL = new Set(["Other", "From pictures"]);
const W = 900;
const H = 600;

const SOURCE_LABEL: Record<SourceType, string> = { table: "Table", text: "Text", picture: "Picture" };

function nodeRadius(n: GNode, focusId?: string) {
  if (n.id === focusId) return 30;
  return Math.round(9 + Math.min(11, Math.sqrt(n.links) * 2));
}

function placeLabel(p: { x: number; y: number; r: number }, cx: number, cy: number, outward: boolean) {
  if (!outward) return { anchor: "middle" as const, lx: p.x, ly: p.y + p.r + 15 };
  const dx = p.x - cx;
  const dy = p.y - cy;
  const d = Math.hypot(dx, dy) || 1;
  const lx = p.x + (dx / d) * (p.r + 7);
  let ly = p.y + (dy / d) * (p.r + 7) + 4;
  const anchor = dx < -18 ? "end" : dx > 18 ? "start" : "middle";
  if (anchor === "middle") ly += dy < 0 ? -4 : 8;
  return { anchor: anchor as "start" | "middle" | "end", lx, ly };
}

/** The item in the middle, its neighbours on a ring sorted by group, the next step outside their parent. */
function radialLayout(view: View): Placed[] {
  const focusId = view.focus?.id;
  const cx = W / 2;
  const cy = H / 2;
  const out: Placed[] = [];
  const pos = new Map<string, { x: number; y: number; a: number; r: number }>();
  const centre = view.nodes.find((n) => n.id === focusId);
  if (centre) {
    out.push({ ...centre, x: cx, y: cy, r: 30, anchor: "middle", lx: cx, ly: cy + 46 });
    pos.set(centre.id, { x: cx, y: cy, a: 0, r: 0 });
  }
  const ring = view.nodes
    .filter((n) => n.hop === 1)
    .sort((a, b) => a.group.localeCompare(b.group) || a.label.localeCompare(b.label, undefined, { numeric: true }));
  const n = ring.length;
  const twoRings = n > 16;
  ring.forEach((node, i) => {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(1, n);
    const rr = twoRings ? (i % 2 ? 265 : 195) : 200;
    const x = cx + rr * Math.cos(a);
    const y = cy + rr * Math.sin(a);
    pos.set(node.id, { x, y, a, r: rr });
    const r = nodeRadius(node, focusId);
    out.push({ ...node, x, y, r, ...placeLabel({ x, y, r }, cx, cy, true) });
  });
  const parentOf = new Map<string, string>();
  for (const l of view.links) {
    for (const [a, b] of [[l.source, l.target], [l.target, l.source]]) {
      if (pos.has(a) && a !== focusId && !pos.has(b) && !parentOf.has(b)) parentOf.set(b, a);
    }
  }
  const children = new Map<string, GNode[]>();
  for (const node of view.nodes.filter((x) => x.hop === 2)) {
    const p = parentOf.get(node.id);
    if (!p) continue;
    if (!children.has(p)) children.set(p, []);
    children.get(p)!.push(node);
  }
  for (const [p, kids] of Array.from(children)) {
    const pp = pos.get(p)!;
    kids.forEach((node, j) => {
      const a = pp.a + (j - (kids.length - 1) / 2) * 0.2;
      const rr = pp.r + 125 + (kids.length > 3 ? (j % 2) * 45 : 0);
      const x = cx + rr * Math.cos(a);
      const y = cy + rr * Math.sin(a);
      const r = nodeRadius(node, focusId);
      out.push({ ...node, x, y, r, ...placeLabel({ x, y, r }, cx, cy, true) });
    });
  }
  return out;
}

/** A few hundred steps of push-apart and pull-together; seeded, so the same graph lands the same way. */
function forceLayout(view: View): Placed[] {
  const groups = view.groups.map((g) => g.group);
  const pts = view.nodes.map((node, i) => {
    const g = Math.max(0, groups.indexOf(node.group));
    const a = (2 * Math.PI * g) / Math.max(1, groups.length) + i * 0.37;
    const rad = 120 + ((i * 53) % 160);
    return { node, x: W / 2 + rad * Math.cos(a), y: H / 2 + rad * Math.sin(a), vx: 0, vy: 0 };
  });
  const idx = new Map(pts.map((p, i) => [p.node.id, i]));
  const links = view.links.map((l) => [idx.get(l.source), idx.get(l.target)]).filter(([a, b]) => a !== undefined && b !== undefined) as [number, number][];
  for (let step = 0; step < 300; step++) {
    const cool = 1 - step / 300;
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const dx = pts[j].x - pts[i].x;
        const dy = pts[j].y - pts[i].y;
        const d2 = Math.max(80, dx * dx + dy * dy);
        const f = 4200 / d2;
        const d = Math.sqrt(d2);
        pts[i].vx -= (dx / d) * f;
        pts[i].vy -= (dy / d) * f;
        pts[j].vx += (dx / d) * f;
        pts[j].vy += (dy / d) * f;
      }
    }
    for (const [a, b] of links) {
      const dx = pts[b].x - pts[a].x;
      const dy = pts[b].y - pts[a].y;
      const d = Math.hypot(dx, dy) || 1;
      const f = (d - 80) * 0.02;
      pts[a].vx += (dx / d) * f;
      pts[a].vy += (dy / d) * f;
      pts[b].vx -= (dx / d) * f;
      pts[b].vy -= (dy / d) * f;
    }
    for (const p of pts) {
      p.vx += (W / 2 - p.x) * 0.004;
      p.vy += (H / 2 - p.y) * 0.004;
      p.x += Math.max(-20, Math.min(20, p.vx * cool));
      p.y += Math.max(-20, Math.min(20, p.vy * cool));
      p.vx *= 0.5;
      p.vy *= 0.5;
    }
  }
  return pts.map((p) => {
    const r = nodeRadius(p.node);
    return { ...p.node, x: p.x, y: p.y, r, ...placeLabel({ x: p.x, y: p.y, r }, W / 2, H / 2, false) };
  });
}

function fitBox(nodes: Placed[]) {
  if (!nodes.length) return { x: 0, y: 0, w: W, h: H };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodes) {
    const tw = Math.min(160, n.label.length * 7);
    const lx0 = n.anchor === "end" ? n.lx - tw : n.anchor === "middle" ? n.lx - tw / 2 : n.lx;
    x0 = Math.min(x0, n.x - n.r, lx0);
    x1 = Math.max(x1, n.x + n.r, lx0 + tw);
    y0 = Math.min(y0, n.y - n.r, n.ly - 12);
    y1 = Math.max(y1, n.y + n.r, n.ly + 4);
  }
  const pad = 24;
  let w = x1 - x0 + pad * 2;
  let h = y1 - y0 + pad * 2;
  // Keep the frame's shape so nothing stretches.
  const ratio = W / H;
  if (w / h > ratio) h = w / ratio;
  else w = h * ratio;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

function shorten(s: string, n = 26) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export default function KnowledgeGraphPanel({
  chatbotId,
  initialFile,
  initialMode = "focus",
  onSummary,
}: {
  chatbotId: string;
  initialFile?: string;
  initialMode?: "focus" | "overview";
  onSummary?: (s: Summary) => void;
}) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [file, setFile] = useState<string>(initialFile ?? "");
  const [mode, setMode] = useState<"focus" | "overview">(initialMode);
  const [focus, setFocus] = useState<string>("");
  const [view, setView] = useState<View | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<string[]>([]);
  const [hover, setHover] = useState<string | null>(null);
  const [showAllFacts, setShowAllFacts] = useState(false);
  // Facts read from sentences are looser than table facts, so they start hidden.
  const [showText, setShowText] = useState(false);
  const textParam: Record<string, string> = showText ? { text: "1" } : {};
  const [box, setBox] = useState({ x: 0, y: 0, w: W, h: H });
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [svgWidth, setSvgWidth] = useState(W);
  const drag = useRef<{ x: number; y: number; bx: number; by: number; moved: boolean } | null>(null);

  useEffect(() => setFile(initialFile ?? ""), [initialFile]);

  const api = useCallback(
    async (params: Record<string, string>) => {
      const qs = new URLSearchParams({ chatbotId, ...params, ...(file ? { file } : {}) });
      const res = await fetch(`/api/knowledge-graph?${qs}`);
      if (!res.ok) throw new Error(res.status === 403 ? "You can only view graphs of your own assistants." : "Could not load the graph.");
      return res.json();
    },
    [chatbotId, file]
  );

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError("");
    api({ view: "summary" })
      .then((s: Summary) => {
        if (!live) return;
        setSummary(s);
        onSummary?.(s);
        // With nothing from tables or pictures, hiding text facts would leave
        // an empty picture, so start with them shown.
        if (s.total && !(s.bySource?.table || s.bySource?.picture)) setShowText(true);
        setFocus((f) => f || s.suggestions?.[0] || "");
        if (!s.total) setLoading(false);
      })
      .catch((e) => live && (setError(e.message), setLoading(false)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  useEffect(() => {
    if (!summary?.total) return;
    if (mode === "focus" && !focus) return;
    let live = true;
    setLoading(true);
    api(mode === "overview" ? { view: "overview", ...textParam } : { view: "focus", q: focus, ...textParam })
      .then((v: View) => {
        if (!live) return;
        setView(v);
        setShowAllFacts(false);
        setLoading(false);
      })
      .catch((e) => live && (setError(e.message), setLoading(false)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, mode, focus, summary?.total, showText]);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setMatches([]);
      return;
    }
    const t = setTimeout(() => {
      api({ view: "search", q, ...textParam })
        .then((r) => setMatches(r.items ?? []))
        .catch(() => setMatches([]));
    }, 200);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, api, showText]);

  const placed = useMemo(() => {
    if (!view?.nodes?.length) return [];
    return mode === "overview" ? forceLayout(view) : radialLayout(view);
  }, [view, mode]);

  useEffect(() => setBox(fitBox(placed)), [placed]);

  // Labels and lines keep the same size on screen at any zoom.
  useEffect(() => {
    const el = svgRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setSvgWidth(el.clientWidth || W));
    ro.observe(el);
    return () => ro.disconnect();
  }, [summary?.total]);
  const k = Math.min(1.5, Math.max(0.4, box.w / Math.max(1, svgWidth)));

  const byId = useMemo(() => new Map(placed.map((p) => [p.id, p])), [placed]);
  // In the busy "most linked" view only the biggest dots carry a name; the rest show it on hover.
  const named = useMemo(() => {
    if (mode !== "overview") return null;
    return new Set(placed.slice().sort((a, b) => b.links - a.links).slice(0, 22).map((p) => p.id));
  }, [placed, mode]);
  const colourOf = useMemo(() => {
    const m = new Map<string, { fill: string; stroke: string }>();
    let i = 0;
    for (const g of view?.groups ?? []) m.set(g.group, NEUTRAL.has(g.group) ? OTHER : PALETTE[i++] ?? OTHER);
    return (group: string) => m.get(group) ?? OTHER;
  }, [view]);

  const focusId = mode === "focus" ? view?.focus?.id : undefined;
  // Ctrl + wheel (and trackpad pinch, which sends ctrlKey) zooms; a plain wheel
  // keeps scrolling the page. Native listener: React's cannot preventDefault.
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      zoomAt(e.deltaY < 0 ? 0.85 : 1.18, e.clientX, e.clientY);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  function zoomAt(k: number, clientX?: number, clientY?: number) {
    setBox((b) => {
      const el = svgRef.current;
      let fx = 0.5, fy = 0.5;
      if (el && clientX !== undefined && clientY !== undefined) {
        const r = el.getBoundingClientRect();
        fx = (clientX - r.left) / r.width;
        fy = (clientY - r.top) / r.height;
      }
      const w = Math.max(150, Math.min(6000, b.w * k));
      const h = (w * b.h) / b.w;
      return { x: b.x + (b.w - w) * fx, y: b.y + (b.h - h) * fy, w, h };
    });
  }

  function onPointerDown(e: React.PointerEvent) {
    drag.current = { x: e.clientX, y: e.clientY, bx: box.x, by: box.y, moved: false };
    (e.target as Element).setPointerCapture?.(e.pointerId);
  }
  function onPointerMove(e: React.PointerEvent) {
    const d = drag.current;
    const el = svgRef.current;
    if (!d || !el) return;
    const r = el.getBoundingClientRect();
    const dx = ((e.clientX - d.x) / r.width) * box.w;
    const dy = ((e.clientY - d.y) / r.height) * box.h;
    if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 3) d.moved = true;
    if (d.moved) setBox((b) => ({ ...b, x: d.bx - dx, y: d.by - dy }));
  }
  function onPointerUp() {
    setTimeout(() => (drag.current = null), 0);
  }

  function open(label: string) {
    if (drag.current?.moved) return;
    setMode("focus");
    setFocus(label);
    setQuery("");
    setMatches([]);
  }

  if (error) return <section className="kg-panel"><p className="kg-empty">{error}</p></section>;
  if (summary && !summary.enabled) return null;

  const total = summary?.total ?? 0;
  const facts = view?.facts ?? [];
  const shownFacts = showAllFacts ? facts : facts.slice(0, 12);
  const hoverLinks = new Set(
    (view?.links ?? []).filter((l) => hover && (l.source === hover || l.target === hover)).map((l) => `${l.source}|${l.relation}|${l.target}`)
  );
  const focusRelCount = new Map<string, number>();
  for (const l of view?.links ?? []) if (l.source === focusId || l.target === focusId) focusRelCount.set(l.relation, (focusRelCount.get(l.relation) ?? 0) + 1);

  return (
    <section className="kg-panel" aria-labelledby="kg-title">
      <div className="kg-head">
        <div>
          <h2 id="kg-title" className="kg-title">What your assistant knows, linked</h2>
          <p className="kg-lede">
            Every table row, chart and paragraph in your documents becomes facts joined to each other. Your assistant uses
            them to count, compare and follow chains of facts.
          </p>
        </div>
        {summary && summary.files.length > 1 && (
          <label className="kg-file">
            <span>File</span>
            <select value={file} onChange={(e) => { setFile(e.target.value); setFocus(""); setView(null); }}>
              <option value="">All files</option>
              {summary.files.map((f) => (
                <option key={f.filename} value={f.filename}>{f.filename}</option>
              ))}
            </select>
          </label>
        )}
        {file && (!summary || summary.files.length <= 1) && (
          <button type="button" className="kg-chip" onClick={() => { setFile(""); setFocus(""); setView(null); }}>
            {shorten(file, 40)} ✕
          </button>
        )}
      </div>

      {summary && total > 0 && (
        <div className="kg-stats">
          <div className="kg-stat kg-stat--main"><b>{total.toLocaleString()}</b><span>links in total</span></div>
          <div className="kg-stat kg-stat--table"><b>{summary.bySource.table.toLocaleString()}</b><span>from tables</span></div>
          <div className="kg-stat kg-stat--text"><b>{summary.bySource.text.toLocaleString()}</b><span>from text</span></div>
          <div className="kg-stat kg-stat--picture"><b>{summary.bySource.picture.toLocaleString()}</b><span>from charts and pictures</span></div>
        </div>
      )}

      {summary && total === 0 && !loading && (
        <div className="kg-empty">
          <b>No graph yet.</b> Upload a document with tables or named items (products, places, people) and retrain. The
          graph is built from it automatically.
        </div>
      )}

      {total > 0 && (
        <>
          <div className="kg-explore">
            <label htmlFor="kg-search" className="kg-explore__label">Explore</label>
            <div className="kg-search">
              <input
                id="kg-search"
                type="search"
                placeholder="Search a name, code or place"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && matches[0]) open(matches[0]);
                }}
                autoComplete="off"
                aria-autocomplete="list"
                aria-controls="kg-search-list"
              />
              {matches.length > 0 && (
                <ul id="kg-search-list" className="kg-search__list" role="listbox">
                  {matches.map((m) => (
                    <li key={m}>
                      <button type="button" role="option" aria-selected={false} onClick={() => open(m)}>{m}</button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <span className="kg-try">Most linked</span>
            {(summary?.suggestions ?? []).slice(0, 4).map((s) => (
              <button key={s} type="button" className="kg-chip" onClick={() => open(s)}>{shorten(s, 22)}</button>
            ))}
          </div>

          <div className="kg-body">
            <div className="kg-canvas">
              <div className="kg-toolbar">
                <div className="kg-seg" role="group" aria-label="Graph view">
                  <button type="button" aria-pressed={mode === "focus"} className={mode === "focus" ? "is-on" : ""} onClick={() => setMode("focus")}>
                    Around {shorten(view?.focus?.label || focus || "one item", 18)}
                  </button>
                  <button type="button" aria-pressed={mode === "overview"} className={mode === "overview" ? "is-on" : ""} onClick={() => setMode("overview")}>
                    Most linked
                  </button>
                </div>
                <div className="kg-legend">
                  {(view?.groups ?? []).slice(0, 6).map((g) => (
                    <span key={g.group}>
                      <i style={{ background: colourOf(g.group).fill, borderColor: colourOf(g.group).stroke }} />
                      {shorten(g.group, 22)}
                    </span>
                  ))}
                </div>
                <button
                  type="button"
                  className={`kg-toggle${showText ? " is-on" : ""}`}
                  aria-pressed={showText}
                  onClick={() => setShowText((v) => !v)}
                  title="Facts read from sentences are looser than facts from tables and charts"
                >
                  <span className="kg-toggle__track" aria-hidden="true"><span /></span>
                  Facts from text
                </button>
                <div className="kg-zoom">
                  <button type="button" aria-label="Zoom in" onClick={() => zoomAt(0.8)}>+</button>
                  <button type="button" aria-label="Zoom out" onClick={() => zoomAt(1.25)}>−</button>
                  <button type="button" aria-label="Fit to screen" onClick={() => setBox(fitBox(placed))}>
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" /></svg>
                  </button>
                </div>
              </div>

              <svg
                ref={svgRef}
                className={`kg-svg${loading ? " is-loading" : ""}`}
                viewBox={`${box.x} ${box.y} ${box.w} ${box.h}`}
                role="img"
                aria-label={view?.focus ? `${view.focus.label} and the ${placed.length - 1} items linked to it` : `The ${placed.length} most linked items`}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerLeave={onPointerUp}
              >
                <defs>
                  <marker id="kg-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                    <path d="M0 0 L10 5 L0 10 Z" fill="#c9c1b6" />
                  </marker>
                  <marker id="kg-arrow-on" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto">
                    <path d="M0 0 L10 5 L0 10 Z" fill="#1f3fae" />
                  </marker>
                </defs>
                {(view?.links ?? []).map((l, i) => {
                  const a = byId.get(l.source);
                  const b = byId.get(l.target);
                  if (!a || !b) return null;
                  const dx = b.x - a.x;
                  const dy = b.y - a.y;
                  const d = Math.hypot(dx, dy) || 1;
                  const key = `${l.source}|${l.relation}|${l.target}`;
                  const on = hoverLinks.has(key);
                  return (
                    <line
                      key={key + i}
                      x1={a.x + (dx / d) * a.r}
                      y1={a.y + (dy / d) * a.r}
                      x2={b.x - (dx / d) * (b.r + 3)}
                      y2={b.y - (dy / d) * (b.r + 3)}
                      stroke={on ? "#1f3fae" : "#d6cec3"}
                      strokeWidth={(on ? 3 : 1.5) * k}
                      markerEnd={on ? "url(#kg-arrow-on)" : "url(#kg-arrow)"}
                    />
                  );
                })}
                {placed.map((p) => {
                  const c = colourOf(p.group);
                  const isFocus = p.id === focusId;
                  const dim = hover && hover !== p.id && !Array.from(hoverLinks).some((k) => k.startsWith(p.id + "|") || k.endsWith("|" + p.id));
                  return (
                    <g
                      key={p.id}
                      className={`kg-node${dim ? " is-dim" : ""}`}
                      role="button"
                      tabIndex={0}
                      aria-label={`${p.label}, ${p.links} links. Open`}
                      onClick={() => open(p.label)}
                      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open(p.label))}
                      onMouseEnter={() => setHover(p.id)}
                      onMouseLeave={() => setHover(null)}
                      onFocus={() => setHover(p.id)}
                      onBlur={() => setHover(null)}
                    >
                      {isFocus && <circle cx={p.x} cy={p.y} r={p.r + 9} fill="none" stroke={c.stroke} strokeWidth={2} strokeDasharray="4 5" />}
                      <circle cx={p.x} cy={p.y} r={p.r} fill={c.fill} stroke={c.stroke} strokeWidth={isFocus || hover === p.id ? 3.5 : 2} />
                      {isFocus ? (
                        <text x={p.x} y={p.y + p.r + 12 + 16 * k} textAnchor="middle" className="kg-focus-label" style={{ fontSize: 14 * k, strokeWidth: 4 * k }}>
                          {shorten(p.label, 32)}
                        </text>
                      ) : !named || named.has(p.id) || hover === p.id ? (
                        <text x={p.lx} y={p.ly} textAnchor={p.anchor} className="kg-label" style={{ fontSize: 12 * k, strokeWidth: 3 * k }}>{shorten(p.label)}</text>
                      ) : null}
                      <title>{p.label}</title>
                    </g>
                  );
                })}
                {hover &&
                  (view?.links ?? [])
                    .filter((l) => l.source === hover || l.target === hover)
                    .slice(0, 12)
                    .map((l, i) => {
                      const a = byId.get(l.source);
                      const b = byId.get(l.target);
                      if (!a || !b) return null;
                      const mx = (a.x + b.x) / 2;
                      const my = (a.y + b.y) / 2;
                      const w = Math.min(150, l.relation.length * 7 + 16) * k;
                      return (
                        <g key={`pill-${i}`} className="kg-pill" aria-hidden="true">
                          <rect x={mx - w / 2} y={my - 11 * k} width={w} height={22 * k} rx={11 * k} />
                          <text x={mx} y={my + 4 * k} textAnchor="middle" style={{ fontSize: 11.5 * k }}>{shorten(l.relation, 20)}</text>
                        </g>
                      );
                    })}
              </svg>
              <p className="kg-hint">
                Drag to move, Ctrl + scroll or the buttons to zoom, click a dot to put it in the middle. Point at a dot to see what joins it.
                {view?.truncated ? (mode === "overview" ? ` Showing the ${placed.length} most linked items.` : " Showing the closest items only.") : ""}
              </p>
            </div>

            {mode === "focus" && view?.focus && (
              <aside className="kg-side" aria-label="Selected item">
                <div className="kg-side__head">
                  <i style={{ background: colourOf(view.focus.group).fill, borderColor: colourOf(view.focus.group).stroke }} />
                  <div>
                    <div className="kg-side__name">{view.focus.label}</div>
                    <div className="kg-side__meta">{view.focus.group} · {facts.length} facts</div>
                  </div>
                </div>
                <div className="kg-side__rows">
                  {Array.from(focusRelCount).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([rel, n]) => (
                    <div key={rel} className="kg-side__row">
                      <span>{shorten(rel, 24)}</span>
                      <b>{n}</b>
                    </div>
                  ))}
                  {!focusRelCount.size && (
                    <p className="kg-side__none">
                      {showText ? "No links to other items. Its facts are below." : "No links from tables or charts. Turn on facts from text to see more."}
                    </p>
                  )}
                </div>
                <a href="#kg-facts" className="kg-side__cta">Show its {facts.length} facts</a>
              </aside>
            )}
          </div>

          {mode === "focus" && facts.length > 0 && (
            <div className="kg-facts" id="kg-facts">
              <div className="kg-facts__head">
                <h3>Facts about {view?.focus?.label}</h3>
                <span>Each fact shows where it came from</span>
              </div>
              <div className="kg-facts__scroll">
                <table className="kg-table">
                  <thead>
                    <tr>
                      <th scope="col" style={{ width: "22%" }}>Item</th>
                      <th scope="col" style={{ width: "20%" }}>Relation</th>
                      <th scope="col" style={{ width: "26%" }}>Value</th>
                      <th scope="col" style={{ width: "32%" }}>Source</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownFacts.map((f, i) => (
                      <tr key={i}>
                        <th scope="row">
                          <button type="button" className="kg-link" onClick={() => open(f.subject)}>{f.subject}</button>
                        </th>
                        <td>{f.relation}</td>
                        <td>
                          {f.object.length <= 48 && !/^[€$£]?\s?-?\d/.test(f.object) ? (
                            <button type="button" className="kg-link kg-link--value" onClick={() => open(f.object)}>{f.object}</button>
                          ) : (
                            f.object
                          )}
                        </td>
                        <td>
                          <span className={`kg-src kg-src--${f.sourceType}`}>{SOURCE_LABEL[f.sourceType]}</span>{" "}
                          <span className="kg-src__where">{f.context || f.filename}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {facts.length > shownFacts.length && (
                <button type="button" className="kg-more" onClick={() => setShowAllFacts(true)}>
                  Show all {facts.length} facts
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
