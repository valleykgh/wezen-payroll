"use client";

import Script from "next/script";
import { useCallback, useEffect, useRef, useState } from "react";

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string;
          action: string;
          theme: "auto";
          callback: (token: string) => void;
          "expired-callback": () => void;
          "error-callback": () => void;
        }
      ) => string;
      reset: (widgetId: string) => void;
      remove: (widgetId: string) => void;
    };
  }
}
export default function TurnstileWidget({
  onVerify,
  resetKey = 0,
}: {
  onVerify: (token: string) => void;
  resetKey?: number;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [widgetId, setWidgetId] = useState<string | null>(null);
  const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || "";

  const renderWidget = useCallback(() => {
    if (!siteKey || !containerRef.current || !window.turnstile) return;
    if (widgetId) {
      try { window.turnstile.remove(widgetId); } catch {}
    }
    containerRef.current.innerHTML = "";
    setWidgetId(window.turnstile.render(containerRef.current, {
      sitekey: siteKey,
      action: "payroll_login",
      theme: "auto",
      callback: onVerify,
      "expired-callback": () => onVerify(""),
      "error-callback": () => onVerify(""),
    }));
  }, [onVerify, siteKey, widgetId]);

  useEffect(() => {
    if (!resetKey || !widgetId || !window.turnstile) return;
    onVerify("");
    try { window.turnstile.reset(widgetId); } catch {}
  }, [resetKey, widgetId, onVerify]);

  if (!siteKey) {
    return <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">Verification is temporarily unavailable.</div>;
  }

  return (
    <>
      <Script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" strategy="afterInteractive" onReady={renderWidget} />
      <div ref={containerRef} />
    </>
  );
}
