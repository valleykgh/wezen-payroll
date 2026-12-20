'use client';

import { useEffect, useState } from 'react';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';
import { apiFetch } from '@/lib/api-client';
import { notificationRoute, type AppRole } from '@/lib/notification-route';

type Alert = { title: string; body: string; route: string };

export function PushRegistration({ role }: { role: AppRole }) {
  const [alert, setAlert] = useState<Alert | null>(null);
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let disposed = false;
    const handles: PluginListenerHandle[] = [];
    async function keep(promise: Promise<PluginListenerHandle>) {
      const handle = await promise;
      if (disposed) await handle.remove();
      else handles.push(handle);
    }
    async function registerPush() {
      // Register listeners before requesting a token; APNs may respond immediately.
      await keep(PushNotifications.addListener('registration', async (token) => {
        try {
          await apiFetch('/api/users/device-tokens', { method: 'POST', body: JSON.stringify({ token: token.value, platform: Capacitor.getPlatform() }) });
        } catch { /* A token can be registered again when the screen remounts. */ }
      }));
      await keep(PushNotifications.addListener('registrationError', () => {}));
      await keep(PushNotifications.addListener('pushNotificationReceived', (notification) => {
        if (disposed) return;
        const title = String(notification.title || 'New staffing alert');
        const body = String(notification.body || 'Open alerts to see the latest update.');
        setAlert({ title, body, route: notificationRoute(role, notification.data, `${title}\n${body}`) });
        window.dispatchEvent(new CustomEvent('wezen-notifications-changed'));
      }));
      await keep(PushNotifications.addListener('pushNotificationActionPerformed', ({ notification }) => {
        if (!disposed) window.location.href = notificationRoute(role, notification.data, `${notification.title || ''}\n${notification.body || ''}`);
      }));
      if (disposed) return;
      let permission = await PushNotifications.checkPermissions();
      if (permission.receive === 'prompt' || permission.receive === 'prompt-with-rationale') permission = await PushNotifications.requestPermissions();
      if (!disposed && permission.receive === 'granted') await PushNotifications.register();
    }
    registerPush().catch(() => { /* Notification failures must not prevent using the app. */ });
    return () => { disposed = true; handles.forEach((handle) => { void handle.remove(); }); };
  }, [role]);

  if (!alert) return null;
  return (
    <aside role="status" aria-live="polite" className="fixed inset-x-3 top-[calc(env(safe-area-inset-top)+0.75rem)] z-50 mx-auto max-w-md rounded-2xl border-2 border-cyan-300 bg-cyan-900 p-4 text-white shadow-2xl">
      <div className="flex items-start gap-3">
        <span aria-hidden="true" className="mt-1 h-3 w-3 shrink-0 rounded-full bg-amber-300 motion-safe:animate-pulse" />
        <div className="min-w-0 flex-1"><h2 className="font-bold">{alert.title}</h2><p className="mt-1 text-sm">{alert.body}</p></div>
        <button type="button" aria-label="Dismiss notification" onClick={() => setAlert(null)} className="min-h-11 min-w-11 rounded-xl bg-white/10 text-lg">×</button>
      </div>
      <a href={alert.route} className="mt-3 block rounded-xl bg-white px-4 py-3 text-center text-sm font-bold text-cyan-950">{role === 'facility' ? 'Review update' : 'View update'}</a>
    </aside>
  );
}
