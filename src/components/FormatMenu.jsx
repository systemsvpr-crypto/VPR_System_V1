import React from 'react';
import { FORMAT_XLSX } from '@/lib/spreadsheetIO';

/**
 * Wraps an Export / Download Template button. Everything is Excel-only now,
 * so clicking just calls onSelect('xlsx') - no format picker.
 */
export default function FormatMenu({ onSelect, children, disabled = false }) {
  if (disabled) return children;
  const child = React.Children.only(children);
  return React.cloneElement(child, {
    onClick: (e) => {
      e?.stopPropagation?.();
      onSelect?.(FORMAT_XLSX);
    },
  });
}
