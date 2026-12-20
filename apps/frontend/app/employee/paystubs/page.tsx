"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { apiBase, apiFetch } from "../../lib/api";

type Period = { id: string; periodStart: string; periodEnd: string; payDate: string };
function iso(date: Date) { return date.toISOString().slice(0, 10); }

export default function EmployeePaystubsPage() {
  const now = new Date();
  const [from, setFrom] = useState(`${now.getFullYear()}-01-01`);
  const [to, setTo] = useState(iso(now));
  const [periods, setPeriods] = useState<Period[]>([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function loadRange(rangeFrom = from, rangeTo = to) {
    setLoading(true); setError(""); setMessage("");
    try {
      const result = await apiFetch<{ periods: Period[] }>(`/api/employee/imported-paystubs?from=${rangeFrom}&to=${rangeTo}`);
      setPeriods(result.periods || []);
    } catch (e: any) { setError(e?.message || "Could not load paystubs"); }
    finally { setLoading(false); }
  }

  useEffect(() => { void loadRange(); }, []);

  function setThisMonth() {
    const monthFrom = iso(new Date(now.getFullYear(), now.getMonth(), 1));
    const monthTo = iso(new Date(now.getFullYear(), now.getMonth() + 1, 0));
    setFrom(monthFrom);
    setTo(monthTo);
    void loadRange(monthFrom, monthTo);
  }

  async function download() {
    setLoading(true); setError("");
    try {
      const response = await fetch(`${apiBase()}/api/employee/imported-paystubs/pdf?from=${from}&to=${to}`, { credentials: "include" });
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || "Download failed");
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url; link.download = `wezen-paystubs-${from}-${to}.pdf`; link.click(); URL.revokeObjectURL(url);
    } catch (e: any) { setError(e?.message || "Download failed"); }
    finally { setLoading(false); }
  }

  async function email() {
    setLoading(true); setError(""); setMessage("");
    try {
      const result = await apiFetch<{ email: string; payPeriods: number }>("/api/employee/imported-paystubs/email", { method: "POST", body: JSON.stringify({ from, to }) });
      setMessage(`${result.payPeriods} paystub(s) emailed to ${result.email}.`);
    } catch (e: any) { setError(e?.message || "Email failed"); }
    finally { setLoading(false); }
  }

  const button = { border: 0, borderRadius: 12, padding: "12px 18px", color: "white", fontWeight: 700, cursor: "pointer" } as const;
  const disabled = loading || !periods.length;

  return <main style={{ maxWidth: 960, margin: "0 auto", padding: "28px 24px 48px" }}>
    <Link href="/employee" style={{ color: "#0891b2", fontWeight: 700, textDecoration: "none" }}>← Employee dashboard</Link>
    <h1 style={{ fontSize: 36, lineHeight: 1.15, margin: "18px 0 8px", color: "#0f172a" }}>Generate Paystubs</h1>
    <p style={{ color: "#64748b", fontSize: 17, margin: "0 0 22px" }}>Choose a date range, then download your paystubs or send them to your verified email.</p>
    <section style={{ padding: 26, border: "1px solid #cbd5e1", borderRadius: 20, background: "white", boxShadow: "0 8px 24px rgba(15, 23, 42, 0.06)" }}>
      <h2 style={{ margin: 0, color: "#0f172a", fontSize: 20 }}>Select pay period dates</h2>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 16, alignItems: "end", marginTop: 18 }}>
        <label style={{ color: "#334155", fontWeight: 700 }}>From
          <input aria-label="From date" type="date" value={from} onChange={(e) => setFrom(e.target.value)} style={{ display: "block", width: "100%", marginTop: 7, padding: "12px 14px", border: "1px solid #cbd5e1", borderRadius: 12, color: "#0f172a", background: "white" }}/>
        </label>
        <label style={{ color: "#334155", fontWeight: 700 }}>To
          <input aria-label="To date" type="date" value={to} onChange={(e) => setTo(e.target.value)} style={{ display: "block", width: "100%", marginTop: 7, padding: "12px 14px", border: "1px solid #cbd5e1", borderRadius: 12, color: "#0f172a", background: "white" }}/>
        </label>
        <button onClick={setThisMonth} disabled={loading} style={{ ...button, background: "#0f172a", opacity: loading ? .55 : 1 }}>This month</button>
        <button onClick={() => void loadRange()} disabled={loading} style={{ ...button, background: "#0891b2", opacity: loading ? .55 : 1 }}>{loading ? "Loading…" : "Show paystubs"}</button>
      </div>

      {error && <div role="alert" style={{ marginTop: 18, padding: 13, borderRadius: 12, color: "#b91c1c", background: "#fef2f2", border: "1px solid #fecaca" }}>{error}</div>}
      {message && <div style={{ marginTop: 18, padding: 13, borderRadius: 12, color: "#166534", background: "#f0fdf4", border: "1px solid #86efac" }}>{message}</div>}

      <div style={{ marginTop: 22, padding: "16px 18px", borderRadius: 14, background: "#ecfeff", border: "1px solid #a5f3fc", color: "#155e75" }}>
        <strong>{periods.length ? `${periods.length} paystub${periods.length === 1 ? "" : "s"} available` : "No paystubs found"}</strong>
        <div style={{ marginTop: 4, fontSize: 14 }}>For the selected range: {from} through {to}</div>
      </div>

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 20 }}>
        <button onClick={download} disabled={disabled} style={{ ...button, minWidth: 170, background: "#0f172a", opacity: disabled ? .45 : 1, cursor: disabled ? "not-allowed" : "pointer" }}>{loading ? "Please wait…" : "Download PDF"}</button>
        <button onClick={email} disabled={disabled} style={{ ...button, minWidth: 170, background: "#0891b2", opacity: disabled ? .45 : 1, cursor: disabled ? "not-allowed" : "pointer" }}>{loading ? "Please wait…" : "Email to me"}</button>
      </div>
      <p style={{ margin: "16px 0 0", color: "#64748b", fontSize: 13 }}>For your privacy, paystubs can only be sent to the verified email on your account.</p>
    </section>
  </main>;
}
