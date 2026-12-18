import React, { useCallback, useEffect, useRef, useState } from "react";
import { Checkbox, Modal, Popconfirm, Spin, message } from "antd";
import "../Leads/leads.scss";
import "./customers.scss";

const PAGE_SIZE = 50;
const TINTS = ["blue", "mint", "peach", "lav"] as const;

type Identity = { id: string; kind: string; value: string; source: string; verified: boolean };
type Note = { id: string; kind: string; text: string; source: string; verified: boolean; created_at: string | null };
type Row = {
  id: string;
  display_name: string;
  tags: string[];
  last_seen_at: string | null;
  identities: Identity[];
  channels: string[];
  conversations: number;
  facts: number;
};
type Event = {
  type: "message" | "note" | "merge";
  at: string | null;
  role?: string;
  kind?: string;
  text: string;
  channel?: string;
  id?: string;
  resolved_at?: string | null;
};
type Merge = { id: string; reason: string; can_undo: boolean };
type Conversation = {
  session_id: string;
  channel: string;
  verified: boolean;
  last_at: string | null;
  summary: string | null;
};
type OpenItem = { id: string; text: string; session_id: string | null; created_at: string | null };
type Detail = Omit<Row, "conversations" | "channels" | "facts"> & {
  first_seen_at: string | null;
  conversations: Conversation[];
  open_items: OpenItem[];
  merges: Merge[];
  timeline: Event[];
};

/** Assistant replies are stored as HTML (<p>, <br>, links); show them as plain text. */
function plainText(text: string) {
  return text
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(p|div|li)>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const CHANNELS: Record<string, string> = {
  whatsapp: "WhatsApp",
  "whatsapp-qr": "WhatsApp",
  web: "Website",
  website: "Website",
  telegram: "Telegram",
  slack: "Slack",
  instagram: "Instagram",
  messenger: "Messenger",
  voice: "Phone call",
};
const channelName = (c?: string) => (c ? CHANNELS[c] ?? c.charAt(0).toUpperCase() + c.slice(1) : "Chat");

const api = (chatbotId: string, path = "", query: Record<string, string> = {}) =>
  `/api/agents/customers${path ? `/${path}` : ""}?${new URLSearchParams({ chatbotId, ...query })}`;

function when(iso: string | null | undefined) {
  if (!iso) return "—";
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return `Today, ${time}`;
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday, ${time}`;
  return d.toLocaleDateString([], { day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

function contactLabel(i: Identity) {
  if (i.kind === "phone") return `+${i.value}`;
  if (i.kind === "channel") return `${channelName(i.value.split(":")[0])} account`;
  return i.value;
}
/** Per-chat links (a website or QR chat thread) tie chats together; they aren't contact details. */
const THREAD_CHANNELS = new Set(["", "web", "website", "whatsapp-qr", "voice", "app"]);
const isContact = (i: Identity) => i.kind !== "channel" || !THREAD_CHANNELS.has(i.value.split(":")[0]);
const contacts = (r: Pick<Row, "identities">) => r.identities.filter(isContact);
const firstContact = (r: Pick<Row, "identities">) => {
  const c = contacts(r)[0];
  return c ? contactLabel(c) : "";
};
const nameOf = (r: Pick<Row, "display_name" | "identities">) => r.display_name || firstContact(r) || "Unnamed customer";

function noteSource(n: Note) {
  if (!n.verified) return "Said in an unconfirmed chat";
  if (n.source === "owner") return "Added by you";
  if (n.source === "auto" || n.source === "agent") return "Told your assistant";
  return "Saved from a chat";
}

async function call(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: any }> {
  const r = await fetch(url, { ...init, headers: init?.body ? { "Content-Type": "application/json" } : undefined });
  const data = r.status === 204 ? null : await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, data };
}

export default function Customers({ chatbotId }: { chatbotId: string }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [state, setState] = useState<"ok" | "error" | "off">("ok");
  const [q, setQ] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [editing, setEditing] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [tagsDraft, setTagsDraft] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [editNote, setEditNote] = useState<{ id: string; text: string } | null>(null);
  const [forgetOpen, setForgetOpen] = useState(false);
  const [eraseChats, setEraseChats] = useState(true);
  const [busy, setBusy] = useState(false);
  const qRef = useRef(q);
  qRef.current = q;

  const loadList = useCallback(
    async (offset = 0) => {
      setLoading(true);
      const r = await call(api(chatbotId, "", { q: qRef.current, limit: String(PAGE_SIZE), offset: String(offset) })).catch(
        () => ({ ok: false, status: 0, data: null }),
      );
      setLoading(false);
      if (r.status === 503 || (r.status === 404 && r.data?.detail === "bot not linked")) return setState("off");
      if (!r.ok) return setState("error");
      setState("ok");
      setTotal(r.data.total);
      setRows((prev) => (offset ? [...prev, ...r.data.items] : r.data.items));
    },
    [chatbotId],
  );

  const loadDetail = useCallback(
    async (id: string) => {
      setDetailLoading(true);
      const r = await call(api(chatbotId, id)).catch(() => ({ ok: false, status: 0, data: null }));
      setDetailLoading(false);
      if (!r.ok) {
        setDetail(null);
        if (r.status === 404) {
          setSelectedId(null);
          loadList();
        } else message.error("Couldn't open this customer. Try again.");
        return;
      }
      setDetail(r.data);
    },
    [chatbotId, loadList],
  );

  useEffect(() => {
    const t = setTimeout(() => loadList(0), q ? 300 : 0);
    return () => clearTimeout(t);
  }, [q, loadList]);

  useEffect(() => {
    setEditing(false);
    setEditNote(null);
    setNoteDraft("");
    if (selectedId) loadDetail(selectedId);
    else setDetail(null);
  }, [selectedId, loadDetail]);

  const refresh = async () => {
    if (selectedId) await loadDetail(selectedId);
    loadList(0);
  };

  async function act(url: string, method: string, body?: unknown, done?: string) {
    setBusy(true);
    const r = await call(url, { method, body: body === undefined ? undefined : JSON.stringify(body) }).catch(() => ({
      ok: false,
      status: 0,
      data: null,
    }));
    setBusy(false);
    if (!r.ok) {
      message.error(typeof r.data?.detail === "string" ? r.data.detail : "That didn't work. Try again.");
      return false;
    }
    if (done) message.success(done);
    return true;
  }

  const saveProfile = async () => {
    if (!detail) return;
    const tags = tagsDraft.split(",").map((t) => t.trim()).filter(Boolean);
    if (await act(api(chatbotId, detail.id), "PATCH", { display_name: nameDraft.trim(), tags }, "Saved")) {
      setEditing(false);
      refresh();
    }
  };
  const addNote = async () => {
    if (!detail || !noteDraft.trim()) return;
    if (await act(api(chatbotId, `${detail.id}/notes`), "POST", { text: noteDraft.trim() }, "Note added")) {
      setNoteDraft("");
      refresh();
    }
  };
  const saveNote = async () => {
    if (!detail || !editNote || !editNote.text.trim()) return;
    if (await act(api(chatbotId, `${detail.id}/notes/${editNote.id}`), "PATCH", { text: editNote.text.trim() })) {
      setEditNote(null);
      refresh();
    }
  };
  const deleteNote = async (id: string) => {
    if (detail && (await act(api(chatbotId, `${detail.id}/notes/${id}`), "DELETE", undefined, "Note deleted"))) refresh();
  };
  const removeContact = async (id: string) => {
    if (detail && (await act(api(chatbotId, `${detail.id}/identities/${id}`), "DELETE", undefined, "Removed"))) refresh();
  };
  const markDone = async (id: string) => {
    if (detail && (await act(api(chatbotId, `${detail.id}/open-items/${id}/resolve`), "POST", {}, "Marked done"))) refresh();
  };
  const undoMerge = async (id: string) => {
    if (await act(api(chatbotId, `merges/${id}/undo`), "POST", {}, "Merge undone. The other customer is back in the list.")) refresh();
  };
  const forget = async () => {
    if (!detail) return;
    const ok = await act(
      api(chatbotId, detail.id, { erase_conversations: String(eraseChats) }),
      "DELETE",
      undefined,
      eraseChats ? "Customer and their chats forgotten" : "Customer forgotten",
    );
    if (ok) {
      setForgetOpen(false);
      setSelectedId(null);
      loadList(0);
    }
  };

  const facts = (detail?.timeline ?? [])
    .filter((e) => e.type === "note" && e.kind === "fact")
    .map((e) => ({ ...(e as unknown as Note), created_at: e.at }));
  const activity = (detail?.timeline ?? []).filter((e) => !(e.type === "note" && e.kind === "fact")).slice(0, 20);
  const channelOf = (sessionId: string | null) =>
    detail?.conversations.find((c) => c.session_id === sessionId)?.channel;

  if (state === "off") {
    return (
      <div className="ld">
        <div className="ld-card cu-off">
          <h2>Customer memory isn&apos;t on for this assistant yet</h2>
          <p>Once your assistant answers through Torri&apos;s agent, everyone who shares a phone number or email gets a record here, with what they told you.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="ld">
      <div className="ld-cols">
        <section className="ld-card ld-table-card">
          <div className="ld-tools">
            <label className="ld-search">
              <span className="cu-sr">Search customers</span>
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name, phone or email" />
            </label>
          </div>
          <div className="ld-table-wrap">
            <table className="ld-table">
              <thead>
                <tr>
                  <th scope="col">Customer</th>
                  <th scope="col">Reached you on</th>
                  <th scope="col">Chats</th>
                  <th scope="col">Last seen</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr
                    key={r.id}
                    className={selectedId === r.id ? "is-selected" : ""}
                    onClick={() => setSelectedId(r.id)}
                    onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setSelectedId(r.id))}
                    tabIndex={0}
                    aria-selected={selectedId === r.id}
                  >
                    <td>
                      <div className="ld-who">
                        <span className={`ld-avatar ld-avatar--${TINTS[i % TINTS.length]}`}>{nameOf(r)[0]?.toUpperCase()}</span>
                        <span>
                          <span className="ld-who__name">{nameOf(r)}</span>
                          {r.display_name && firstContact(r) ? <span className="cu-sub">{firstContact(r)}</span> : null}
                        </span>
                      </div>
                    </td>
                    <td>
                      <div className="cu-chips">
                        {Array.from(new Set(r.channels.map(channelName))).map((c) => (
                          <span key={c} className={`cu-chip cu-chip--${c.toLowerCase().replace(/\s/g, "")}`}>{c}</span>
                        ))}
                      </div>
                    </td>
                    <td>{r.conversations}</td>
                    <td className="ld-date">{when(r.last_seen_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {loading && rows.length === 0 ? (
              <div className="ld-empty"><Spin /></div>
            ) : state === "error" ? (
              <div className="ld-empty">
                Couldn&apos;t load customers.{" "}
                <button className="cu-link" onClick={() => loadList(0)}>Try again</button>
              </div>
            ) : rows.length === 0 ? (
              <div className="ld-empty">
                {q ? "No customer matches that search." : "No customers yet. They appear here once someone shares a phone number or email with your assistant."}
              </div>
            ) : null}
          </div>
          {rows.length < total ? (
            <div className="ld-foot">
              <button className="ld-btn ld-btn--soft" disabled={loading} onClick={() => loadList(rows.length)}>
                {loading ? "Loading…" : `Show more (${total - rows.length} left)`}
              </button>
            </div>
          ) : null}
        </section>

        <aside className="cu-side">
          {!selectedId ? (
            <div className="ld-card ld-empty ld-empty--side">Pick a customer to see what your assistant remembers about them.</div>
          ) : detailLoading && !detail ? (
            <div className="ld-card ld-empty ld-empty--side"><Spin /></div>
          ) : detail ? (
            <>
              <div className="cu-profile">
                {editing ? (
                  <div className="cu-form">
                    <label>
                      Name
                      <input value={nameDraft} onChange={(e) => setNameDraft(e.target.value)} maxLength={255} />
                    </label>
                    <label>
                      Tags, separated by commas
                      <input value={tagsDraft} onChange={(e) => setTagsDraft(e.target.value)} placeholder="Member, Evening classes" />
                    </label>
                    <div className="cu-row">
                      <button className="cu-btn cu-btn--light" disabled={busy} onClick={saveProfile}>Save</button>
                      <button className="cu-btn cu-btn--ghost" onClick={() => setEditing(false)}>Cancel</button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="cu-profile__head">
                      <span className="cu-profile__avatar">{nameOf(detail)[0]?.toUpperCase()}</span>
                      <div className="cu-grow">
                        <h2>{nameOf(detail)}</h2>
                        <div className="cu-profile__when">
                          Customer since {when(detail.first_seen_at)} · {detail.conversations.length} conversation
                          {detail.conversations.length === 1 ? "" : "s"}
                        </div>
                      </div>
                      <button
                        className="cu-btn cu-btn--ghost"
                        onClick={() => {
                          setNameDraft(detail.display_name);
                          setTagsDraft(detail.tags.join(", "));
                          setEditing(true);
                        }}
                      >
                        Edit
                      </button>
                    </div>
                    {detail.tags.length ? (
                      <div className="cu-tags">
                        {detail.tags.map((t) => <span key={t}>{t}</span>)}
                      </div>
                    ) : null}
                  </>
                )}
                <ul className="cu-contacts">
                  {contacts(detail).map((i) => (
                    <li key={i.id}>
                      <span>{contactLabel(i)}</span>
                      <span className={i.verified ? "cu-ok" : "cu-warn"}>
                        {i.verified ? "Confirmed" : "Typed in chat, unconfirmed"}
                        {" · "}
                        <Popconfirm
                          title="Remove this contact detail?"
                          description="Chats from it won't be linked to this customer any more."
                          okText="Remove"
                          onConfirm={() => removeContact(i.id)}
                        >
                          <button className="cu-link cu-link--light">Remove</button>
                        </Popconfirm>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>

              <section className="ld-card cu-block" aria-labelledby="cu-open-h">
                <h3 id="cu-open-h">Still open</h3>
                <p className="cu-help">Your assistant brings these up next time this customer writes.</p>
                {(detail.open_items ?? []).length === 0 ? (
                  <p className="cu-help">Nothing open. When a chat ends with something left to do, it shows here.</p>
                ) : (
                  <ul className="cu-open">
                    {detail.open_items.map((o) => (
                      <li key={o.id}>
                        <div className="cu-grow">
                          <div className="cu-open__text">{o.text}</div>
                          <div className="cu-open__meta">
                            {channelOf(o.session_id) ? `From a ${channelName(channelOf(o.session_id))} chat · ` : ""}
                            {when(o.created_at)}
                          </div>
                        </div>
                        <button className="cu-btn cu-btn--outline" disabled={busy} onClick={() => markDone(o.id)}>
                          Mark done
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <div className="ld-card cu-block">
                <h3>What your assistant remembers</h3>
                <p className="cu-help">Your assistant reads these at the start of every confirmed chat with this customer.</p>
                {facts.length === 0 ? <p className="cu-help">Nothing saved yet.</p> : null}
                <ul className="cu-notes">
                  {facts.map((n) => (
                    <li key={n.id} className={n.source === "owner" ? "is-owner" : !n.verified ? "is-unconfirmed" : ""}>
                      {editNote?.id === n.id ? (
                        <div className="cu-form cu-form--dark">
                          <label>
                            <span className="cu-sr">Edit note</span>
                            <input
                              value={editNote.text}
                              maxLength={300}
                              onChange={(e) => setEditNote({ id: n.id, text: e.target.value })}
                              onKeyDown={(e) => e.key === "Enter" && saveNote()}
                            />
                          </label>
                          <div className="cu-row">
                            <button className="cu-btn" disabled={busy} onClick={saveNote}>Save</button>
                            <button className="cu-btn cu-btn--plain" onClick={() => setEditNote(null)}>Cancel</button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="cu-note__text">{n.text}</div>
                          <div className="cu-note__meta">
                            <span>{noteSource(n)} · {when(n.created_at)}</span>
                            <span className="cu-row">
                              <button className="cu-link" onClick={() => setEditNote({ id: n.id, text: n.text })}>Edit</button>
                              <Popconfirm title="Delete this note?" okText="Delete" onConfirm={() => deleteNote(n.id)}>
                                <button className="cu-link cu-link--danger">Delete</button>
                              </Popconfirm>
                            </span>
                          </div>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
                <div className="cu-add">
                  <label className="cu-grow">
                    <span className="cu-sr">New note</span>
                    <input
                      value={noteDraft}
                      maxLength={300}
                      onChange={(e) => setNoteDraft(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && addNote()}
                      placeholder="Add something your assistant should know"
                    />
                  </label>
                  <button className="cu-btn" disabled={busy || !noteDraft.trim()} onClick={addNote}>Add note</button>
                </div>
              </div>

              <section className="ld-card cu-block" aria-labelledby="cu-conv-h">
                <h3 id="cu-conv-h">Past conversations</h3>
                <p className="cu-help">Short summaries, newest first. Written about 30 minutes after a chat goes quiet.</p>
                {detail.conversations.length === 0 ? <p className="cu-help">No conversations yet.</p> : null}
                <ul className="cu-convs">
                  {detail.conversations.slice(0, 10).map((c) => (
                    <li key={c.session_id}>
                      <div className="cu-convs__head">
                        <b>{channelName(c.channel)}</b>
                        <span>
                          {when(c.last_at)} · {c.verified ? "confirmed" : "unconfirmed"}
                        </span>
                      </div>
                      {c.summary ? (
                        <p>{c.summary}</p>
                      ) : (
                        <p className="cu-convs__pending">Summary coming soon</p>
                      )}
                    </li>
                  ))}
                </ul>
              </section>

              <div className="ld-card cu-block">
                <h3>Recent activity</h3>
                {activity.length === 0 ? <p className="cu-help">No activity yet.</p> : null}
                <ul className="cu-timeline">
                  {activity.map((e, k) => {
                    const merge = e.type === "merge" ? detail.merges.find((m) => m.id === e.id) : undefined;
                    const followUp = e.type === "note" && e.kind === "open_item";
                    const done = followUp && !!e.resolved_at;
                    const variant = followUp ? (done ? "done" : "open") : e.type;
                    return (
                      <li key={k} className={`cu-t cu-t--${variant}`}>
                        <div className="cu-t__text">
                          {e.type === "message" ? (
                            <>
                              <b>{e.role === "customer" ? "Customer" : "Assistant"}:</b> {plainText(e.text)}
                            </>
                          ) : e.type === "merge" ? (
                            <>
                              <b>Records joined</b> ({e.text})
                            </>
                          ) : followUp ? (
                            <>
                              <b>{done ? "Follow-up done:" : "Follow-up noted:"}</b> {e.text}
                            </>
                          ) : (
                            <b>{e.text}</b>
                          )}
                        </div>
                        <div className="cu-t__meta">
                          {e.channel ? `${channelName(e.channel)} · ` : ""}
                          {when(e.at)}
                          {merge?.can_undo ? (
                            <>
                              {" · "}
                              <Popconfirm
                                title="Split these back into two customers?"
                                okText="Undo merge"
                                onConfirm={() => undoMerge(merge.id)}
                              >
                                <button className="cu-link">Undo merge</button>
                              </Popconfirm>
                            </>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>

              <button className="cu-forget" onClick={() => setForgetOpen(true)}>Forget this customer</button>
            </>
          ) : null}
        </aside>
      </div>

      <Modal
        open={forgetOpen}
        title={`Forget ${detail ? nameOf(detail) : "this customer"}?`}
        okText="Forget"
        okButtonProps={{ danger: true, loading: busy }}
        onOk={forget}
        onCancel={() => setForgetOpen(false)}
      >
        <p>Their record, contact details and everything your assistant remembers about them are deleted. This can&apos;t be undone.</p>
        <Checkbox checked={eraseChats} onChange={(e) => setEraseChats(e.target.checked)}>
          Also delete their chats with your assistant
        </Checkbox>
      </Modal>
    </div>
  );
}
