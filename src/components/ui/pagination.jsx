import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { getPageSizeOptions, resolvePageSize } from '@/lib/pagination';

const Pagination = ({
  currentPage,
  totalPages,
  totalItems,
  startIndex,
  endIndex,
  onPageChange,
  pageSize,
  onPageSizeChange,
  pageSizeOptions = [10, 25, 50, 100],
  className,
}) => {
  const dynamicOptions = onPageSizeChange ? getPageSizeOptions(totalItems, pageSizeOptions) : [];
  const effectiveSize = onPageSizeChange ? resolvePageSize(pageSize, totalItems, pageSizeOptions) : pageSize;

  return (
    <div className={`flex flex-col sm:flex-row items-center justify-between p-4 gap-4 ${className}`}>
      <div className="flex items-center gap-3">
        {onPageSizeChange && (
          <select
            value={effectiveSize}
            onChange={(e) => {
              onPageSizeChange(Number(e.target.value));
              onPageChange(1);
            }}
            className="h-8 px-2 rounded-lg border border-slate-200 bg-white text-slate-700 text-xs font-medium focus:outline-none focus:ring-1 focus:ring-primary"
          >
            {dynamicOptions.map((val) => (
              <option key={val} value={val}>{val}</option>
            ))}
          </select>
        )}
        <p className="text-sm text-slate-500">
          Showing <span className="font-medium text-slate-900">{startIndex}</span> to <span className="font-medium text-slate-900">{endIndex}</span> of <span className="font-medium text-slate-900">{totalItems}</span> results
        </p>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" onClick={() => onPageChange(currentPage - 1)} disabled={currentPage === 1} className="h-9 w-9 border-slate-200">
          <ChevronLeft size={16} className="text-slate-600" />
        </Button>
        <div className="flex items-center gap-1">
          {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
            let pageNum;
            if (totalPages <= 5) pageNum = i + 1;
            else if (currentPage <= 3) pageNum = i + 1;
            else if (currentPage >= totalPages - 2) pageNum = totalPages - 4 + i;
            else pageNum = currentPage - 2 + i;
            return (
              <Button key={pageNum} variant={currentPage === pageNum ? 'default' : 'ghost'} size="icon"
                onClick={() => onPageChange(pageNum)}
                className={`w-9 h-9 text-sm font-medium ${currentPage === pageNum ? 'shadow-sm' : 'text-slate-600'}`}>
                {pageNum}
              </Button>
            );
          })}
        </div>
        <Button variant="outline" size="icon" onClick={() => onPageChange(currentPage + 1)} disabled={currentPage === totalPages} className="h-9 w-9 border-slate-200">
          <ChevronRight size={16} className="text-slate-600" />
        </Button>
      </div>
    </div>
  );
};

export default Pagination;
