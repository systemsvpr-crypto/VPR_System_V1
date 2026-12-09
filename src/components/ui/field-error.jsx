import { AlertCircle } from 'lucide-react';

export function FieldError({ message, className = '' }) {
  if (!message) return null;
  return (
    <p className={`text-[11px] text-red-500 mt-1 flex items-center gap-1 leading-tight ${className}`}>
      <AlertCircle size={12} className="shrink-0" />
      <span>{message}</span>
    </p>
  );
}

export const errorInputClass = (hasError) =>
  hasError ? 'border-red-500 focus-visible:ring-red-400 focus:ring-red-400' : '';
