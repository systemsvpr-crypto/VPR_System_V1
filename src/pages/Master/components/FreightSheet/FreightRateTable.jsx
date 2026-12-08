import { useState } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { deleteFreightRate } from '@/services/transporterService';
import { canEditOrDelete } from '@/lib/permissions';
import { useConfirm } from '@/hooks/useConfirm';
import DataTable from '@/components/DataTable';

const FreightRateTable = ({
  rates, totalItems, loading, onEdit, onDelete, onRefresh, user, searchTerm,
  currentPage, totalPages, itemsPerPage, onPageChange, onItemsPerPageChange,
}) => {
  const confirm = useConfirm();
  const [deletingId, setDeletingId] = useState(null);

  const handleDelete = async (rate) => {
    if (!canEditOrDelete(user)) return toast.error('Permission denied. Only Admins can delete rates.');
    if (onDelete) {
      return onDelete(rate);
    }
    const ok = await confirm({
      title: 'Delete Freight Rate',
      message: `Delete freight rate for "${rate.transporters?.name || 'Unknown'}" → ${rate.city}? This action cannot be undone.`,
      variant: 'danger',
      confirmText: 'Delete',
      cancelText: 'Cancel',
    });
    if (!ok) return;
    setDeletingId(rate.rate_id);
    try {
      await deleteFreightRate(rate.rate_id);
      toast.success('Rate deleted');
      onRefresh?.();
    } catch (err) {
      toast.error(err.message || 'Failed to delete rate');
    }
    setDeletingId(null);
  };

  if (loading) {
    return (
      <div className="p-8 text-center text-slate-400 text-sm">Loading freight rates...</div>
    );
  }

  if (!rates || rates.length === 0) {
    return (
      <div className="p-12 text-center">
        <div className="text-slate-300 text-4xl mb-3">₹</div>
        <p className="text-slate-500 font-medium text-sm">
          {searchTerm ? `No freight rates matching "${searchTerm}"` : 'No freight rates configured yet'}
        </p>
        <p className="text-slate-400 text-xs mt-1">
          {searchTerm ? 'Try searching by a different term' : 'Add a rate using the "Add Rate" button above'}
        </p>
      </div>
    );
  }

  return (
    <DataTable
      headers={[
        { label: 'Transport Name', className: 'text-left' },
        { label: 'City / Location', className: 'text-left' },
        { label: 'Rate With GST (₹/KG)', className: 'text-right' },
        { label: 'Rate Without GST (₹/KG)', className: 'text-right' },
        { label: 'Actions', className: 'text-center w-20' },
      ]}
      data={rates}
      currentPage={currentPage}
      totalPages={totalPages}
      itemsPerPage={itemsPerPage}
      onPageChange={onPageChange}
      onItemsPerPageChange={onItemsPerPageChange}
      totalResults={totalItems ?? rates.length}
      minWidth="700px"
      renderRow={(rate) => (
        <tr key={rate.rate_id} className="hover:bg-slate-50/60 transition-colors text-xs">
          <td className="px-4 py-3 font-medium text-slate-800">
            {rate.transporters?.name || '—'}
          </td>
          <td className="px-4 py-3 text-slate-600">{rate.city}</td>
          <td className="px-4 py-3 text-right text-slate-800 font-medium">
            ₹{Number(rate.rate_with_gst).toFixed(2)}
          </td>
          <td className="px-4 py-3 text-right text-slate-800 font-medium">
            ₹{Number(rate.rate_without_gst).toFixed(2)}
          </td>
          <td className="px-4 py-3">
            <div className="flex items-center justify-center gap-1">
              <button
                onClick={() => onEdit(rate)}
                className="p-1.5 rounded-md hover:bg-slate-100 text-slate-400 hover:text-slate-700 transition-colors"
                title="Edit rate"
              >
                <Pencil size={14} />
              </button>
              <button
                onClick={() => handleDelete(rate)}
                disabled={deletingId === rate.rate_id}
                className="p-1.5 rounded-md hover:bg-red-50 text-slate-400 hover:text-red-500 transition-colors disabled:opacity-40"
                title="Delete rate"
              >
                <Trash2 size={14} />
              </button>
            </div>
          </td>
        </tr>
      )}
      renderCard={(rate) => (
        <div key={rate.rate_id} className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm flex flex-col gap-3">
          <div className="flex justify-between items-start">
            <div>
              <h4 className="font-semibold text-slate-800">{rate.transporters?.name || '—'}</h4>
              <p className="text-xs text-slate-500 mt-0.5">{rate.city}</p>
            </div>
            <div className="flex items-center gap-1">
              <button onClick={() => onEdit(rate)} className="p-1.5 rounded-md hover:bg-slate-100 text-slate-400 hover:text-slate-700">
                <Pencil size={14} />
              </button>
              <button onClick={() => handleDelete(rate)} disabled={deletingId === rate.rate_id} className="p-1.5 rounded-md hover:bg-red-50 text-slate-400 hover:text-red-500 disabled:opacity-40">
                <Trash2 size={14} />
              </button>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="bg-slate-50 p-2 rounded-lg">
              <span className="text-slate-500 block mb-1">With GST (₹/KG)</span>
              <span className="font-medium text-slate-800">₹{Number(rate.rate_with_gst).toFixed(2)}</span>
            </div>
            <div className="bg-slate-50 p-2 rounded-lg">
              <span className="text-slate-500 block mb-1">Without GST (₹/KG)</span>
              <span className="font-medium text-slate-800">₹{Number(rate.rate_without_gst).toFixed(2)}</span>
            </div>
          </div>
        </div>
      )}
    />
  );
};

export default FreightRateTable;
