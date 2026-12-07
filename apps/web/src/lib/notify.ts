/**
 * System notifications. The desktop webview (WKWebView) has no Notification API,
 * so the desktop build goes through tauri-plugin-notification; the web build uses
 * the browser's Notification API.
 */
import { isDesktop } from "./platform";

export type NotifyPermission = "granted" | "denied" | "default" | "unsupported";

export async function notificationPermission(): Promise<NotifyPermission> {
  if (isDesktop()) {
    const n = await import("@tauri-apps/plugin-notification");
    return (await n.isPermissionGranted()) ? "granted" : "default";
  }
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

/** Ask for permission if it hasn't been decided yet. Call from a click handler (browsers require a user gesture). */
export async function requestNotifications(): Promise<NotifyPermission> {
  const now = await notificationPermission();
  if (now !== "default") return now;
  if (isDesktop()) {
    const n = await import("@tauri-apps/plugin-notification");
    return (await n.requestPermission()) === "granted" ? "granted" : "denied";
  }
  return Notification.requestPermission();
}

/** Show a notification if allowed. `onClick` runs when the web notification is clicked (desktop: the app is brought forward by the OS). */
export async function notify(title: string, body: string, onClick?: () => void): Promise<boolean> {
  if ((await notificationPermission()) !== "granted") return false;
  if (isDesktop()) {
    const n = await import("@tauri-apps/plugin-notification");
    n.sendNotification({ title, body });
    return true;
  }
  const note = new Notification(title, { body, icon: "/icon.svg" });
  note.onclick = () => {
    window.focus();
    onClick?.();
    note.close();
  };
  return true;
}
