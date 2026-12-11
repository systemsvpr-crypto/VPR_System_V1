import { useState } from 'react';
import { Edit2, Users, Eye, EyeOff, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import useAuthStore from '../../../store/authStore';
import { canEditOrDelete } from '../../../lib/permissions';

const HeaderCell = ({ children, align = "left" }) => (
  <th className={`px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap text-${align}`}>{children}</th>
);

const EmptyRow = ({ message }) => (
  <tr><td colSpan="6" className="px-4 py-16 text-center">
    <div className="flex flex-col items-center gap-2">
      <div className="w-12 h-12 rounded-xl bg-slate-50 flex items-center justify-center border border-slate-100">
        <Users size={24} className="text-slate-300" />
      </div>
      <p className="text-sm font-medium text-slate-500">{message}</p>
    </div>
  </td></tr>
);

const PasswordValue = ({ password }) => {
  const [visible, setVisible] = useState(false);

  if (!password) {
    return <span className="text-xs text-slate-400">-</span>;
  }

  return (
    <div className="inline-flex items-center justify-center gap-1.5">
      <span
        className={`text-xs font-mono px-2 py-0.5 rounded border whitespace-nowrap ${
          visible
            ? 'text-slate-800 bg-slate-50 border-slate-200 select-all'
            : 'text-slate-400 bg-slate-50/70 border-slate-200/70 tracking-widest select-none'
        }`}
      >
        {visible ? password : '••••••••'}
      </span>
      <button
        type="button"
        onClick={() => setVisible((prev) => !prev)}
        className="p-1 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded transition-colors"
        title={visible ? 'Hide password' : 'Show password'}
        aria-label={visible ? 'Hide password' : 'Show password'}
      >
        {visible ? <EyeOff size={14} /> : <Eye size={14} />}
      </button>
    </div>
  );
};

const UserRow = ({ user, onEdit, onView, onManageAccess }) => {
  const { user: currentUser } = useAuthStore();
  const canModify = canEditOrDelete(currentUser);
  const userPassword = user.password_hash ?? user.password ?? '';

  return (
    <tr className="hover:bg-slate-50/80 transition-colors group">
      <td className="px-4 py-3 text-center">
        <div className="flex items-center justify-center gap-3 text-left">
          <div className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center text-slate-500 font-bold text-xs border border-slate-200 overflow-hidden shrink-0">
            {user.profile_picture ? (
              <img src={user.profile_picture} alt={user.full_name} className="w-full h-full object-cover" />
            ) : user.full_name?.charAt(0).toUpperCase()}
          </div>
          <div className="flex flex-col text-center">
            <div className="font-semibold text-slate-900 text-sm whitespace-nowrap">{user.full_name}</div>
            {user.email && <span className="text-xs text-slate-500">{user.email}</span>}
          </div>
        </div>
      </td>
      <td className="px-4 py-3 text-center">
        <div className="flex flex-col items-center gap-1">
          <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] uppercase font-semibold bg-blue-50 text-blue-700 border border-blue-100">
            {user.role || '-'}
          </span>
          <span className="text-xs text-slate-500 font-medium whitespace-nowrap">{user.designation || '-'}</span>
        </div>
      </td>
      <td className="px-4 py-3 text-center">
        {user.department ? (
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-md text-xs font-medium bg-slate-100 text-slate-700 border border-slate-200 whitespace-nowrap">
            {user.department}
          </span>
        ) : (
          <span className="text-xs text-slate-400">-</span>
        )}
      </td>
      <td className="px-4 py-3 text-center">
        <PasswordValue password={userPassword} />
      </td>
      <td className="px-4 py-3 text-center">
        <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold tracking-wide ${user.is_active ? 'bg-emerald-50 text-emerald-700 border border-emerald-100' : 'bg-red-50 text-red-700 border border-red-100'}`}>
          <span className={`w-1.5 h-1.5 rounded-full ${user.is_active ? 'bg-emerald-500' : 'bg-red-500'}`}></span>
          {user.is_active ? 'ACTIVE' : 'INACTIVE'}
        </span>
      </td>
      <td className="px-4 py-3 text-center">
        <div className="flex items-center justify-center gap-1">
          <Button variant="ghost" size="icon" type="button" onClick={onView || onEdit}
            className="p-1.5 text-slate-400 hover:text-primary hover:bg-primary/5 rounded transition-all" title="View Details">
            <Eye size={16} />
          </Button>
          {onManageAccess && (
            <Button variant="ghost" size="icon" type="button" onClick={onManageAccess}
              className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded transition-all" title="Manage Page Access">
              <ShieldCheck size={16} />
            </Button>
          )}
          {canModify && (
            <Button variant="ghost" size="icon" type="button" onClick={onEdit}
              className="p-1.5 text-slate-400 hover:text-primary hover:bg-primary/5 rounded transition-all" title="Edit User">
              <Edit2 size={16} />
            </Button>
          )}
        </div>
      </td>
    </tr>
  );
};

const MobileUserCard = ({ user, onEdit, onManageAccess }) => {
  const { user: currentUser } = useAuthStore();
  const canModify = canEditOrDelete(currentUser);
  const userPassword = user.password_hash ?? user.password ?? '';

  return (
    <div className="bg-white p-4 rounded-xl border border-slate-200 flex items-start justify-between gap-3">
      <div className="flex items-start gap-3 min-w-0">
        <div className="w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center text-slate-500 font-bold text-sm border border-slate-200 overflow-hidden shrink-0">
          {user.profile_picture ? (
            <img src={user.profile_picture} alt={user.full_name} className="w-full h-full object-cover" />
          ) : user.full_name?.charAt(0).toUpperCase()}
        </div>
        <div className="min-w-0">
          <h3 className="font-semibold text-slate-900 text-sm truncate">{user.full_name}</h3>
          {user.email && <div className="text-xs text-slate-500 truncate">{user.email}</div>}
          <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
            <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] uppercase font-semibold bg-blue-50 text-blue-700 border border-blue-100">{user.role}</span>
            {user.designation && (
              <span className="text-[11px] text-slate-500 font-medium">{user.designation}</span>
            )}
            {user.department && (
              <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-700 border border-slate-200">
                {user.department}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 mt-2">
            <span className="text-[11px] text-slate-400 font-medium">Password:</span>
            <PasswordValue password={userPassword} />
          </div>
        </div>
      </div>
      <div className="flex items-center gap-1 shrink-0">
        {onManageAccess && (
          <Button variant="ghost" size="icon" type="button" onClick={onManageAccess}
            className="text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-full transition-colors" title="Manage Page Access">
            <ShieldCheck size={18} />
          </Button>
        )}
        {canModify && (
          <Button variant="ghost" size="icon" type="button" onClick={onEdit}
            className="text-slate-400 hover:text-primary hover:bg-primary/5 rounded-full transition-colors">
            <Edit2 size={18} />
          </Button>
        )}
      </div>
    </div>
  );
};

export { UserRow, MobileUserCard, EmptyRow, HeaderCell };
