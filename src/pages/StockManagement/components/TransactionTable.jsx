import { useEffect, useRef } from 'react';
import { Filter, Pencil, Trash2 } from 'lucide-react';
import { DatePicker } from '@/components/ui/date-picker';
import {
  Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue,
} from '@/components/ui/Select';
import { Dropdown } from '@/components/ui/dropdown';
import DataTable from '@/components/DataTable';
import { formatQty } from '@/lib/qty';
import useAuthStore from '../../../store/authStore';
import { canEditOrDelete } from '@/lib/permissions';
import { isEditableTxnType } from '../../../services/stockService';

// Transactions are only ever filtered by a real "own" godown, not a
// transporter's auto-created stock-tracking godown — so keep those out of
// the filter dropdown.
const TransactionFilters = ({ filters, onChange, products, godowns }) => (
  <div className="flex flex-col md:flex-row md:items-center gap-3">
    <div className="grid grid-cols-2 md:grid-cols-5 gap-3 w-full">
      <Dropdown className="w-full h-10" value={filters.product_id} onValueChange={(v) => onChange('product_id', v)} options={[{ value: "all", label: "All Products" }, ...products.map(p => ({ value: p.product_id, label: p.name }))]} placeholder="All Products" />
      <Select value={filters.godown_id} onValueChange={(v) => onChange('godown_id', v)}>
        <SelectTrigger className="w-full data-[size=default]:h-10"><SelectValue placeholder="All Godowns" /></SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectLabel>Godowns</SelectLabel>
            <SelectItem value="all">All Godowns</SelectItem>
            {godowns.filter(g => (g.godown_type || 'Own') === 'Own').map(g => <SelectItem key={g.godown_id} value={g.godown_id}>{g.name}</SelectItem>)}
          </SelectGroup>
        </SelectContent>
      </Select>
      <Select value={filters.txn_type} onValueChange={(v) => onChange('txn_type', v)}>
        <SelectTrigger className="w-full data-[size=default]:h-10"><SelectValue placeholder="All Types" /></SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectLabel>Types</SelectLabel>
            <SelectItem value="all">All Types</SelectItem>
            <SelectItem value="OPEN_STOCK">Opening Stock</SelectItem>
            <SelectItem value="IN_FACTORY">Godown IN</SelectItem>
            <SelectItem value="PRODUCTION_IN">Production In</SelectItem>
            <SelectItem value="TRANSFER_IN">Transfer In</SelectItem>
            <SelectItem value="TRANSFER_OUT">Transfer Out</SelectItem>
            <SelectItem value="OUT_GODOWN">Dispatch Out</SelectItem>
            <SelectItem value="PURCHASE_IN">Purchase In</SelectItem>
          </SelectGroup>
        </SelectContent>
      </Select>
      <DatePicker placeholder="From" value={filters.from_date}
        className="w-full h-10"
        onChange={(e) => onChange('from_date', e.target.value)} />
      <DatePicker placeholder="To" value={filters.to_date}
        className="w-full h-10"
        onChange={(e) => onChange('to_date', e.target.value)} />
    </div>
  </div>
);

const canEdit = (type) => isEditableTxnType(type);

// A dispatch (OUT_GODOWN) posts its stock-ledger txn_date on the day it was
// planned/completed (capped at today, per the DB's txn_date <= CURRENT_DATE
// rule) — but the row should still read as the actual Dispatch Date the
// user picked in Dispatch Planning, which lives on the linked dispatch_plans
// row. Falls back to txn_date for every other transaction type (and for any
// OUT_GODOWN row with no linked plan, e.g. a manual Dispatch Out).
const displayDate = (t) => t.dispatch_plans?.dispatch_date || t.txn_date;

const TransactionTable = ({
  transactions, totalItems, searchTerm, loading, onEdit, onDelete,
  currentPage, totalPages, pageSize, onPageChange, onPageSizeChange,
  balances = {}, balanceScope = 'product',
  selectedIds = new Set(), onToggleSelect, onToggleSelectAll,
}) => {
  // Balance = stock after this row: the product's total across all godowns,
  // or — with a godown filter on — its stock in that godown.
  const getBalance = (t) => {
    const b = balances[t.txn_id];
    return b ? (balanceScope === 'godown' ? b.godown : b.product) : null;
  };
  const { user } = useAuthStore();
  const userCanEdit = canEditOrDelete(user);
  const showSelection = typeof onToggleSelect === 'function';

  const editableVisible = transactions.filter((t) => canEdit(t.txn_type));
  const selectedVisibleCount = editableVisible.filter((t) => selectedIds.has(t.txn_id)).length;
  const allVisibleSelected = editableVisible.length > 0 && selectedVisibleCount === editableVisible.length;
  const someVisibleSelected = selectedVisibleCount > 0 && !allVisibleSelected;

  const selectAllRef = useRef(null);
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected;
    }
  }, [someVisibleSelected]);

  if (loading) {
    return (
      <div className="flex flex-col items-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-primary mx-auto mb-3"></div>
        <p className="text-sm text-slate-400">Loading transactions...</p>
      </div>
    );
  }

  if (totalItems === 0) {
    return (
      <div className="flex flex-col items-center gap-2 py-16">
        <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
          <Filter size={32} className="text-slate-300" />
        </div>
        <h3 className="text-base font-semibold text-slate-600 mb-1">No Transactions Found</h3>
        <p className="text-sm text-slate-400">
          {searchTerm ? 'No transactions match your search criteria.' : 'Try adjusting your filters or add a new transaction.'}
        </p>
      </div>
    );
  }

  const renderKey = `${transactions.map((t) => (selectedIds.has(t.txn_id) ? '1' : '0')).join('')}|${balanceScope}|${Object.keys(balances).length}`;

  return (
    <div className="flex-1 flex flex-col">
      <DataTable
        renderKey={renderKey}
        headers={[
          ...(showSelection ? [{
            label: (
              <input
                ref={selectAllRef}
                type="checkbox"
                checked={allVisibleSelected}
                disabled={editableVisible.length === 0}
                onMouseDown={(e) => e.stopPropagation()}
                onChange={(e) => onToggleSelectAll?.(editableVisible, e.target.checked)}
                title="Select all editable rows on this page"
                className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer align-middle"
              />
            ),
            className: 'text-center w-10',
          }] : []),
          { label: 'Date', className: 'text-center' },
          { label: 'Product Name', className: 'text-center' },
          { label: 'Unit', className: 'text-center' },
          { label: 'Godown', className: 'text-center' },
          { label: 'Type', className: 'text-center' },
          { label: 'Lift/Dispatch #', className: 'text-center' },
          { label: 'Customer / Destination', className: 'text-center' },
          { label: 'Qty', className: 'text-center' },
          { label: balanceScope === 'godown' ? 'Balance (Godown)' : 'Balance', className: 'text-center' },
          { label: 'Actions', className: 'text-center w-20' }
        ]}
        data={transactions}
        renderRow={(t) => {
          const editable = canEdit(t.txn_type);
          const isSelected = selectedIds.has(t.txn_id);
          return (
          <tr key={t.txn_id} className={`hover:bg-slate-50 transition-colors group text-xs ${isSelected ? 'bg-blue-50/50' : ''}`}>
            {showSelection && (
              <td className="px-4 py-3 text-center" onMouseDown={(e) => e.stopPropagation()}>
                {editable ? (
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => onToggleSelect(t)}
                    aria-label={`Select transaction ${t.products?.name || ''}`}
                    className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer align-middle"
                  />
                ) : (
                  <span className="text-slate-300">—</span>
                )}
              </td>
            )}
            <td className="px-4 py-3 text-center text-slate-600">{displayDate(t)}</td>
            <td className="px-4 py-3 text-center font-medium text-slate-800">{t.products?.name || '-'}</td>
            <td className="px-4 py-3 text-center">
              {t.products?.unit ? (
                <span className="text-[10px] text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded uppercase font-medium">{t.products.unit}</span>
              ) : (
                <span className="text-slate-300">—</span>
              )}
            </td>
            <td className="px-4 py-3 text-center text-slate-600">{t.godowns?.name || '-'}</td>
            <td className="px-4 py-3 text-center">
              <span className={`text-[10px] sm:text-xs font-medium px-2 py-1 rounded-full ${
                t.txn_type === 'OPEN_STOCK' ? 'bg-purple-50 text-purple-700' :
                t.txn_type === 'IN_FACTORY' ? 'bg-green-50 text-green-700' :
                t.txn_type === 'PRODUCTION_IN' ? 'bg-indigo-50 text-indigo-700' :
                t.txn_type === 'TRANSFER_IN' ? 'bg-blue-50 text-blue-700' :
                t.txn_type === 'TRANSFER_OUT' ? 'bg-amber-50 text-amber-700' :
                t.txn_type === 'OUT_GODOWN' ? 'bg-rose-50 text-rose-700' :
                t.txn_type === 'PURCHASE_IN' ? 'bg-teal-50 text-teal-700' :
                'bg-slate-50 text-slate-600'
              }`}>{t.txn_type === 'IN_FACTORY' ? 'GODOWN IN' : t.txn_type.replace(/_/g, ' ')}</span>
            </td>
            <td className="px-4 py-3 text-center text-slate-500">
              {t.txn_type === 'PURCHASE_IN' ? (t.lifting_number || '—') : (t.dispatch_number || t.lr_number || '—')}
            </td>
            <td className="px-4 py-3 text-center text-slate-600">
              {t.dispatch_plans?.sales_order_items?.sales_orders?.customers?.name || (t.txn_type === 'OUT_GODOWN' ? '—' : '')}
            </td>
            <td className={`px-4 py-3 text-center font-medium tabular-nums ${
              ['OPEN_STOCK','IN_FACTORY','PRODUCTION_IN','TRANSFER_IN','ADJUSTMENT_IN','PURCHASE_IN','PURCHASE_IN(TPT)'].includes(t.txn_type) ? 'text-green-600' : 'text-red-600'
            }`}>
              {['OPEN_STOCK','IN_FACTORY','PRODUCTION_IN','TRANSFER_IN','ADJUSTMENT_IN','PURCHASE_IN','PURCHASE_IN(TPT)'].includes(t.txn_type) ? '+' : '-'}
              {formatQty(t.qty)}
            </td>
            <td className={`px-4 py-3 text-center font-semibold tabular-nums ${getBalance(t) == null ? 'text-slate-300' : getBalance(t) < 0 ? 'text-red-600' : 'text-slate-800'}`}
              title={balanceScope === 'godown' ? 'Stock in this godown after this transaction' : 'Total stock of this product (all godowns) after this transaction'}>
              {getBalance(t) == null ? '—' : formatQty(getBalance(t))}
            </td>
            <td className="px-4 py-3 text-center">
              {editable ? (
                <div className="flex items-center justify-center gap-1">
                  {userCanEdit && (
                  <button
                    type="button"
                    onClick={() => onEdit(t)}
                    className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-400 hover:text-primary transition-colors cursor-pointer"
                    title="Edit transaction"
                  >
                    <Pencil size={15} />
                  </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onDelete(t)}
                    className="p-1.5 rounded-lg hover:bg-red-50 text-slate-400 hover:text-red-600 transition-colors cursor-pointer"
                    title="Delete transaction"
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              ) : (
                <span className="text-slate-300 text-xs">—</span>
              )}
            </td>
          </tr>
          );
        }}
        renderCard={(t) => {
          const editable = canEdit(t.txn_type);
          const isSelected = selectedIds.has(t.txn_id);
          return (
          <div key={t.txn_id} className={`bg-white p-3 rounded-xl border shadow-sm flex flex-col gap-2 ${isSelected ? 'border-primary/50 bg-blue-50/30' : 'border-slate-200'}`}>
            <div className="flex items-start justify-between gap-2">
              <div className="font-semibold text-slate-800 text-xs">{t.products?.name || '-'}</div>
              {showSelection && editable && (
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => onToggleSelect(t)}
                  aria-label={`Select transaction ${t.products?.name || ''}`}
                  className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer shrink-0"
                />
              )}
            </div>
            <div className="text-xs text-slate-500 flex justify-between">
              <span>{displayDate(t)}</span>
              <span className={`font-medium ${
                ['OPEN_STOCK','IN_FACTORY','PRODUCTION_IN','TRANSFER_IN','ADJUSTMENT_IN','PURCHASE_IN','PURCHASE_IN(TPT)'].includes(t.txn_type) ? 'text-green-600' : 'text-red-600'
              }`}>
                {['OPEN_STOCK','IN_FACTORY','PRODUCTION_IN','TRANSFER_IN','ADJUSTMENT_IN','PURCHASE_IN','PURCHASE_IN(TPT)'].includes(t.txn_type) ? '+' : '-'}
                {formatQty(t.qty)}
              </span>
            </div>
            {getBalance(t) != null && (
              <div className="text-xs text-slate-500 flex justify-between">
                <span>Balance</span>
                <span className={`font-semibold ${getBalance(t) < 0 ? 'text-red-600' : 'text-slate-800'}`}>{formatQty(getBalance(t))}</span>
              </div>
            )}
            <div className="flex justify-between items-center mt-1">
              <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${
                t.txn_type === 'OPEN_STOCK' ? 'bg-purple-50 text-purple-700' :
                t.txn_type === 'IN_FACTORY' ? 'bg-green-50 text-green-700' :
                t.txn_type === 'PRODUCTION_IN' ? 'bg-indigo-50 text-indigo-700' :
                t.txn_type === 'TRANSFER_IN' ? 'bg-blue-50 text-blue-700' :
                t.txn_type === 'TRANSFER_OUT' ? 'bg-amber-50 text-amber-700' :
                t.txn_type === 'OUT_GODOWN' ? 'bg-rose-50 text-rose-700' :
                t.txn_type === 'PURCHASE_IN' ? 'bg-teal-50 text-teal-700' :
                'bg-slate-50 text-slate-600'
              }`}>{t.txn_type === 'IN_FACTORY' ? 'GODOWN IN' : t.txn_type.replace(/_/g, ' ')}</span>
              {editable && (
                <div className="flex items-center gap-2">
                  {userCanEdit && <button onClick={() => onEdit(t)} className="p-1 rounded hover:bg-slate-100 text-slate-400"><Pencil size={13} /></button>}
                  <button onClick={() => onDelete(t)} className="p-1 rounded hover:bg-red-50 text-slate-400 hover:text-red-600" title="Delete transaction"><Trash2 size={13} /></button>
                </div>
              )}
            </div>
          </div>
          );
        }}
        currentPage={currentPage}
        totalPages={totalPages}
        itemsPerPage={pageSize}
        onPageChange={onPageChange}
        onItemsPerPageChange={onPageSizeChange}
        totalResults={totalItems}
        itemsPerPageOptions={[50, 100, 200]}
        minWidth="800px"
      />
    </div>
  );
};

export { TransactionFilters, TransactionTable };
