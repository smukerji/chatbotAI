import React, { useCallback, useContext, useEffect, useRef, useState } from "react";
import { DatePicker, Spin, message } from "antd";
import { Parser } from "json2csv";
import { CreateBotContext } from "@/app/_helpers/client/Context/CreateBotContext";
import "./leads.scss";

const { RangePicker } = DatePicker;
const PAGE_SIZE = 10;
const TINTS = ["blue", "mint", "peach", "lav"] as const;

type Range = "all" | "today" | "week" | "month" | "custom";
type Lead = {
  _id: string;
  name: string;
  email: string;
  number: string;
  date: string;
  notes?: string | null;
  timestamp?: string | null;
};
type Stats = { thisMonth: number; lastMonth: number; thisWeek: number; withPhone: number; total: number };

const isoDay = (d: Date) => d.toLocaleDateString("en-CA");
const has = (v?: string | null) => !!v && v !== "N/A";

function rangeDates(range: Range, custom: [string, string] | null): [string | null, string | null] {
  const today = new Date();
  if (range === "today") return [isoDay(today), isoDay(today)];
  if (range === "week") {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    return [isoDay(d), isoDay(today)];
  }
  if (range === "month") {
    const d = new Date();
    d.setMonth(d.getMonth() - 1);
    return [isoDay(d), isoDay(today)];
  }
  if (range === "custom" && custom) return custom;
  return [null, null];
}

const Leads = ({ chatbotId }: any) => {
  const botContext: any = useContext(CreateBotContext);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState<Stats | null>(null);
  const [page, setPage] = useState(1);
  const [range, setRange] = useState<Range>("all");
  const [custom, setCustom] = useState<[string, string] | null>(null);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [selected, setSelected] = useState<Lead | null>(null);
  const firstLoad = useRef(true);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);

  const load = useCallback(async () => {
    setLoading(true);
    const [startDate, endDate] = rangeDates(range, custom);
    try {
      const params = new URLSearchParams({
        count: "true",
        chatbotId,
        page: String(page),
        pageSize: String(PAGE_SIZE),
        startDate: String(startDate),
        endDate: String(endDate),
      });
      if (debounced) params.set("q", debounced);
      if (firstLoad.current) params.set("stats", "true");
      const res = await fetch(`${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/lead?${params}`);
      if (res.status === 403) {
        message.error("Only the owner of this assistant can see its leads.");
        setLeads([]);
        setTotal(0);
        return;
      }
      const content = await res.json();
      const list: Lead[] = content?.leads ?? [];
      setLeads(list);
      setTotal(content?.leadsCount ?? 0);
      if (content?.stats) setStats(content.stats);
      firstLoad.current = false;
      setSelected((prev) => (prev && list.find((l) => l._id === prev._id)) || list[0] || null);
    } catch {
      message.error("Couldn't load leads");
    } finally {
      setLoading(false);
    }
  }, [chatbotId, page, range, custom, debounced]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    botContext?.handleChange("leadSessionsEmail")("");
    botContext?.handleChange("referedFrom")("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pickRange = (r: Range) => {
    setRange(r);
    setPage(1);
    if (r !== "custom") setCustom(null);
  };

  const exportLeads = async () => {
    setExporting(true);
    const [startDate, endDate] = rangeDates(range, custom);
    try {
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/lead/export?chatbotId=${chatbotId}&startDate=${startDate}&endDate=${endDate}`
      );
      if (res.status === 403) {
        message.error("Only the owner of this assistant can export its leads.");
        return;
      }
      const content = await res.json();
      if (!Array.isArray(content) || content.length === 0) {
        message.info("No leads to export for these dates");
        return;
      }
      const rows = content.map((entry: any) => ({ ...entry, Number: ` ${entry.Number}` }));
      const csv = new Parser().parse(rows);
      const url = window.URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = "leads.csv";
      a.hidden = true;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch {
      message.error("Couldn't export leads");
    } finally {
      setExporting(false);
    }
  };

  const openChat = (lead: Lead) => {
    if (!has(lead.email)) {
      message.info("This lead has no email, so its chats can't be looked up yet.");
      return;
    }
    botContext?.handleChange("leadSessionsEmail")(lead.email);
    botContext?.handleChange("editChatbot")("history");
    botContext?.handleChange("referedFrom")("leads");
  };

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const when = (l: Lead) => {
    const d = l.timestamp ? new Date(l.timestamp) : null;
    return d && !Number.isNaN(d.getTime())
      ? d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
      : l.date;
  };
  const whenLong = (l: Lead) => {
    const d = l.timestamp ? new Date(l.timestamp) : null;
    return d && !Number.isNaN(d.getTime())
      ? d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) +
          ", " +
          d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
      : l.date;
  };
  const displayName = (l: Lead) => (has(l.name) ? l.name : "Unknown");
  const diff = stats ? stats.thisMonth - stats.lastMonth : 0;

  return (
    <div className="ld">
      {/* ---------- stats ---------- */}
      <section className="ld-stats">
        <div className="ld-stat ld-stat--hero">
          <div className="ld-stat__label">Leads this month</div>
          <div className="ld-stat__value">{stats ? stats.thisMonth : "–"}</div>
          <div className="ld-stat__note">
            {stats ? (diff === 0 ? "same as last month" : `${diff > 0 ? "↑" : "↓"} ${Math.abs(diff)} vs last month`) : " "}
          </div>
        </div>
        <div className="ld-stat">
          <div className="ld-stat__label">This week</div>
          <div className="ld-stat__value">{stats ? stats.thisWeek : "–"}</div>
          <div className="ld-stat__note">last 7 days</div>
        </div>
        <div className="ld-stat">
          <div className="ld-stat__label">With phone number</div>
          <div className="ld-stat__value">{stats ? stats.withPhone : "–"}</div>
          <div className="ld-stat__note">ready to call</div>
        </div>
        <div className="ld-stat">
          <div className="ld-stat__label">All time</div>
          <div className="ld-stat__value">{stats ? stats.total : "–"}</div>
          <div className="ld-stat__note">saved by your assistant</div>
        </div>
      </section>

      <div className="ld-cols">
        {/* ---------- table ---------- */}
        <section className="ld-card ld-table-card">
          <div className="ld-tools">
            <label className="ld-search">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#7a7168" strokeWidth="2" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
              <input
                placeholder="Search by name, email or phone"
                aria-label="Search leads"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(1);
                }}
              />
            </label>
            <div className="ld-ranges">
              {(
                [
                  ["all", "All"],
                  ["today", "Today"],
                  ["week", "7 days"],
                  ["month", "Month"],
                  ["custom", "Custom"],
                ] as [Range, string][]
              ).map(([k, label]) => (
                <button key={k} className={range === k ? "is-on" : ""} onClick={() => pickRange(k)}>
                  {label}
                </button>
              ))}
            </div>
            <button className="ld-export" onClick={exportLeads} disabled={exporting}>
              {exporting ? "Exporting…" : "Export CSV"}
            </button>
          </div>
          {range === "custom" ? (
            <div className="ld-custom">
              <RangePicker
                onChange={(_, s: any) => {
                  if (s?.[0] && s?.[1]) {
                    setCustom([s[0], s[1]]);
                    setPage(1);
                  } else setCustom(null);
                }}
              />
            </div>
          ) : null}

          <div className="ld-table-wrap">
            <table className="ld-table">
              <thead>
                <tr>
                  <th>Lead</th>
                  <th>Contact</th>
                  <th>Asked about</th>
                  <th>Date</th>
                </tr>
              </thead>
              <tbody>
                {leads.map((l, i) => (
                  <tr
                    key={l._id}
                    className={selected?._id === l._id ? "is-selected" : ""}
                    onClick={() => setSelected(l)}
                    tabIndex={0}
                    onKeyDown={(e) => e.key === "Enter" && setSelected(l)}
                  >
                    <td>
                      <div className="ld-who">
                        <span className={`ld-avatar ld-avatar--${TINTS[i % TINTS.length]}`}>{displayName(l)[0]?.toUpperCase()}</span>
                        <span className="ld-who__name">{displayName(l)}</span>
                      </div>
                    </td>
                    <td>
                      <div className="ld-contact">{has(l.email) ? l.email : "—"}</div>
                      <div className="ld-contact ld-contact--muted">{has(l.number) ? l.number : "—"}</div>
                    </td>
                    <td className="ld-topic">{l.notes || <span className="ld-muted">—</span>}</td>
                    <td className="ld-date">{when(l)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {loading ? (
              <div className="ld-empty">
                <Spin size="small" /> Loading leads…
              </div>
            ) : leads.length === 0 ? (
              <div className="ld-empty">
                <b>{debounced || range !== "all" ? "No leads match" : "No leads yet"}</b>
                <span>
                  {debounced || range !== "all"
                    ? "Try another search or date range."
                    : "When a customer shares their email or phone in a chat, it's saved here."}
                </span>
              </div>
            ) : null}
          </div>

          <div className="ld-foot">
            <span>
              {total ? `Showing ${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, total)} of ${total}` : " "}
            </span>
            {pages > 1 ? (
              <span className="ld-pages">
                <button disabled={page === 1} onClick={() => setPage(page - 1)} aria-label="Previous page">
                  ‹
                </button>
                <b>
                  {page} / {pages}
                </b>
                <button disabled={page === pages} onClick={() => setPage(page + 1)} aria-label="Next page">
                  ›
                </button>
              </span>
            ) : null}
          </div>
        </section>

        {/* ---------- detail ---------- */}
        <aside className="ld-card ld-detail">
          {selected ? (
            <>
              <div className="ld-detail__head">
                <span className="ld-detail__avatar">{displayName(selected)[0]?.toUpperCase()}</span>
                <div className="ld-detail__name">{displayName(selected)}</div>
                <div className="ld-detail__when">Saved {whenLong(selected)}</div>
              </div>
              <div className="ld-detail__body">
                <dl className="ld-fields">
                  <div>
                    <dt>Email</dt>
                    <dd>{has(selected.email) ? selected.email : "—"}</dd>
                  </div>
                  <div>
                    <dt>Phone</dt>
                    <dd>{has(selected.number) ? selected.number : "—"}</dd>
                  </div>
                </dl>
                {selected.notes ? (
                  <>
                    <div className="ld-detail__label">What they asked about</div>
                    <div className="ld-note">{selected.notes}</div>
                  </>
                ) : null}
                <div className="ld-detail__acts">
                  <button className="ld-btn" onClick={() => openChat(selected)}>
                    Open chats
                  </button>
                  {has(selected.email) ? (
                    <a className="ld-btn ld-btn--soft" href={`mailto:${selected.email}`}>
                      Send email
                    </a>
                  ) : has(selected.number) ? (
                    <a className="ld-btn ld-btn--soft" href={`tel:${selected.number.replace(/\s+/g, "")}`}>
                      Call
                    </a>
                  ) : null}
                </div>
              </div>
            </>
          ) : (
            <div className="ld-empty ld-empty--side">
              <b>Pick a lead</b>
              <span>Its details show here.</span>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
};

export default Leads;
