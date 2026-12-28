"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type WebPushState = {
  /** The server has VAPID keys; null until known. */
  configured: boolean | null;
  /** This browser has a push subscription the server knows about. */
  subscribed: boolean;
  /** The browser can do Web Push (service worker + PushManager). */
};

function pushSupported(): boolean {
  return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window;
}

function urlBase64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const padded = (base64 + "=".repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** A random id for this page, so two tabs never overwrite each other's presence. */
let tabIdValue: string | null = null;
export function tabId(): string {
  tabIdValue ??= typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  return tabIdValue;
}

/** Tell the server whether the person is using the app in this tab, so it holds back pushes. */
export function reportPresence(focused: boolean): void {
  fetch("/api/push/presence", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tabId: tabId(), focused }),
    keepalive: true,
  }).catch(() => {});
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration("/");
  return reg ? reg.pushManager.getSubscription() : null;
}

function forgetOnServer(endpoint: string): Promise<unknown> {
  return fetch("/api/push", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint }) }).catch(() => {});
}

/** Drop this browser's push subscription here and on the server; for sign-out, so the next person on this browser doesn't get the last one's pushes. */
export async function dropPushSubscription(): Promise<void> {
  if (!pushSupported()) return;
  try {
    const sub = await currentSubscription();
    if (!sub) return;
    await forgetOnServer(sub.endpoint);
    await sub.unsubscribe();
  } catch { /* already gone */ }
}

async function saveSubscription(sub: PushSubscription): Promise<boolean> {
  const res = await fetch("/api/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ subscription: sub.toJSON() }) });
  return res.ok;
}

/**
 * Web Push for this device (feature notifications.push). `enable` subscribes
 * (notification permission must already be granted), `disable` unsubscribes.
 * While notifications stay on, a subscription the browser still holds is
 * re-sent on load, and one it lost is made again. `notificationsOn` is null
 * until the setting has been read.
 */
export function useWebPush(opts: { featureOn: boolean; notificationsOn: boolean | null; signedIn: boolean }) {
  const { featureOn, notificationsOn, signedIn } = opts;
  const [state, setState] = useState<WebPushState>({ configured: null, subscribed: false });

  const enabling = useRef<Promise<boolean> | null>(null);

  const subscribe = useCallback(async (): Promise<boolean> => {
    try {
      const status = await fetch("/api/push").then((r) => (r.ok ? r.json() : null)) as { configured: boolean; publicKey: string | null } | null;
      setState((s) => ({ ...s, configured: !!status?.configured }));
      if (!status?.configured || !status.publicKey) return false;
      const reg = await navigator.serviceWorker.ready;
      const key = urlBase64ToBytes(status.publicKey);
      let sub = await reg.pushManager.getSubscription();
      // A subscription made with another key can't receive this server's pushes.
      const oldKey = sub?.options.applicationServerKey;
      if (sub && oldKey && !sameBytes(new Uint8Array(oldKey), key)) { await forgetOnServer(sub.endpoint); await sub.unsubscribe(); sub = null; }
      sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const ok = await saveSubscription(sub);
      setState((s) => ({ ...s, subscribed: ok }));
      return ok;
    } catch {
      setState((s) => ({ ...s, subscribed: false }));
      return false;
    }
  }, []);

  // The toggle and the load check can both ask at once; they share one attempt.
  const enable = useCallback((): Promise<boolean> => {
    if (!featureOn || !pushSupported()) return Promise.resolve(false);
    enabling.current ??= subscribe().finally(() => { enabling.current = null; });
    return enabling.current;
  }, [featureOn, subscribe]);

  const disable = useCallback(async () => {
    setState((s) => ({ ...s, subscribed: false }));
    await dropPushSubscription();
  }, []);

  // On load: learn whether push is set up, and keep this device's subscription in step with the toggle.
  useEffect(() => {
    // Wait until this person's notification setting has been read.
    if (!signedIn || !featureOn || notificationsOn === null) return;
    let cancelled = false;
    (async () => {
      const supported = pushSupported();
      const status = await fetch("/api/push").then((r) => (r.ok ? r.json() : null)).catch(() => null) as { configured: boolean } | null;
      if (cancelled) return;
      setState((s) => ({ ...s, configured: !!status?.configured }));
      if (!supported || !status?.configured) return;
      const granted = typeof Notification !== "undefined" && Notification.permission === "granted";
      if (notificationsOn && granted) await enable();
      else if (!notificationsOn) {
        const sub = await currentSubscription().catch(() => null);
        if (sub) await disable();
      }
    })();
    return () => { cancelled = true; };
  }, [signedIn, featureOn, notificationsOn, enable, disable]);

  return { ...state, enable, disable };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
