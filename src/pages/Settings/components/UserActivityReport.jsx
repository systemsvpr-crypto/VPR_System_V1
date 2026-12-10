import { useCallback, useEffect, useMemo, useState } from 'react';
import { Search, Clock, Users, LogIn, RefreshCw, Activity } from 'lucide-react';
import toast from 'react-hot-toast';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import DataTable from '@/components/DataTable';
import { fetchUserDailyActivity } from '../../../services/userActivityService';
import { SESSION_EXPIRY_MS } from '../../../store/authStore';

const TZ = 'Asia/Kolkata';

const istToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); // YYYY-MM-DD

const fmtTime = (ts) =>
  ts
    ? new Date(ts).toLocaleTimeString('en-IN', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: true })
    : '—';

const fmtDate = (d) =>
  d
    ? new Date(`${d}T00:00:00`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    : '—';

const fmtDuration = (secs) => {
  const s = Math.max(0, Number(secs) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (!h && !m) return '0m';
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
};

// Online = active within the session window and not logged out since.
const sessionStatus = (row) => {
  const last = row.last_activity_at ? new Date(row.last_activity_at).getTime() : 0;
  const out = row.last_logout_at ? new Date(row.last_logout_at).getTime() : 0;
  if (last && last > out && Date.now() - last < SESSION_EXPIRY_MS) return 'online';
  if (out && out >= last) return 'logged-out';
  return 'no-logout';
};

const userName = (row) => row.users?.full_name || row.users?.username || 'Unknown user';

const StatCard = ({ icon: Icon, label, value }) => (
  <div className="bg-white rounded-xl border border-slate-200 px-4 py-3 flex items-center gap-3">
    <div className="w-9 h-9 rounded-lg bg-blue-50 flex items-center justify-center text-blue-600 shrink-0">
      <Icon size={18} />
    </div>
    <div className="min-w-0">
      <p className="text-xs text-slate-500">{label}</p>
      <p className="text-lg font-semibold text-slate-800 leading-tight">{value}</p>
    </div>
  </div>
);

const LogoutCell = ({ row }) => {
  const status = sessionStatus(row);
  if (status === 'online') {
    return <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full">● Online</span>;
  }
  if (status === 'no-logout') {
    return <span className="text-slate-500" title="Browser was closed without logout; showing last activity">{fmtTime(row.last_activity_at)}*</span>;
  }
  return <span>{fmtTime(row.last_logout_at)}</span>;
};

const UserActivityReport = () => {
  const today = istToday();
  const [fromDate, setFromDate] = useState(today);
  const [toDate, setToDate] = useState(today);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = useState(50);

  const load = useCallback(async () => {
    if (!fromDate || !toDate || fromDate > toDate) {
      toast.error('Select a valid date range');
      return;
    }
    setLoading(true);
    try {
      setRows(await fetchUserDailyActivity({ fromDate, toDate }));
      setCurrentPage(1);
    } catch (err) {
      toast.error(err?.message || 'Failed to load user activity');
    } finally {
      setLoading(false);
    }
  }, [fromDate, toDate]);

  useEffect(() => { load(); }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) =>
      [r.users?.full_name, r.users?.username, r.users?.department, r.users?.designation]
        .some((v) => String(v || '').toLowerCase().includes(q))
    );
  }, [rows, search]);

  const stats = useMemo(() => {
    const users = new Set(filtered.map((r) => r.user_id));
    const totalSecs = filtered.reduce((sum, r) => sum + (r.active_seconds || 0), 0);
    const logins = filtered.reduce((sum, r) => sum + (r.login_count || 0), 0);
    return {
      users: users.size,
      totalSecs,
      avgSecs: filtered.length ? totalSecs / filtered.length : 0,
      logins,
    };
  }, [filtered]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / itemsPerPage));
  const pageRows = filtered.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);

  const cell = 'px-4 py-3 text-sm text-slate-700 text-center whitespace-nowrap';

  return (
    <div className="flex flex-col gap-4 flex-1 min-h-0">
      <div className="flex flex-col lg:flex-row lg:items-end gap-3 shrink-0">
        <div className="flex items-end gap-2">
          <label className="flex flex-col text-xs text-slate-500 gap-1">
            From
            <Input type="date" value={fromDate} max={toDate || today} onChange={(e) => setFromDate(e.target.value)} />
          </label>
          <label className="flex flex-col text-xs text-slate-500 gap-1">
            To
            <Input type="date" value={toDate} min={fromDate} max={today} onChange={(e) => setToDate(e.target.value)} />
          </label>
          <Button variant="outline" onClick={load} className="gap-2" disabled={loading}>
            <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
            Refresh
          </Button>
        </div>
        <div className="relative w-full lg:w-72 lg:ml-auto">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 z-10" size={18} />
          <Input
            placeholder="Search user, department..."
            className="pl-9"
            value={search}
            onChange={(e) => { setSearch(e.target.value); setCurrentPage(1); }}
          />
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 shrink-0">
        <StatCard icon={Users} label="Users active" value={stats.users} />
        <StatCard icon={Clock} label="Total active time" value={fmtDuration(stats.totalSecs)} />
        <StatCard icon={Activity} label="Avg active / user-day" value={fmtDuration(stats.avgSecs)} />
        <StatCard icon={LogIn} label="Total logins" value={stats.logins} />
      </div>

      <div className="flex-1 min-h-0 bg-white rounded-xl border border-slate-200 overflow-hidden flex flex-col">
        {loading ? (
          <div className="p-12 text-center flex-1 flex flex-col justify-center items-center">
            <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-primary mx-auto mb-3"></div>
            <p className="text-sm text-slate-400">Loading activity...</p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-12 text-center flex-1 flex flex-col justify-center items-center">
            <Clock size={32} className="text-slate-300 mb-3" />
            <h3 className="text-base font-semibold text-slate-600 mb-1">No Activity Found</h3>
            <p className="text-sm text-slate-400">No user logged in during the selected dates.</p>
          </div>
        ) : (
          <>
            <DataTable
              headers={['Date', 'User', 'First Login', 'Last Logout', 'Active Time', 'Logins', 'Auto Logouts']}
              data={pageRows}
              minWidth="900px"
              renderRow={(r) => (
                <tr key={r.id}>
                  <td className={cell}>{fmtDate(r.work_date)}</td>
                  <td className="px-4 py-3 text-sm text-left">
                    <p className="font-medium text-slate-800">{userName(r)}</p>
                    <p className="text-xs text-slate-500">
                      {[r.users?.designation, r.users?.department].filter(Boolean).join(' · ') || '—'}
                    </p>
                  </td>
                  <td className={cell}>{fmtTime(r.first_login_at)}</td>
                  <td className={cell}><LogoutCell row={r} /></td>
                  <td className={`${cell} font-semibold text-slate-800`}>{fmtDuration(r.active_seconds)}</td>
                  <td className={cell}>{r.login_count}</td>
                  <td className={cell}>{r.auto_logout_count}</td>
                </tr>
              )}
              renderCard={(r) => (
                <div key={r.id} className="bg-white rounded-xl border border-slate-200 p-4 text-sm flex flex-col gap-2">
                  <div className="flex justify-between gap-2">
                    <div>
                      <p className="font-semibold text-slate-800">{userName(r)}</p>
                      <p className="text-xs text-slate-500">{fmtDate(r.work_date)}</p>
                    </div>
                    <p className="font-semibold text-blue-700">{fmtDuration(r.active_seconds)}</p>
                  </div>
                  <div className="grid grid-cols-2 gap-1 text-xs text-slate-600">
                    <span>First login: {fmtTime(r.first_login_at)}</span>
                    <span>Last logout: <LogoutCell row={r} /></span>
                    <span>Logins: {r.login_count}</span>
                    <span>Auto logouts: {r.auto_logout_count}</span>
                  </div>
                </div>
              )}
              currentPage={currentPage}
              totalPages={totalPages}
              itemsPerPage={itemsPerPage}
              onPageChange={(p) => p >= 1 && p <= totalPages && setCurrentPage(p)}
              onItemsPerPageChange={(v) => { setItemsPerPage(v); setCurrentPage(1); }}
              totalResults={filtered.length}
              itemsPerPageOptions={[50, 100, 200]}
            />
            <p className="px-4 py-2 text-xs text-slate-400 border-t border-slate-100 shrink-0">
              Active time counts only minutes the user was working in the app. * No logout recorded (browser closed); last activity shown.
            </p>
          </>
        )}
      </div>
    </div>
  );
};

export default UserActivityReport;
