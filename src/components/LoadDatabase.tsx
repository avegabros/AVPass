import { useState, useEffect, useCallback } from 'react';
import { Users, Search, Loader2, AlertCircle, RefreshCw, Phone, UserCheck, CloudDownload, CheckCircle2 } from 'lucide-react';
import { API_URL } from '../types';

export interface ApiEmployee {
  id: string;
  employee_id: string;
  full_name: string;
  emergency_contact_num?: string;
  emergency_contact_person?: string;
  signature?: string;
  picture?: string;
  position?: string;
  department?: string;
  company?: string;
  status?: string;
  employee_status?: string;
  [key: string]: any;
}

interface LoadDatabaseProps {
  employeeDatabase?: any;
  setEmployeeDatabase?: any;
  onEmployeeCountChange?: (count: number) => void;
}

const LIMIT = 100;

const suffixRegex = /\s+(JR\.?|SR\.?|I{2,3}|IV)$/i;

const formatFullName = (emp: any) => {
  let first = (emp.first_name || emp.firstname || '').trim();
  const last = (emp.last_name || emp.lastname || '').trim();
  const middle = (emp.middle_name || emp.middlename || '').trim();
  let suffix = (emp.suffix || emp.suffix_name || '').trim();

  if (!first && !last) return emp.full_name || '';

  const match = first.match(suffixRegex);
  if (match) {
    first = first.replace(suffixRegex, '').trim();
    if (!suffix) {
      suffix = match[0].toUpperCase();
      if (!suffix.endsWith('.') && (suffix === 'JR' || suffix === 'SR')) {
        suffix += '.';
      }
    }
  }

  const mi = middle.trim() ? `${middle.trim().charAt(0).toUpperCase()}.` : '';
  return [first.toUpperCase(), mi, last.toUpperCase(), suffix.toUpperCase()].filter(Boolean).join(' ');
};

export default function LoadDatabase({ setEmployeeDatabase, onEmployeeCountChange }: LoadDatabaseProps) {
  const [employees, setEmployees]         = useState<ApiEmployee[]>([]);
  const [isLoading, setIsLoading]         = useState(true);
  const [isSyncing, setIsSyncing]         = useState(false);
  const [error, setError]                 = useState("");
  const [syncNotice, setSyncNotice]       = useState<string | null>(null);
  const [searchQuery, setSearchQuery]     = useState("");
  const [companyFilter, setCompanyFilter] = useState("");
  const [page, setPage]                   = useState(0);
  const [totalCount, setTotalCount]       = useState(0);
  const [localTotal, setLocalTotal]       = useState(0);
  const [lastSyncedAt, setLastSyncedAt]   = useState<string | null>(null);
  const [isSynced, setIsSynced]           = useState(true);

  const fetchEmployees = useCallback(async (query: string, company: string, pg: number) => {
    setIsLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ order: "asc", sort: "id", limit: LIMIT.toString(), page: pg.toString() });
      if (query.trim()) params.append("search", query.trim());
      if (company.trim()) params.append("company", company.trim());
      const res = await fetch(`${API_URL}/employees?${params}`);
      if (!res.ok) throw new Error(`Server responded with ${res.status}`);
      const data = await res.json();
      const rawList: ApiEmployee[] = Array.isArray(data) ? data : (data.data ?? []);
      const filteredTotal = data.total ?? data.count ?? rawList.length;
      const storedTotal = data.localTotal ?? filteredTotal;
      setEmployees(rawList);
      setTotalCount(filteredTotal);
      setLocalTotal(storedTotal);
      setLastSyncedAt(data.lastSyncedAt ?? null);
      setIsSynced(data.isSynced !== false);
      if (setEmployeeDatabase) setEmployeeDatabase(rawList);
      if (onEmployeeCountChange) onEmployeeCountChange(storedTotal);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unknown error");
      setEmployees([]);
    } finally {
      setIsLoading(false);
    }
  }, [setEmployeeDatabase, onEmployeeCountChange]);

  const handleSync = useCallback(async () => {
    if (isSyncing) return;
    setIsSyncing(true);
    setError("");
    setSyncNotice(null);
    try {
      const res = await fetch(`${API_URL}/employees/sync`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Sync failed (${res.status})`);
      const syncedCount = data.totalCount ?? data.count ?? 0;
      setLastSyncedAt(data.lastSyncedAt ?? new Date().toISOString());
      setIsSynced(true);
      setLocalTotal(syncedCount);
      if (onEmployeeCountChange) onEmployeeCountChange(syncedCount);
      setSyncNotice(
        data.partial
          ? `Synced ${syncedCount.toLocaleString()} employees locally (partial — HRIS pagination stopped early).`
          : `Synced ${syncedCount.toLocaleString()} employees locally from HRIS.`
      );
      setPage(0);
      await fetchEmployees(searchQuery, companyFilter, 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sync failed");
    } finally {
      setIsSyncing(false);
    }
  }, [isSyncing, onEmployeeCountChange, fetchEmployees, searchQuery, companyFilter]);

  useEffect(() => {
    const t = setTimeout(() => fetchEmployees(searchQuery, companyFilter, page), 400);
    return () => clearTimeout(t);
  }, [searchQuery, companyFilter, page, fetchEmployees]);

  const card: React.CSSProperties = { background: "#fff", borderRadius: "16px", border: "1px solid #e2e8f0", boxShadow: "0 1px 4px rgba(0,0,0,0.04)", overflow: "hidden" };
  const th: React.CSSProperties   = { padding: "10px 16px", fontSize: "11px", fontWeight: 700, color: "#94a3b8", textTransform: "uppercase", letterSpacing: "0.8px", textAlign: "left", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", whiteSpace: "nowrap" };
  const td: React.CSSProperties   = { padding: "12px 16px", fontSize: "13px", color: "#0f172a", borderBottom: "1px solid #f1f5f9", verticalAlign: "middle" };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "12px" }}>
        <div>
          <h2 style={{ margin: 0, fontSize: "20px", fontWeight: 800, color: "#0f172a" }}>Employee Directory</h2>
          <p style={{ margin: "2px 0 0", fontSize: "13px", color: "#94a3b8" }}>
            {isSynced
              ? `Local cache · ${localTotal.toLocaleString()} employees${totalCount !== localTotal ? ` (${totalCount.toLocaleString()} matching)` : ""}${lastSyncedAt ? ` · Last synced ${new Date(lastSyncedAt).toLocaleString()}` : ""}`
              : "Not synced yet — click Sync from HRIS to store employees locally"}
          </p>
        </div>
        <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
          <div style={{ position: "relative" }}>
            <Search size={14} style={{ position: "absolute", left: "10px", top: "50%", transform: "translateY(-50%)", color: "#94a3b8", pointerEvents: "none" }} />
            <input type="text" placeholder="Search employees..." value={searchQuery}
              onChange={e => { setSearchQuery(e.target.value); setPage(0); }}
              style={{ paddingLeft: "32px", paddingRight: "12px", paddingTop: "8px", paddingBottom: "8px", border: "1px solid #e2e8f0", borderRadius: "10px", fontSize: "13px", outline: "none", width: "220px", color: "#0f172a", background: "#fff" }} />
          </div>
          <div style={{ position: "relative" }}>
            <Search size={14} style={{ position: "absolute", left: "10px", top: "50%", transform: "translateY(-50%)", color: "#94a3b8", pointerEvents: "none" }} />
            <input type="text" placeholder="Filter by company..." value={companyFilter}
              onChange={e => { setCompanyFilter(e.target.value); setPage(0); }}
              style={{ paddingLeft: "32px", paddingRight: "12px", paddingTop: "8px", paddingBottom: "8px", border: "1px solid #e2e8f0", borderRadius: "10px", fontSize: "13px", outline: "none", width: "200px", color: "#0f172a", background: "#fff" }} />
          </div>
          <button onClick={handleSync} disabled={isSyncing}
            style={{ display: "flex", alignItems: "center", gap: "6px", padding: "8px 14px", border: "none", borderRadius: "10px", background: "linear-gradient(135deg,#667eea,#764ba2)", fontSize: "13px", fontWeight: 700, color: "#fff", cursor: isSyncing ? "default" : "pointer", opacity: isSyncing ? 0.75 : 1, boxShadow: "0 2px 8px rgba(102,126,234,0.3)" }}>
            <CloudDownload size={14} style={isSyncing ? { animation: "pulse 1s ease-in-out infinite" } : undefined} />
            {isSyncing ? "Syncing..." : "Sync from HRIS"}
          </button>
          <button onClick={() => fetchEmployees(searchQuery, companyFilter, page)} disabled={isLoading || isSyncing}
            style={{ display: "flex", alignItems: "center", gap: "6px", padding: "8px 14px", border: "1px solid #e2e8f0", borderRadius: "10px", background: "#fff", fontSize: "13px", fontWeight: 600, color: "#475569", cursor: isLoading || isSyncing ? "default" : "pointer" }}>
            <RefreshCw size={14} style={isLoading ? { animation: "spin 1s linear infinite" } : undefined} /> Reload
          </button>
        </div>
      </div>

      {syncNotice && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", padding: "12px 16px", background: "#ecfdf5", border: "1px solid #a7f3d0", borderRadius: "12px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px", fontWeight: 600, color: "#059669" }}>
            <CheckCircle2 size={16} />
            <span>{syncNotice}</span>
          </div>
          <button onClick={() => setSyncNotice(null)} style={{ border: "none", background: "transparent", color: "#059669", cursor: "pointer", fontSize: "12px", fontWeight: 700 }}>Dismiss</button>
        </div>
      )}

      {error && (
        <div style={{ display: "flex", alignItems: "flex-start", gap: "10px", padding: "14px 16px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "12px" }}>
          <AlertCircle size={16} color="#dc2626" style={{ flexShrink: 0, marginTop: "2px" }} />
          <div>
            <div style={{ fontSize: "13px", fontWeight: 700, color: "#dc2626" }}>Failed to load employees</div>
            <div style={{ fontSize: "12px", color: "#ef4444", marginTop: "2px" }}>{error}</div>
          </div>
        </div>
      )}

      <div style={card}>
        {isLoading && employees.length === 0 ? (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "260px", gap: "12px", color: "#94a3b8" }}>
            <Loader2 size={28} style={{ animation: "spin 1s linear infinite", color: "#667eea" }} />
            <span style={{ fontSize: "13px" }}>Loading local employee directory...</span>
          </div>
        ) : !isSynced && localTotal === 0 ? (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "280px", gap: "10px", color: "#64748b", padding: "24px", textAlign: "center" }}>
            <CloudDownload size={38} color="#667eea" />
            <span style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>No local employee directory cached yet</span>
            <span style={{ fontSize: "12px", color: "#94a3b8", maxWidth: "420px" }}>
              Sync once from HRIS to store employees locally. After that, searches load instantly and you only need to sync when new employees are hired or records are updated.
            </span>
            <button onClick={handleSync} disabled={isSyncing}
              style={{ marginTop: "6px", display: "flex", alignItems: "center", gap: "6px", padding: "9px 18px", border: "none", borderRadius: "10px", background: "linear-gradient(135deg,#667eea,#764ba2)", fontSize: "13px", fontWeight: 700, color: "#fff", cursor: isSyncing ? "default" : "pointer", opacity: isSyncing ? 0.75 : 1 }}>
              <CloudDownload size={14} /> {isSyncing ? "Syncing from HRIS..." : "Sync from HRIS Now"}
            </button>
          </div>
        ) : employees.length === 0 ? (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "260px", gap: "8px", color: "#94a3b8" }}>
            <Users size={36} />
            <span style={{ fontSize: "14px", fontWeight: 600 }}>No employees found</span>
            <span style={{ fontSize: "12px" }}>Try a different search term.</span>
          </div>
        ) : (
          <div style={{ overflowX: "auto", maxHeight: "560px", overflowY: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
              <thead>
                <tr>
                  <th style={th}>#</th>
                  <th style={th}>Employee ID</th>
                  <th style={th}>Full Name</th>
                  <th style={th}>Position</th>
                  <th style={th}>Company</th>
                  <th style={th}>Status</th>
                  <th style={th}><span style={{ display: "flex", alignItems: "center", gap: "4px" }}><Phone size={11}/>Emergency #</span></th>
                  <th style={th}><span style={{ display: "flex", alignItems: "center", gap: "4px" }}><UserCheck size={11}/>Contact Person</span></th>
                  <th style={th}>Photo</th>
                  <th style={th}>Signature</th>
                </tr>
              </thead>
              <tbody>
                {employees.map((emp, idx) => (
                  <tr key={emp.id ?? idx}
                    onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = "#f8fafc"}
                    onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = "#fff"}>
                    <td style={{ ...td, color: "#94a3b8", fontSize: "11px" }}>{page * LIMIT + idx + 1}</td>
                    <td style={{ ...td, fontFamily: "monospace", fontWeight: 700, color: "#667eea", fontSize: "12px" }}>{emp.employee_id || "—"}</td>
                    <td style={{ ...td, fontWeight: 600 }}>{formatFullName(emp) || "—"}</td>
                    <td style={{ ...td, color: "#64748b" }}>{emp.position || <span style={{ color: "#cbd5e1", fontSize: "11px" }}>—</span>}</td>
                    <td style={{ ...td, fontSize: "12px" }}>{emp.company
                      ? <span style={{ background: "#eff6ff", color: "#2563eb", borderRadius: "6px", padding: "2px 8px", fontSize: "11px", fontWeight: 600 }}>{emp.company}</span>
                      : <span style={{ color: "#cbd5e1", fontSize: "11px" }}>—</span>}
                    </td>
                    <td style={td}>{emp.employee_status
                      ? <span style={{ background: ["probationary","regular","casual","fixed term","part-time"].includes((emp.employee_status||"").toLowerCase()) ? "#ecfdf5" : "#fff7ed", color: ["probationary","regular","casual","fixed term","part-time"].includes((emp.employee_status||"").toLowerCase()) ? "#059669" : "#ea580c", borderRadius: "6px", padding: "2px 8px", fontSize: "10px", fontWeight: 700, textTransform: "capitalize" }}>{emp.employee_status}</span>
                      : <span style={{ color: "#cbd5e1", fontSize: "11px" }}>—</span>}
                    </td>
                    <td style={td}>{emp.emergency_contact_num ? <span style={{ fontFamily: "monospace", fontSize: "12px" }}>{emp.emergency_contact_num}</span> : <span style={{ color: "#cbd5e1", fontSize: "11px" }}>—</span>}</td>
                    <td style={{ ...td, color: "#64748b", fontSize: "12px" }}>{emp.emergency_contact_person || <span style={{ color: "#cbd5e1", fontSize: "11px" }}>—</span>}</td>
                    <td style={td}>
                      {emp.picture ? (
                        <a href={emp.picture} target="_blank" rel="noopener noreferrer" style={{ background: "#ecfdf5", color: "#059669", fontSize: "10px", fontWeight: 700, padding: "2px 8px", borderRadius: "20px", textDecoration: "none" }}>
                          ✓ Yes
                        </a>
                      ) : (
                        <span style={{ background: "#f8fafc", color: "#cbd5e1", fontSize: "10px", padding: "2px 8px", borderRadius: "20px" }}>—</span>
                      )}
                    </td>
                    <td style={td}>
                      {emp.signature ? (
                        <a href={emp.signature} target="_blank" rel="noopener noreferrer" style={{ background: "#ecfdf5", color: "#059669", fontSize: "10px", fontWeight: 700, padding: "2px 8px", borderRadius: "20px", textDecoration: "none" }}>
                          ✓ Yes
                        </a>
                      ) : (
                        <span style={{ background: "#f8fafc", color: "#cbd5e1", fontSize: "10px", padding: "2px 8px", borderRadius: "20px" }}>—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {employees.length > 0 && (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 16px", borderTop: "1px solid #f1f5f9", background: "#fafafa" }}>
            <span style={{ fontSize: "12px", color: "#64748b" }}>
              {isLoading ? "Loading..." : `Showing ${page * LIMIT + 1}–${page * LIMIT + employees.length}${totalCount ? ` of ${totalCount.toLocaleString()}` : ""}`}
            </span>
            <div style={{ display: "flex", gap: "6px" }}>
              <button onClick={() => setPage(p => Math.max(0, p - 1))} disabled={page === 0}
                style={{ padding: "6px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: page === 0 ? "#f8fafc" : "#fff", color: page === 0 ? "#cbd5e1" : "#475569", cursor: page === 0 ? "default" : "pointer", fontSize: "12px", fontWeight: 600 }}>
                ← Prev
              </button>
              <button onClick={() => setPage(p => p + 1)} disabled={employees.length < LIMIT}
                style={{ padding: "6px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: employees.length < LIMIT ? "#f8fafc" : "#fff", color: employees.length < LIMIT ? "#cbd5e1" : "#475569", cursor: employees.length < LIMIT ? "default" : "pointer", fontSize: "12px", fontWeight: 600 }}>
                Next →
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}