import { useRef, useEffect } from 'react';
import { Package, Edit2, Trash2 } from 'lucide-react';
import { format } from 'date-fns';
import { Button } from '@/components/ui/button';
import DataTable from '@/components/DataTable';
import { formatQty } from '@/lib/qty';
import useAuthStore from '../../../store/authStore';
import { canEditOrDelete } from '@/lib/permissions';

const ProductTable = ({
  products, totalItems, loading, onEdit, onDelete, deletingId = null, searchTerm, stockMap, groupNameMap,
  currentPage, totalPages, itemsPerPage, onPageChange, onItemsPerPageChange,
  selectedIds = new Set(), onToggleSelect, onToggleSelectAll,
}) => {
  const { user } = useAuthStore();
  const userCanEdit = canEditOrDelete(user);
  const showSelection = userCanEdit && typeof onToggleSelect === 'function';

  const selectedVisibleCount = products.filter(p => selectedIds.has(p.product_id)).length;
  const allVisibleSelected = products.length > 0 && selectedVisibleCount === products.length;
  const someVisibleSelected = selectedVisibleCount > 0 && !allVisibleSelected;

  const selectAllRef = useRef(null);
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected;
    }
  }, [someVisibleSelected]);

  if (loading) {
    return (
      <div className="p-12 text-center">
        <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-primary mx-auto mb-3"></div>
        <p className="text-sm text-slate-400">Loading products...</p>
      </div>
    );
  }
  if (totalItems === 0) {
    return (
      <div className="p-12 text-center">
        <div className="w-16 h-16 rounded-2xl bg-slate-50 flex items-center justify-center mx-auto mb-4 border border-slate-100">
          <Package size={32} className="text-slate-300" />
        </div>
        <h3 className="text-base font-semibold text-slate-600 mb-1">No Products Found</h3>
        <p className="text-sm text-slate-400">
          {searchTerm ? 'No products match your search criteria.' : 'Click "Add Product" above to create your first product.'}
        </p>
      </div>
    );
  }

  const renderKey = `${deletingId || ''}|${products.map(p => (selectedIds.has(p.product_id) ? '1' : '0')).join('')}`;

  return (
    <DataTable
      headers={[
        ...(showSelection ? [{
          label: (
            <input
              ref={selectAllRef}
              type="checkbox"
              checked={allVisibleSelected}
              onChange={() => onToggleSelectAll?.()}
              title="Select all products on this page"
              aria-label="Select all products on this page"
              className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer align-middle"
            />
          ),
          className: 'w-10 text-center',
        }] : []),
        'Product Name', 'Unit', 'Size', 'Brand', 'Category', 'Mux', 'Grouping', 'Lead Time', 'Safety Factor', 'Stock', 'Created Date', ...(userCanEdit ? ['Actions'] : [])
      ]}
      data={products}
      renderKey={renderKey}
      currentPage={currentPage}
      totalPages={totalPages}
      itemsPerPage={itemsPerPage}
      onPageChange={onPageChange}
      onItemsPerPageChange={onItemsPerPageChange}
      totalResults={totalItems}
      renderRow={(p) => {
        const isSelected = selectedIds.has(p.product_id);
        return (
        <tr key={p.product_id} className={`hover:bg-slate-50 transition-colors group text-xs ${isSelected ? 'bg-primary/5' : ''}`}>
          {showSelection && (
            <td className="px-4 py-3 text-center">
              <input
                type="checkbox"
                checked={isSelected}
                onChange={() => onToggleSelect(p.product_id)}
                aria-label={`Select ${p.name}`}
                className="w-4 h-4 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer align-middle"
              />
            </td>
          )}
          <td className="px-4 py-3 text-center font-medium text-slate-800">{p.name}</td>
          <td className="px-4 py-3 text-center text-slate-600">{p.unit}</td>
          <td className="px-4 py-3 text-center text-slate-600">{p.product_type || <span className="text-slate-300">—</span>}</td>
          <td className="px-4 py-3 text-center text-slate-600">{p.brand_name || <span className="text-slate-300">—</span>}</td>
          <td className="px-4 py-3 text-center text-slate-600">{p.category || <span className="text-slate-300">—</span>}</td>
          <td className="px-4 py-3 text-center text-slate-600">{p.mux || <span className="text-slate-300">—</span>}</td>
          <td className="px-4 py-3 text-center text-slate-600">{groupNameMap?.[p.group_id] || <span className="text-slate-300">—</span>}</td>
          <td className="px-4 py-3 text-center text-slate-600">{p.lead_time ?? <span className="text-slate-300">—</span>}</td>
          <td className="px-4 py-3 text-center text-slate-600">{p.safety_factor ?? <span className="text-slate-300">—</span>}</td>
          <td className="px-4 py-3 text-center">
            <div className="flex flex-wrap items-center justify-center gap-1.5">
              {stockMap?.[p.product_id]?.length > 0
                ? stockMap[p.product_id].map((s, i) => (
                    <span key={i}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] sm:text-xs font-medium bg-blue-50 text-blue-700 border border-blue-100 whitespace-nowrap">
                      {s.godown_name}: {formatQty(s.current_stock)}
                    </span>
                  ))
                : <span className="text-slate-300 text-xs">—</span>
              }
            </div>
          </td>
          <td className="px-4 py-3 text-center text-slate-400 text-xs">{format(new Date(p.created_at), 'dd/MM/yyyy')}</td>
          {userCanEdit && (
            <td className="px-4 py-3 text-center">
              <div className="flex items-center justify-center gap-1">
                <Button variant="ghost" size="icon" type="button" onClick={() => onEdit(p)}
                  title="Edit Product"
                  className="h-8 w-8 text-slate-400 hover:text-primary hover:bg-primary/5 rounded transition-all">
                  <Edit2 size={15} />
                </Button>
                {onDelete && (
                  <Button variant="ghost" size="icon" type="button" onClick={() => onDelete(p)}
                    disabled={deletingId === p.product_id}
                    title="Delete Product"
                    className="h-8 w-8 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition-all disabled:opacity-40">
                    <Trash2 size={15} />
                  </Button>
                )}
              </div>
            </td>
          )}
        </tr>
        );
      }}
      renderCard={(p) => {
        const isSelected = selectedIds.has(p.product_id);
        return (
        <div key={p.product_id} className={`bg-white p-4 rounded-xl border shadow-sm flex flex-col gap-3 ${isSelected ? 'border-primary ring-1 ring-primary/30 bg-primary/5' : 'border-slate-200'}`}>
          <div className="flex justify-between items-start gap-2">
            <div className="flex items-start gap-2.5 min-w-0">
              {showSelection && (
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => onToggleSelect(p.product_id)}
                  aria-label={`Select ${p.name}`}
                  className="w-4 h-4 mt-0.5 rounded border-slate-300 text-primary focus:ring-primary cursor-pointer shrink-0"
                />
              )}
              <div className="min-w-0">
                <h4 className="font-semibold text-slate-800">{p.name}</h4>
                <p className="text-xs text-slate-500 mt-0.5">{p.product_type} • {p.unit}</p>
              </div>
            </div>
            {userCanEdit && (
              <div className="flex items-center gap-1 shrink-0">
                <Button variant="ghost" size="icon" onClick={() => onEdit(p)} title="Edit Product" className="text-slate-400 hover:text-primary h-8 w-8">
                  <Edit2 size={14} />
                </Button>
                {onDelete && (
                  <Button variant="ghost" size="icon" onClick={() => onDelete(p)} disabled={deletingId === p.product_id} title="Delete Product" className="text-slate-400 hover:text-red-600 hover:bg-red-50 h-8 w-8 disabled:opacity-40">
                    <Trash2 size={14} />
                  </Button>
                )}
              </div>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="bg-slate-50 p-2 rounded-lg">
              <span className="text-slate-500 block mb-1">Brand</span>
              <span className="text-slate-700">{p.brand_name || '—'}</span>
            </div>
            <div className="bg-slate-50 p-2 rounded-lg">
              <span className="text-slate-500 block mb-1">Category</span>
              <span className="text-slate-700">{p.category || '—'}</span>
            </div>
            <div className="bg-slate-50 p-2 rounded-lg">
              <span className="text-slate-500 block mb-1">Mux</span>
              <span className="text-slate-700">{p.mux || '—'}</span>
            </div>
            <div className="bg-slate-50 p-2 rounded-lg">
              <span className="text-slate-500 block mb-1">Grouping</span>
              <span className="text-slate-700">{groupNameMap?.[p.group_id] || '—'}</span>
            </div>
            <div className="bg-slate-50 p-2 rounded-lg">
              <span className="text-slate-500 block mb-1">Lead Time</span>
              <span className="text-slate-700">{p.lead_time ?? '—'}</span>
            </div>
            <div className="bg-slate-50 p-2 rounded-lg">
              <span className="text-slate-500 block mb-1">Safety Factor</span>
              <span className="text-slate-700">{p.safety_factor ?? '—'}</span>
            </div>
            <div className="bg-slate-50 p-2 rounded-lg">
              <span className="text-slate-500 block mb-1">Created</span>
              <span className="text-slate-700">{format(new Date(p.created_at), 'dd/MM/yyyy')}</span>
            </div>
          </div>
          <div className="bg-slate-50 p-2 rounded-lg text-xs">
             <span className="text-slate-500 block mb-1">Stock</span>
             <div className="flex flex-wrap gap-1.5">
              {stockMap?.[p.product_id]?.length > 0
                ? stockMap[p.product_id].map((s, i) => (
                    <span key={i} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] sm:text-xs font-medium bg-blue-50 text-blue-700 border border-blue-100">
                      {s.godown_name}: {formatQty(s.current_stock)}
                    </span>
                  ))
                : <span className="text-slate-300">—</span>
              }
             </div>
          </div>
        </div>
        );
      }}
    />
  );
};

export default ProductTable;
