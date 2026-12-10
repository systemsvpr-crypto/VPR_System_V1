import React, { useState } from 'react';
import { FileText, FileSpreadsheet } from 'lucide-react';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { FORMAT_CSV, FORMAT_XLSX } from '@/lib/spreadsheetIO';

const OPTIONS = [
  { value: FORMAT_XLSX, label: 'Excel', ext: '.xlsx', Icon: FileSpreadsheet, tone: 'text-emerald-600' },
  { value: FORMAT_CSV, label: 'CSV', ext: '.csv', Icon: FileText, tone: 'text-blue-600' },
];

/**
 * Wraps an existing Export / Download Template button: clicking it opens a
 * small menu to pick Excel or CSV, then calls onSelect(format).
 *
 *   <FormatMenu onSelect={(fmt) => handleExport(fmt)}>
 *     <button>Export</button>
 *   </FormatMenu>
 *
 * The child must be a single element that accepts a ref (a DOM button or a
 * forwardRef component). Its own onClick is ignored — the menu handles it.
 */
export default function FormatMenu({ onSelect, children, disabled = false, align = 'end', title = 'Choose format' }) {
  const [open, setOpen] = useState(false);

  if (disabled) return children;

  const child = React.Children.only(children);
  const trigger = React.cloneElement(child, { onClick: undefined });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align={align} className="z-[10000] w-44 p-1.5 gap-0.5 bg-white" onClick={(e) => e.stopPropagation()}>
        <div className="px-2 pt-0.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">{title}</div>
        {OPTIONS.map(({ value, label, ext, Icon, tone }) => (
          <button
            key={value}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setOpen(false);
              onSelect?.(value);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            <Icon size={14} className={tone} />
            <span className="flex-1">{label}</span>
            <span className="text-[10px] text-slate-400">{ext}</span>
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
