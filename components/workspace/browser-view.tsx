"use client";

/**
 * Browser view for the workspace panel (feature `browser`). Paints the shared
 * server-side Chromium's screencast frames onto a canvas and forwards mouse,
 * wheel, keyboard, and paste back over /api/browser. Everyone viewing the same
 * profile sees and drives the same tabs.
 */
import { useCallback, useEffect, useRef, useState } from "react";

type Tab = { id: number; url: string; title: string; active: boolean };
type AgentEntry = { action: string; detail: string; at: number; needsHuman?: boolean };
type BrowserState = {
  running: boolean;
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  viewport: { width: number; height: number };
  device?: Device | "mine";
  remote?: boolean;
  tabs: Tab[];
  restricted: boolean;
};

type Device = "fit" | "desktop" | "tablet" | "phone";
type SharedTab = { key: string; url: string; title: string };
type PairedBrowser = { id: string; name: string; pairedAt: string; lastUsedAt: string | null; online: boolean; tabs: number };
/** Tab titles without the "(3) " unread counts sites like Instagram prefix. */
const cleanTitle = (t: string) => t.replace(/^\(\d+\+?\)\s*/, "");
const DEVICE_LABELS: Record<Device, string> = { fit: "Fit panel", desktop: "Desktop", tablet: "Tablet", phone: "Phone" };

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

const pairBtn = "flex h-8 shrink-0 items-center rounded-lg border px-3.5 text-[13px] font-semibold transition hover:opacity-85 disabled:opacity-60";
const pairBtnStyle = { borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel, var(--fg-elevated))", color: "var(--fg-text)" } as const;
const btn = "flex h-7 w-7 shrink-0 items-center justify-center rounded transition hover:opacity-70 disabled:opacity-30";
const icon = (d: string, className = "h-3.5 w-3.5") => (
  <svg className={className} fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path d={d} strokeLinecap="round" strokeLinejoin="round" /></svg>
);
const DEVICE_ICONS: Record<Device, string> = {
  fit: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  desktop: "M3 4h18v12H3zM8 20h8M12 16v4",
  tablet: "M5 3h14v18H5zM11 18h2",
  phone: "M7 3h10v18H7zM11 18h2",
};
/** "Server" green and "My Chrome" blue, so whose browser this is reads at a glance. */
const OK = "#2e9d4f";
const MINE = "#2f6fde";
const MINE_BG = "color-mix(in oklab, #2f6fde 14%, transparent)";
const menuBox = "fixed z-50 max-w-[90vw] min-w-[260px] rounded-lg border p-1 text-xs shadow-lg";
const menuStyle = { background: "var(--fg-elevated)", borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" } as const;
const menuItem = "flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition hover:bg-[var(--fg-accent-subtle-bg)]";

/** How long after an agent action the view still shows it as driving. */
const DRIVING_MS = 5000;

export function BrowserView({ profile = "default", agentName = "The agent" }: { profile?: string; agentName?: string }) {
  const wsRef = useRef<WebSocket | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<BrowserState | null>(null);
  const [status, setStatus] = useState<"connecting" | "open" | "closed">("connecting");
  const [error, setError] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [editingAddress, setEditingAddress] = useState(false);
  const [hasFrame, setHasFrame] = useState(false);
  const [reconnect, setReconnect] = useState(0);
  const [cursor, setCursor] = useState("default");
  const [log, setLog] = useState<AgentEntry[]>([]);
  const [userControl, setUserControl] = useState(false);
  const [needsHuman, setNeedsHuman] = useState<string | null>(null);
  const [pointer, setPointer] = useState<{ x: number; y: number; at: number } | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const viewportRef = useRef({ width: 1280, height: 800 });
  const [stageSize, setStageSize] = useState<{ width: number; height: number } | null>(null);
  // "My Chrome": tabs shared from the user's own browser through the extension.
  const [shared, setShared] = useState<{ enabled: boolean; tabs: SharedTab[]; browsers: PairedBrowser[] }>({ enabled: false, tabs: [], browsers: [] });
  const retries = useRef(0);
  const [source, setSource] = useState<string | null>(null);
  const [pairCode, setPairCode] = useState<string | null>(null);
  const [pairOpen, setPairOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const agentLower = agentName === "The agent" ? "the agent" : agentName;
  const [menu, setMenu] = useState<null | "source" | "device">(null);
  // Menus are position:fixed at the bar, so a short Browser view doesn't clip them.
  const [menuAt, setMenuAt] = useState<{ top: number; left: number; right: number } | null>(null);
  const toggleMenu = (m: "source" | "device") => {
    const r = barRef.current?.getBoundingClientRect();
    if (r) setMenuAt({ top: r.bottom + 4, left: r.left, right: window.innerWidth - r.right });
    setMenu((cur) => (cur === m ? null : m));
  };
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => { if (barRef.current && !barRef.current.contains(e.target as Node)) setMenu(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setMenu(null); } };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [menu]);

  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const r = await fetch(`/api/browser/remote?profile=${encodeURIComponent(profile)}`);
        if (!r.ok || stop) return;
        const d = (await r.json()) as { enabled: boolean; tabs: SharedTab[]; target: string | null; browsers?: PairedBrowser[] };
        setShared((prev) => {
          // A newly shared tab means pairing worked: close the pairing panel.
          if ((d.tabs || []).some((t) => !prev.tabs.some((p) => p.key === t.key))) setPairOpen(false);
          return { enabled: !!d.enabled, tabs: d.tabs || [], browsers: d.browsers || [] };
        });
        // Follow the server's pick (another viewer, or the tab going away).
        setSource((cur) => (cur === (d.target ?? null) ? cur : d.target ?? null));
      } catch { /* offline; try again next tick */ }
    };
    void load();
    const t = setInterval(load, 4000);
    return () => { stop = true; clearInterval(t); };
  }, [profile]);

  const pickSource = (key: string | null) => {
    setSource(key);
    setHasFrame(false);
    void fetch("/api/browser/remote", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ profile, key }) }).catch(() => {});
  };
  const startPairing = async () => {
    setPairOpen(true);
    setPairCode(null);
    try {
      const r = await fetch("/api/browser/pair", { method: "POST" });
      const d = (await r.json()) as { code?: string; error?: string };
      setPairCode(d.code ?? null);
      if (!d.code) setError(d.error || "Couldn't make a pairing code.");
    } catch { setError("Couldn't make a pairing code."); }
  };

  const send = useCallback((msg: object) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }, []);

  useEffect(() => {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/browser?profile=${encodeURIComponent(profile)}${source ? `&remote=${encodeURIComponent(source)}` : ""}`);
    ws.binaryType = "blob";
    wsRef.current = ws;
    let latest: Blob | null = null;
    let painting = false;
    const paint = async () => {
      if (painting) return;
      painting = true;
      while (latest) {
        const blob = latest;
        latest = null;
        try {
          const bmp = await createImageBitmap(blob);
          const canvas = canvasRef.current;
          if (canvas) {
            if (canvas.width !== bmp.width || canvas.height !== bmp.height) { canvas.width = bmp.width; canvas.height = bmp.height; }
            canvas.getContext("2d")?.drawImage(bmp, 0, 0);
            setHasFrame(true);
          }
          bmp.close();
        } catch { /* a truncated frame; the next one replaces it */ }
      }
      painting = false;
    };
    ws.onopen = () => { setStatus("open"); setError(null); retries.current = 0; };
    ws.onclose = () => {
      // A shared tab drops when its extension reconnects; come back on our own a few times.
      if (source && retries.current < 5 && wsRef.current === ws) {
        retries.current += 1;
        setStatus("connecting");
        setTimeout(() => setReconnect((n) => n + 1), 1500 * retries.current);
        return;
      }
      setStatus("closed");
    };
    ws.onmessage = (ev) => {
      if (ev.data instanceof Blob) { latest = ev.data; void paint(); return; }
      let msg: { type?: string; message?: string } & Partial<BrowserState>;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.type === "state") {
        const s = msg as BrowserState;
        viewportRef.current = s.viewport;
        setState(s);
      } else if (msg.type === "clipboard" && typeof (msg as { text?: unknown }).text === "string") {
        const text = (msg as { text: string }).text;
        if (text) void navigator.clipboard?.writeText(text).catch(() => {});
      } else if (msg.type === "agent") {
        const entry = (msg as unknown as { entry: AgentEntry }).entry;
        setLog((l) => [...l.slice(-49), entry]);
        setNow(Date.now());
      } else if (msg.type === "agent-log") {
        const m = msg as unknown as { entries: AgentEntry[]; userControl: boolean };
        setLog(m.entries || []);
        setUserControl(!!m.userControl);
      } else if (msg.type === "control") {
        setUserControl(!!(msg as unknown as { userControl: boolean }).userControl);
      } else if (msg.type === "needs-human") {
        setNeedsHuman(String((msg as unknown as { reason: string }).reason || "Your turn"));
      } else if (msg.type === "agent-pointer") {
        const m = msg as unknown as { x: number; y: number };
        setPointer({ x: m.x, y: m.y, at: Date.now() });
      } else if (msg.type === "cursor" && typeof (msg as { cursor?: unknown }).cursor === "string") {
        setCursor((msg as { cursor: string }).cursor);
      } else if (msg.type === "error" && msg.message) {
        setError(msg.message);
      }
    };
    return () => { ws.close(); wsRef.current = null; };
  }, [profile, source, reconnect]);

  // Re-render while an agent action or click marker is fresh, so they fade on time.
  const lastAt = log.length ? log[log.length - 1].at : 0;
  useEffect(() => {
    const until = Math.max(lastAt + DRIVING_MS, (pointer?.at ?? 0) + 1500);
    if (until <= Date.now()) return;
    const t = setInterval(() => { setNow(Date.now()); if (Date.now() > until) clearInterval(t); }, 500);
    return () => clearInterval(t);
  }, [lastAt, pointer]);
  const driving = !userControl && lastAt > 0 && now - lastAt < DRIVING_MS && log[log.length - 1]?.action !== "needs you";
  const lastEntry = log[log.length - 1];

  // The address bar shows the page's URL unless the user is typing in it.
  const pageAddress = !state || state.url === "about:blank" ? "" : state.url;
  const shownAddress = editingAddress ? address : pageAddress;

  // The server viewport follows the stage size, so frames map 1:1 to CSS pixels.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || status !== "open") return;
    let t: ReturnType<typeof setTimeout> | null = null;
    const ro = new ResizeObserver(() => {
      if (t) clearTimeout(t);
      t = setTimeout(() => {
        const r = stage.getBoundingClientRect();
        if (r.width > 50 && r.height > 50) {
          setStageSize({ width: r.width, height: r.height });
          send({ type: "resize", width: Math.round(r.width), height: Math.round(r.height) });
        }
      }, 150);
    });
    ro.observe(stage);
    return () => { ro.disconnect(); if (t) clearTimeout(t); };
  }, [status, send]);

  const toPage = (e: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const r = canvas.getBoundingClientRect();
    const vp = viewportRef.current;
    return { x: ((e.clientX - r.left) / r.width) * vp.width, y: ((e.clientY - r.top) / r.height) * vp.height };
  };
  const currentDevice: Device = state?.device && state.device !== "mine" ? state.device : "fit";
  // Narrow panels: the source chip shrinks to its colored dot.
  const compact = !!stageSize && stageSize.width < 420;
  const activeShared = source ? shared.tabs.find((t) => t.key === source) ?? null : null;
  const sourceLabel = activeShared ? `My Chrome: ${cleanTitle(activeShared.title) || activeShared.url}` : "Server browser";
  const disconnectBrowser = async (b: PairedBrowser) => {
    if (!window.confirm(`Disconnect ${b.name}? Its pairing code stops working, and you'd pair it again to share tabs from it.`)) return;
    await fetch(`/api/browser/remote?browser=${encodeURIComponent(b.id)}`, { method: "DELETE" }).catch(() => {});
    setShared((s) => ({ ...s, browsers: s.browsers.filter((x) => x.id !== b.id) }));
  };
  // A fixed device is shown whole and centered (never scaled up); "fit" fills the panel.
  const fixedDevice = !!state?.device && state.device !== "fit";
  const screenBox = (() => {
    if (!fixedDevice || !stageSize || !state) return { width: "100%", height: "100%" };
    const k = Math.min(1, (stageSize.width - 16) / state.viewport.width, (stageSize.height - 16) / state.viewport.height);
    return { width: Math.max(1, Math.floor(state.viewport.width * k)), height: Math.max(1, Math.floor(state.viewport.height * k)) };
  })();
  const buttonName = (b: number) => (b === 2 ? "right" : b === 1 ? "middle" : "left");
  // CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. Cmd on a Mac acts as Ctrl on the Linux browser.
  const mods = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
    (e.altKey ? 1 : 0) | (e.ctrlKey || (isMac && e.metaKey) ? 2 : 0) | (!isMac && e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

  // Wheel needs a non-passive listener to stop the panel from scrolling instead.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const scale = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      send({ type: "wheel", ...toPage(e), dx: e.deltaX * scale, dy: e.deltaY * scale, modifiers: mods(e) });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [send]);

  const lastMove = useRef(0);
  // Keys whose keydown reached the page; anything still held is released when focus leaves the stage.
  const keysDown = useRef(new Set<string>());
  const releaseKeys = () => {
    if (!keysDown.current.size) return;
    keysDown.current.clear();
    send({ type: "release-keys" });
  };
  const mapKey = (key: string) => (isMac && key === "Meta" ? "Control" : key);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <button aria-label="Back" className={btn} disabled={!state?.canGoBack} onClick={() => send({ type: "back" })} style={{ color: "var(--fg-text-muted)" }} title="Back" type="button">{icon("M15 18l-6-6 6-6")}</button>
        <button aria-label="Forward" className={btn} disabled={!state?.canGoForward} onClick={() => send({ type: "forward" })} style={{ color: "var(--fg-text-muted)" }} title="Forward" type="button">{icon("M9 6l6 6-6 6")}</button>
        <button aria-label="Reload" className={btn} onClick={() => send({ type: "reload" })} style={{ color: "var(--fg-text-muted)" }} title="Reload" type="button">{icon("M4 4v6h6M20 20v-6h-6M5 15a7 7 0 0012 3M19 9A7 7 0 007 6")}</button>
        <div ref={barRef} className="relative flex h-7 min-w-0 flex-1 items-center gap-1 rounded-md border pl-1 pr-0.5" style={{ background: "var(--fg-input-bg, var(--fg-elevated))", borderColor: "var(--fg-elevated-border)" }}>
          {shared.enabled && (
            <button
              aria-expanded={menu === "source"}
              aria-haspopup="menu"
              aria-label={`Browser: ${sourceLabel}. Change`}
              className="flex h-5 max-w-[150px] shrink-0 items-center gap-1.5 rounded-full px-2 text-[11px] font-medium transition hover:opacity-80"
              onClick={() => toggleMenu("source")}
              style={{ background: activeShared ? MINE_BG : "var(--fg-accent-subtle-bg)", color: activeShared ? MINE : "var(--fg-text)" }}
              title={activeShared ? "Your own Chrome: the agent acts as you here" : "This server's browser (this workspace's own profile)"}
              type="button"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: activeShared ? MINE : OK }} />
              {!compact && <span className="truncate">{activeShared ? "My Chrome" : "Server"}</span>}
              {!compact && icon("M6 9l6 6 6-6", "h-3 w-3 shrink-0 opacity-60")}
            </button>
          )}
          <form
            className="min-w-0 flex-1"
            onSubmit={(e) => { e.preventDefault(); setError(null); send({ type: "navigate", url: shownAddress }); setEditingAddress(false); (document.activeElement as HTMLElement | null)?.blur(); }}
          >
            <input
              ref={addressRef}
              aria-label="Address"
              className="w-full bg-transparent px-1 py-1 text-xs outline-none"
              onBlur={() => setEditingAddress(false)}
              onChange={(e) => { setAddress(e.target.value); setEditingAddress(true); }}
              onFocus={(e) => { setAddress(pageAddress); setEditingAddress(true); e.currentTarget.select(); }}
              placeholder="Search or enter address"
              spellCheck={false}
              style={{ color: "var(--fg-text)" }}
              value={shownAddress}
            />
          </form>
          {!state?.remote && (
            <button
              aria-expanded={menu === "device"}
              aria-haspopup="menu"
              aria-label={`Screen size: ${DEVICE_LABELS[currentDevice]}. Change`}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded transition hover:opacity-70"
              onClick={() => toggleMenu("device")}
              style={{ color: currentDevice === "fit" ? "var(--fg-text-dim)" : "var(--fg-accent)" }}
              title={`Screen size: ${DEVICE_LABELS[currentDevice]}`}
              type="button"
            >
              {icon(DEVICE_ICONS[currentDevice])}
            </button>
          )}
          {menu === "source" && (
            <div className={menuBox} role="menu" style={{ ...menuStyle, top: menuAt?.top, left: menuAt?.left }}>
              <button className={menuItem} onClick={() => { pickSource(null); setMenu(null); }} role="menuitemradio" aria-checked={!activeShared} type="button">
                <span className="mt-1 h-2 w-2 shrink-0 rounded-full" style={{ background: OK }} />
                <span className="min-w-0"><span className="block font-medium">Server browser</span><span className="block text-[11px]" style={{ color: "var(--fg-text-dim)" }}>Runs on the server, with this workspace&apos;s own logins</span></span>
              </button>
              {shared.tabs.map((t) => (
                <button key={t.key} className={menuItem} onClick={() => { pickSource(t.key); setMenu(null); }} role="menuitemradio" aria-checked={source === t.key} type="button">
                  <span className="mt-1 h-2 w-2 shrink-0 rounded-full" style={{ background: MINE }} />
                  <span className="min-w-0"><span className="block truncate font-medium">My Chrome: {cleanTitle(t.title) || t.url || "Tab"}</span><span className="block text-[11px]" style={{ color: "var(--fg-text-dim)" }}>Your own browser, signed in as you</span></span>
                </button>
              ))}
              <div className="mx-2 my-1 h-px" style={{ background: "var(--fg-elevated-border)" }} />
              {shared.browsers.length > 0 && (
                <>
                  <div className="px-2.5 pb-0.5 pt-1 text-[10px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>Paired browsers</div>
                  {shared.browsers.map((b) => (
                    <div key={b.id} className="flex items-center gap-2.5 rounded-md px-2.5 py-1.5">
                      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: b.online ? MINE : "var(--fg-text-dim)", opacity: b.online ? 1 : 0.5 }} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{b.name}</span>
                        <span className="block text-[11px]" style={{ color: "var(--fg-text-dim)" }}>{b.online ? `Online · ${b.tabs} shared tab${b.tabs === 1 ? "" : "s"}` : b.lastUsedAt ? `Offline · last seen ${new Date(`${b.lastUsedAt.replace(" ", "T")}Z`).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "Never connected"}</span>
                      </span>
                      <button className="shrink-0 rounded px-1.5 py-0.5 text-[11px] underline transition hover:opacity-70" onClick={() => void disconnectBrowser(b)} style={{ color: "var(--fg-text-muted)" }} type="button">Disconnect</button>
                    </div>
                  ))}
                  <div className="mx-2 my-1 h-px" style={{ background: "var(--fg-elevated-border)" }} />
                </>
              )}
              <button className={menuItem} onClick={() => { setMenu(null); void startPairing(); }} role="menuitem" type="button">
                {icon("M10 13a5 5 0 007 0l3-3a5 5 0 00-7-7l-1 1M14 11a5 5 0 00-7 0l-3 3a5 5 0 007 7l1-1", "mt-0.5 h-3.5 w-3.5 shrink-0")}
                <span className="min-w-0"><span className="block font-medium">{shared.tabs.length ? "Connect another browser…" : "Connect My Chrome…"}</span><span className="block text-[11px]" style={{ color: "var(--fg-text-dim)" }}>Share tabs from your own Chrome, Edge, or Brave</span></span>
              </button>
            </div>
          )}
          {menu === "device" && (
            <div className={menuBox} role="menu" style={{ ...menuStyle, top: menuAt?.top, right: menuAt?.right, minWidth: 170 }}>
              {(Object.keys(DEVICE_LABELS) as Device[]).map((d) => (
                <button key={d} aria-checked={currentDevice === d} className={menuItem} onClick={() => { send({ type: "device", device: d }); setMenu(null); }} role="menuitemradio" type="button">
                  {icon(DEVICE_ICONS[d], "mt-0.5 h-3.5 w-3.5 shrink-0")}
                  <span className="flex-1">{DEVICE_LABELS[d]}</span>
                  {currentDevice === d && <span style={{ color: "var(--fg-accent)" }}>✓</span>}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="relative">
          <button aria-expanded={logOpen} aria-label="Agent actions" className={btn} disabled={!log.length} onClick={() => setLogOpen((v) => !v)} style={{ color: "var(--fg-text-muted)" }} title="What the agent did" type="button">{icon("M12 7v5l3 2M12 3a9 9 0 100 18 9 9 0 000-18z")}</button>
          {logOpen && log.length > 0 && (
            <div className="absolute right-0 top-full z-30 mt-1 max-h-72 w-72 overflow-y-auto rounded-md border py-1 text-[11px] shadow-lg" style={{ background: "var(--fg-elevated)", borderColor: "var(--fg-elevated-border)" }}>
              {[...log].reverse().map((e, i) => (
                <div key={`${e.at}-${i}`} className="flex gap-2 px-3 py-1" style={{ color: e.needsHuman ? "var(--fg-accent)" : "var(--fg-text-muted)" }}>
                  <span className="shrink-0 tabular-nums" style={{ color: "var(--fg-text-dim)" }}>{new Date(e.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })}</span>
                  <span className="min-w-0 break-words"><span className="font-medium" style={{ color: "var(--fg-text)" }}>{e.action}</span> {e.detail}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        <button aria-label="New tab" className={btn} onClick={() => send({ type: "tab", action: "new" })} style={{ color: "var(--fg-text-muted)" }} title="New tab" type="button">{icon("M12 5v14M5 12h14")}</button>
      </div>
      {state && state.tabs.length > 1 && (
        <div className="flex shrink-0 gap-1 overflow-x-auto border-b px-2 py-1" style={{ borderColor: "var(--fg-elevated-border)" }}>
          {state.tabs.map((t) => (
            <div key={t.id} className="flex max-w-[180px] shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11px]" style={t.active ? { background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" } : { color: "var(--fg-text-muted)" }}>
              <button className="min-w-0 truncate text-left" onClick={() => send({ type: "tab", action: "select", id: t.id })} title={t.url} type="button">{t.title || t.url || "New tab"}</button>
              <button aria-label={`Close ${t.title || "tab"}`} className="shrink-0 opacity-60 hover:opacity-100" onClick={() => send({ type: "tab", action: "close", id: t.id })} type="button">×</button>
            </div>
          ))}
        </div>
      )}
      {(needsHuman || userControl || driving) && (
        <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-1 text-[11px]" style={{ background: needsHuman ? "var(--fg-accent)" : "var(--fg-accent-subtle-bg)", color: needsHuman ? "var(--fg-accent-text)" : "var(--fg-text-muted)" }}>
          <span className="min-w-0 truncate">
            {needsHuman
              ? `${agentName} needs you: ${needsHuman}`
              : userControl
                ? `You have control. ${agentName} won't act until you hand back.`
                : `${agentName} is driving: ${lastEntry?.action ?? ""} ${lastEntry?.detail ?? ""}`}
          </span>
          {needsHuman ? (
            <button className="shrink-0 font-medium underline" onClick={() => { setNeedsHuman(null); send({ type: "handback" }); }} type="button">Done</button>
          ) : userControl ? (
            <button className="shrink-0 font-medium underline" onClick={() => send({ type: "handback" })} type="button">Hand back</button>
          ) : (
            <button className="shrink-0 font-medium underline" onClick={() => send({ type: "takeover" })} type="button">Take over</button>
          )}
        </div>
      )}
      {pairOpen && (
        <div className="shrink-0 border-b p-4" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl" style={{ background: MINE_BG, color: MINE }}>{icon(DEVICE_ICONS.desktop, "h-5 w-5")}</div>
            <div className="min-w-0 flex-1">
              <div className="text-[15px] font-semibold" style={{ color: "var(--fg-text)" }}>Use your own Chrome here</div>
              <p className="mt-0.5 text-[13px] leading-snug" style={{ color: "var(--fg-text-muted)" }}>Share a tab from Chrome, Edge, or Brave, and you and {agentLower} can use it together, signed in as you.</p>
            </div>
            <button aria-label="Close" className={btn} onClick={() => setPairOpen(false)} style={{ color: "var(--fg-text-muted)" }} type="button">{icon("M6 18L18 6M6 6l12 12")}</button>
          </div>
          <ol className="mt-3 overflow-hidden rounded-xl border" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
            {[
              { title: "Install the extension", sub: "Unzip it, then Load unpacked at chrome://extensions with Developer mode on.", action: <a className={pairBtn} download href="/api/browser/extension" style={pairBtnStyle}>Get extension</a> },
              {
                title: "Paste your pairing code into it",
                sub: "Click the extension's icon in your toolbar.",
                action: (
                  <button
                    className={pairBtn}
                    disabled={!pairCode}
                    onClick={() => { if (!pairCode) return; void navigator.clipboard?.writeText(pairCode).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2500); }); }}
                    style={{ ...pairBtnStyle, ...(pairCode ? { background: copied ? OK : "var(--fg-accent)", borderColor: copied ? OK : "var(--fg-accent)", color: copied ? "#fff" : "var(--fg-accent-text)" } : {}) }}
                    type="button"
                  >
                    {pairCode ? (copied ? "Copied ✓" : "Copy code") : "Making a code…"}
                  </button>
                ),
              },
              { title: "Click \u201cShare this tab\u201d on any site", sub: "It shows up here right away.", action: <span className="flex shrink-0 items-center gap-1.5 text-[12px]" style={{ color: "var(--fg-text-muted)" }}><span className="h-2 w-2 animate-pulse rounded-full motion-reduce:animate-none" style={{ background: MINE }} />Waiting…</span> },
            ].map((step, i) => (
              <li key={step.title} className="flex items-center gap-3 px-3.5 py-3" style={i ? { borderTop: "1px solid var(--fg-elevated-border)" } : undefined}>
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[12px] font-bold" style={{ background: "var(--fg-accent-subtle-bg)", color: "var(--fg-accent)" }}>{i + 1}</span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-semibold" style={{ color: "var(--fg-text)" }}>{step.title}</div>
                  <div className="text-[12px] leading-snug" style={{ color: "var(--fg-text-muted)" }}>{step.sub}</div>
                </div>
                {step.action}
              </li>
            ))}
          </ol>
          <p className="mt-2.5 flex items-center gap-1.5 text-[11.5px]" style={{ color: "var(--fg-text-dim)" }}>
            {icon("M5 11h14v10H5zM8 11V7a4 4 0 018 0v4", "h-3 w-3 shrink-0")}
            Only tabs you share are reachable. The code works like a password, so don&apos;t paste it anywhere else.
          </p>
        </div>
      )}
      {error && (
        <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-1 text-[11px]" style={{ background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text-muted)" }}>
          <span className="min-w-0 truncate">{error}</span>
          <button className="shrink-0 underline" onClick={() => setError(null)} type="button">Dismiss</button>
        </div>
      )}
      <div
        ref={stageRef}
        className="relative min-h-0 flex-1 overflow-hidden outline-none"
        onKeyDown={(e) => {
          const mod = isMac ? e.metaKey : e.ctrlKey;
          const k = e.key.toLowerCase();
          // Browser-chrome shortcuts act on this view instead of the page.
          if ((mod && k === "l") || e.key === "F6" || (e.altKey && !mod && k === "d")) {
            e.preventDefault();
            releaseKeys();
            addressRef.current?.focus();
            addressRef.current?.select();
            return;
          }
          if ((mod && k === "r") || e.key === "F5") { e.preventDefault(); releaseKeys(); send({ type: "reload" }); return; }
          if ((mod && e.key === "[") || (e.altKey && e.key === "ArrowLeft")) { e.preventDefault(); releaseKeys(); send({ type: "back" }); return; }
          if ((mod && e.key === "]") || (e.altKey && e.key === "ArrowRight")) { e.preventDefault(); releaseKeys(); send({ type: "forward" }); return; }
          if (mod && k === "t") { e.preventDefault(); releaseKeys(); send({ type: "tab", action: "new" }); return; }
          if (mod && k === "w") {
            e.preventDefault();
            releaseKeys();
            const active = state?.tabs.find((t) => t.active);
            if (active && (state?.tabs.length ?? 0) > 1) send({ type: "tab", action: "close", id: active.id });
            return;
          }
          // Let the browser fire a paste event for Ctrl/Cmd+V; it arrives as text below.
          if (mod && k === "v") return;
          // Copy/cut still reach the page; the server also sends back its selection for the local clipboard.
          if (mod && (k === "c" || k === "x")) send({ type: "copy" });
          e.preventDefault();
          keysDown.current.add(mapKey(e.key));
          send({ type: "key", action: "down", key: mapKey(e.key) });
        }}
        onKeyUp={(e) => { e.preventDefault(); keysDown.current.delete(mapKey(e.key)); send({ type: "key", action: "up", key: mapKey(e.key) }); }}
        onBlur={releaseKeys}
        data-key-capture=""
        onPaste={(e) => { e.preventDefault(); const text = e.clipboardData.getData("text"); if (text) send({ type: "text", text }); }}
        style={{ background: "#fff" }}
        tabIndex={0}
      >
        <div className="absolute inset-0 flex items-center justify-center" style={fixedDevice ? { background: "var(--fg-panel)" } : undefined}>
        <div className="relative" style={screenBox}>
        <canvas
          ref={canvasRef}
          className="block h-full w-full"
          onContextMenu={(e) => e.preventDefault()}
          onPointerDown={(e) => { stageRef.current?.focus(); e.currentTarget.setPointerCapture(e.pointerId); send({ type: "mouse", action: "down", ...toPage(e), button: buttonName(e.button), clickCount: e.detail || 1, modifiers: mods(e) }); }}
          onPointerMove={(e) => {
            const now = performance.now();
            if (now - lastMove.current < 16) return;
            lastMove.current = now;
            send({ type: "mouse", action: "move", ...toPage(e), modifiers: mods(e) });
          }}
          onPointerUp={(e) => send({ type: "mouse", action: "up", ...toPage(e), button: buttonName(e.button), clickCount: e.detail || 1, modifiers: mods(e) })}
          style={{ cursor, touchAction: "none" }}
        />
        {pointer && now - pointer.at < 1500 && state && (
          <div
            aria-hidden
            className="pointer-events-none absolute h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2"
            style={{
              left: `${(pointer.x / state.viewport.width) * 100}%`,
              top: `${(pointer.y / state.viewport.height) * 100}%`,
              borderColor: "var(--fg-accent)",
              background: "color-mix(in oklab, var(--fg-accent) 30%, transparent)",
              opacity: 1 - (now - pointer.at) / 1500,
            }}
          />
        )}
        </div>
        </div>
        {(!hasFrame || status !== "open") && (
          <div className="absolute inset-0 flex items-center justify-center p-4 text-center text-xs" style={{ background: "var(--fg-panel)", color: "var(--fg-text-dim)" }}>
            {status === "closed" ? (
              <span>
                Browser disconnected.{" "}
                <button className="underline" onClick={() => { setStatus("connecting"); setHasFrame(false); setReconnect((n) => n + 1); }} type="button">Reconnect</button>
              </span>
            ) : status === "connecting" || !state?.running ? "Starting the browser…" : "Enter an address above."}
          </div>
        )}
      </div>
    </div>
  );
}
