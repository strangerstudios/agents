"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icons } from "./icons";

export type RailItem = {
  id: string;
  label: string;
  icon: ReactNode;
  group: "main" | "admin";
  badge?: number;
  dotColor?: string | null;
  tooltip?: string;
  onSelect: () => void;
};

export const RAIL_WIDTH_LABELED = 192;
export const RAIL_WIDTH_ICONS = 56;

function RailButton({ label, icon, active, labels, badge, dotColor, tooltip, onClick }: {
  label: string;
  icon: ReactNode;
  active?: boolean;
  labels: boolean;
  badge?: number;
  dotColor?: string | null;
  tooltip?: string;
  onClick: () => void;
}) {
  return (
    <button
      aria-current={active ? "page" : undefined}
      aria-label={labels ? undefined : label}
      className={`relative flex h-9 w-full items-center rounded-md text-[13px] transition hover:bg-[var(--fg-accent-subtle-bg)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--fg-accent)] ${labels ? "gap-2.5 px-2.5" : "justify-center"}`}
      onClick={onClick}
      style={{ color: active ? "var(--fg-text)" : "var(--fg-text-muted)", background: active ? "var(--fg-accent-subtle-bg)" : undefined, fontWeight: active ? 500 : 400 }}
      title={tooltip || (labels ? undefined : label)}
      type="button"
    >
      <span className="relative shrink-0">
        {icon}
        {dotColor && !badge && (
          <span
            aria-hidden
            className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ring-1 ring-[var(--fg-panel)]"
            style={{ background: dotColor }}
          />
        )}
      </span>
      {labels && <span className="min-w-0 flex-1 truncate text-left">{label}</span>}
      {!!badge && (labels ? (
        <span className="shrink-0 rounded-full px-1.5 text-[10px] font-semibold leading-4" style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}>{badge > 99 ? "99+" : badge}</span>
      ) : (
        <span className="absolute right-1.5 top-1 min-w-4 rounded-full px-1 text-center text-[9px] font-semibold leading-4" style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}>{badge > 9 ? "9+" : badge}</span>
      ))}
    </button>
  );
}

/**
 * Left rail: destinations, an admin group, settings, the account menu, and a
 * collapse toggle that switches between icons + labels and icons only.
 */
export function Rail({ appName, items, activeId, labels, onToggleLabels, settings, account }: {
  appName: string;
  items: RailItem[];
  activeId: string;
  labels: boolean;
  onToggleLabels: () => void;
  settings: { active: boolean; onSelect: () => void };
  account: { email: string | null; menu: ReactNode };
}) {
  const main = items.filter((i) => i.group === "main");
  const admin = items.filter((i) => i.group === "admin");
  return (
    <nav aria-label="Main" className="flex h-full min-h-0 flex-col border-r" style={{ background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)" }}>
      <div className={`flex h-11 shrink-0 items-center border-b ${labels ? "px-3.5" : "justify-center"}`} style={{ borderColor: "var(--fg-elevated-border)" }}>
        {labels ? (
          <span className="truncate text-xs font-semibold uppercase tracking-[0.18em]" style={{ color: "var(--fg-brand-label)" }}>{appName}</span>
        ) : (
          <span aria-label={appName} className="text-xs font-semibold uppercase" style={{ color: "var(--fg-brand-label)" }}>{appName.trim().charAt(0) || "A"}</span>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2 py-2">
        <div className="space-y-0.5">
          {main.map((item) => (
            <RailButton key={item.id} active={activeId === item.id} badge={item.badge} dotColor={item.dotColor} icon={item.icon} label={item.label} labels={labels} onClick={item.onSelect} tooltip={item.tooltip} />
          ))}
        </div>
        {admin.length > 0 && (
          <>
            <div className={`mb-1 mt-3 border-t pt-2 ${labels ? "px-2.5" : ""}`} style={{ borderColor: "var(--fg-elevated-border)" }}>
              {labels && <div className="text-[10px] uppercase tracking-[0.18em]" style={{ color: "var(--fg-text-dim)" }}>Admin</div>}
            </div>
            <div className="space-y-0.5">
              {admin.map((item) => (
                <RailButton key={item.id} active={activeId === item.id} badge={item.badge} dotColor={item.dotColor} icon={item.icon} label={item.label} labels={labels} onClick={item.onSelect} tooltip={item.tooltip} />
              ))}
            </div>
          </>
        )}
      </div>
      <div className="shrink-0 space-y-0.5 border-t px-2 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <RailButton active={settings.active} icon={Icons.settings} label="Settings" labels={labels} onClick={settings.onSelect} />
        <AccountButton email={account.email} labels={labels}>{account.menu}</AccountButton>
        <button
          aria-expanded={labels}
          aria-label={labels ? "Collapse menu" : "Expand menu"}
          className={`flex h-9 w-full items-center rounded-md text-[13px] transition hover:bg-[var(--fg-accent-subtle-bg)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--fg-accent)] ${labels ? "gap-2.5 px-2.5" : "justify-center"}`}
          onClick={onToggleLabels}
          style={{ color: "var(--fg-text-muted)" }}
          title={labels ? "Collapse menu" : "Expand menu"}
          type="button"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border [&>svg]:h-3 [&>svg]:w-3" style={{ borderColor: "currentColor" }}>{labels ? Icons.chevronLeft : Icons.chevronRight}</span>
          {labels && <span className="truncate">Collapse menu</span>}
        </button>
      </div>
    </nav>
  );
}

function AccountButton({ email, labels, children }: { email: string | null; labels: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setOpen(false); } };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);
  const initial = (email || "?").trim().charAt(0).toUpperCase();
  return (
    <div ref={ref} className="relative">
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={labels ? undefined : "Account"}
        className={`flex h-9 w-full items-center rounded-md text-[13px] transition hover:bg-[var(--fg-accent-subtle-bg)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--fg-accent)] ${labels ? "gap-2.5 px-2.5" : "justify-center"}`}
        onClick={() => setOpen(!open)}
        style={{ color: "var(--fg-text-muted)" }}
        title={labels ? undefined : email || "Account"}
        type="button"
      >
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold" style={{ borderColor: "currentColor" }}>{initial}</span>
        {labels && <span className="min-w-0 flex-1 truncate text-left">{email || "Account"}</span>}
      </button>
      {open && (
        <div
          className={`absolute z-50 min-w-[220px] rounded-lg border py-1 shadow-lg ${labels ? "bottom-full left-0 mb-1" : "bottom-0 left-full ml-2"}`}
          onClick={(e) => { if ((e.target as HTMLElement).closest("[data-close-menu]")) setOpen(false); }}
          role="menu"
          style={{ background: "var(--fg-panel)", borderColor: "var(--fg-elevated-border)" }}
        >
          {email && <div className="truncate px-3 py-2 text-xs" style={{ color: "var(--fg-text-dim)" }}>{email}</div>}
          {children}
        </div>
      )}
    </div>
  );
}

/** A row inside the account menu. Add data-close-menu to close the menu on click. */
export function AccountMenuItem({ icon, label, onClick, hint }: { icon: ReactNode; label: string; onClick?: () => void; hint?: string }) {
  const cls = "flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left text-sm transition hover:bg-[var(--fg-accent-subtle-bg)] md:min-h-0 md:gap-2.5 md:px-3 md:py-2 md:text-xs";
  const body = (
    <>
      <span className="flex w-5 justify-center [&>svg]:h-5 [&>svg]:w-5 md:w-4 md:[&>svg]:h-3.5 md:[&>svg]:w-3.5">{icon}</span>
      <span className="flex-1">{label}</span>
      {hint && <span className="text-[11px]" style={{ color: "var(--fg-text-dim)" }}>{hint}</span>}
    </>
  );
  return <button className={cls} data-close-menu onClick={onClick} role="menuitem" style={{ color: "var(--fg-text)" }} type="button">{body}</button>;
}
