import { Fragment, useState, useEffect, useCallback } from 'react';
import { Plus, Edit2, Trash2, Building2, Check, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import useAuthStore from '../../../store/authStore';
import { canEditOrDelete } from '../../../lib/permissions';

// Generic master-list manager (used for Departments and Designations).
// api = { fetch, create, update, remove }; noun = 'Department' | 'Designation'
const MasterListManager = ({ noun, icon: Icon = Building2, api, onChanged }) => {
  const { fetch: fetchDepartments, create: createDepartment, update: updateDepartment, remove: deleteDepartment } = api;
  const { user } = useAuthStore();
  const canModify = canEditOrDelete(user);
  const [departments, setDepartments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState(null); // 'new' | id | null
  const [form, setForm] = useState({ name: '', description: '', is_active: true });
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setDepartments(await fetchDepartments());
    } catch (e) {
      toast.error(`Failed to fetch ${noun.toLowerCase()}s: ` + e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const startAdd = () => { setForm({ name: '', description: '', is_active: true }); setEditingId('new'); };
  const startEdit = (d) => {
    setForm({ name: d.name, description: d.description || '', is_active: d.is_active });
    setEditingId(d.id);
  };
  const cancel = () => setEditingId(null);

  const save = async () => {
    if (!form.name.trim()) return toast.error(`${noun} name is required`);
    setSaving(true);
    try {
      if (editingId === 'new') await createDepartment(form);
      else await updateDepartment(editingId, form);
      toast.success(editingId === 'new' ? `${noun} added` : `${noun} updated`);
      setEditingId(null);
      await load();
      onChanged?.();
    } catch (e) {
      toast.error(e.code === '23505' ? `${noun} already exists` : e.message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (d) => {
    if (!window.confirm(`Delete ${noun.toLowerCase()} "${d.name}"?`)) return;
    try {
      await deleteDepartment(d.id);
      toast.success(`${noun} deleted`);
      await load();
      onChanged?.();
    } catch (e) {
      toast.error(e.message);
    }
  };

  const editor = (
    <tr className="bg-blue-50/40">
      <td className="px-4 py-2">
        <Input autoFocus value={form.name} placeholder={`${noun} name`}
          onChange={(e) => setForm({ ...form, name: e.target.value })} />
      </td>
      <td className="px-4 py-2">
        <Input value={form.description} placeholder="Description (optional)"
          onChange={(e) => setForm({ ...form, description: e.target.value })} />
      </td>
      <td className="px-4 py-2 text-center">
        <label className="inline-flex items-center gap-2 text-xs">
          <input type="checkbox" checked={form.is_active}
            onChange={(e) => setForm({ ...form, is_active: e.target.checked })} />
          Active
        </label>
      </td>
      <td className="px-4 py-2 text-center">
        <div className="flex justify-center gap-1">
          <Button size="icon" variant="ghost" disabled={saving} onClick={save} title="Save"><Check size={16} className="text-emerald-600" /></Button>
          <Button size="icon" variant="ghost" onClick={cancel} title="Cancel"><X size={16} /></Button>
        </div>
      </td>
    </tr>
  );

  return (
    <div className="flex-1 min-h-0 bg-white rounded-xl border border-slate-200 overflow-hidden flex flex-col">
      <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-700">
          <Icon size={18} className="text-primary" /> {noun}s
        </div>
        {canModify && editingId === null && (
          <Button onClick={startAdd} className="gap-2 px-4 font-medium"><Plus size={18} /> Add {noun}</Button>
        )}
      </div>
      <div className="overflow-auto flex-1">
        <table className="w-full text-sm">
          <thead className="bg-slate-50">
            <tr>
              {[noun, 'Description', 'Status', 'Actions'].map((h) => (
                <th key={h} className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider text-left first:w-1/4 last:text-center last:w-28">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {editingId === 'new' && editor}
            {loading ? (
              <tr><td colSpan="4" className="p-10 text-center text-slate-400">Loading departments...</td></tr>
            ) : departments.length === 0 && editingId !== 'new' ? (
              <tr><td colSpan="4" className="p-10 text-center text-slate-400">No {noun.toLowerCase()}s yet. Click "Add {noun}".</td></tr>
            ) : departments.map((d) => (editingId === d.id ? <Fragment key={d.id}>{editor}</Fragment> : (
              <tr key={d.id} className="hover:bg-slate-50/80">
                <td className="px-4 py-3 font-semibold text-slate-900">{d.name}</td>
                <td className="px-4 py-3 text-slate-500">{d.description || '-'}</td>
                <td className="px-4 py-3 text-center">
                  <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-semibold ${d.is_active ? 'bg-emerald-50 text-emerald-700 border border-emerald-100' : 'bg-red-50 text-red-700 border border-red-100'}`}>
                    {d.is_active ? 'ACTIVE' : 'INACTIVE'}
                  </span>
                </td>
                <td className="px-4 py-3 text-center">
                  {canModify && (
                    <div className="flex justify-center gap-1">
                      <Button size="icon" variant="ghost" onClick={() => startEdit(d)} title="Edit"><Edit2 size={16} /></Button>
                      <Button size="icon" variant="ghost" onClick={() => remove(d)} title="Delete"><Trash2 size={16} className="text-red-500" /></Button>
                    </div>
                  )}
                </td>
              </tr>
            )))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export default MasterListManager;
