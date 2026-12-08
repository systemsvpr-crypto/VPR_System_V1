import React from 'react';
import { Printer, Factory, Calendar, Boxes } from 'lucide-react';
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { formatQty, roundQty } from '@/lib/qty';

const escapeHtml = (str) =>
  String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const formatDisplayDate = (dateStr) => {
  if (!dateStr) return '—';
  if (/^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
    const [y, m, d] = dateStr.slice(0, 10).split('-');
    return `${d}/${m}/${y}`;
  }
  return dateStr;
};

const printProductionPlanToIframe = ({ items, locationName, planDate, includeInTransit, demandScope }) => {
  if (!items || items.length === 0) return;

  let iframe = document.getElementById('production-plan-print-iframe');
  if (!iframe) {
    iframe = document.createElement('iframe');
    iframe.id = 'production-plan-print-iframe';
    iframe.style.position = 'fixed';
    iframe.style.top = '-9999px';
    iframe.style.left = '-9999px';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = 'none';
    document.body.appendChild(iframe);
  }

  const totalDemand = roundQty(items.reduce((s, i) => s + i.totalDemand, 0));
  const totalStock = roundQty(items.reduce((s, i) => s + i.availableStock, 0));
  const totalMinProd = roundQty(items.reduce((s, i) => s + i.minProductionQty, 0));
  const totalPlanned = roundQty(items.reduce((s, i) => s + i.plannedProdQty, 0));
  const totalWeightKg = roundQty(
    items.reduce((s, i) => {
      if (i.unit === 'KG') return s + i.plannedProdQty;
      if (i.altUnit === 'KG' && i.plannedProdAltQty != null) return s + i.plannedProdAltQty;
      return s;
    }, 0)
  );

  const rowsHtml = items
    .map((item, idx) => {
      const orderSummary = item.lines
        .filter(l => l.shortageQty > 0)
        .map(l => `${escapeHtml(l.orderNumber)} (${escapeHtml(l.partyName)}: ${formatQty(l.shortageQty)})`)
        .join(', ');
      const targetGdn = item.targetGodowns?.length > 0
        ? item.targetGodowns.map(g => escapeHtml(g.godownName)).join(', ')
        : 'Any Own Godown';
      const stockGdn = item.positiveGodownStocks?.length > 0
        ? item.positiveGodownStocks.map(g => `${escapeHtml(g.godownName)}: ${formatQty(g.available)}`).join(', ')
        : '0 stock';
      const altText = item.plannedProdAltQty != null ? `${formatQty(item.plannedProdAltQty)} ${escapeHtml(item.altUnit)}` : '—';
      const incomingText = item.incomingQty > 0 ? `+${formatQty(item.incomingQty)} ${escapeHtml(item.unit)}` : '—';

      return `
        <tr>
          <td class="text-center">${idx + 1}</td>
          <td>
            <div class="prod-name">${escapeHtml(item.productName)}</div>
            <div class="prod-meta">${escapeHtml(item.groupName || '—')}${item.mux ? ` · Pkg: ${escapeHtml(item.mux)}` : ''} · Godown: <strong>${targetGdn}</strong></div>
            <div class="prod-meta">Stock Breakdown: ${stockGdn}</div>
            ${orderSummary ? `<div class="prod-orders">Orders: ${orderSummary}</div>` : ''}
          </td>
          <td class="text-center">${escapeHtml(item.unit)}</td>
          <td class="text-right">${formatQty(item.totalDemand)}</td>
          <td class="text-right">${formatQty(item.availableStock)}</td>
          <td class="text-right">${incomingText}</td>
          <td class="text-right min-prod">${formatQty(item.minProductionQty)}</td>
          <td class="text-right planned-prod"><strong>${formatQty(item.plannedProdQty)}</strong></td>
          <td class="text-right">${altText}</td>
        </tr>
      `;
    })
    .join('');

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8" />
        <title>Production Planning Sheet</title>
        <style>
          @page { size: A4 portrait; margin: 12mm; }
          * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
          body { margin: 0; color: #0f172a; font-size: 11px; }
          .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0f172a; padding-bottom: 10px; margin-bottom: 12px; }
          .company { font-size: 10px; font-weight: 700; letter-spacing: 0.08em; color: #475569; text-transform: uppercase; }
          .title { font-size: 18px; font-weight: 800; margin-top: 2px; }
          .subtitle { font-size: 11px; color: #475569; margin-top: 3px; }
          .meta-right { text-align: right; font-size: 11px; }
          .summary-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; margin-bottom: 12px; }
          .summary-box { border: 1px solid #cbd5e1; border-radius: 6px; padding: 7px 9px; background: #f8fafc; }
          .summary-label { font-size: 9px; text-transform: uppercase; color: #64748b; font-weight: 600; }
          .summary-val { font-size: 14px; font-weight: 800; color: #0f172a; margin-top: 2px; }
          table { width: 100%; border-collapse: collapse; }
          th, td { border: 1px solid #cbd5e1; padding: 6px 7px; vertical-align: top; }
          th { background: #f1f5f9; font-size: 10px; text-transform: uppercase; letter-spacing: 0.03em; color: #334155; font-weight: 700; }
          .text-center { text-align: center; }
          .text-right { text-align: right; font-variant-numeric: tabular-nums; }
          .prod-name { font-weight: 700; color: #0f172a; }
          .prod-meta { font-size: 9.5px; color: #64748b; margin-top: 1px; }
          .prod-orders { font-size: 9.5px; color: #334155; margin-top: 3px; line-height: 1.3; }
          .min-prod { color: #be123c; font-weight: 700; }
          .planned-prod { color: #1d4ed8; font-weight: 700; background: #eff6ff; }
          tfoot td { background: #f8fafc; font-weight: 800; border-top: 2px solid #0f172a; }
        </style>
      </head>
      <body>
        <div class="header">
          <div>
            <div class="company">VPR SYSTEMS ENTERPRISE</div>
            <div class="title">PRODUCTION PLANNING SHEET</div>
            <div class="subtitle">
              Location: <strong>${escapeHtml(locationName)}</strong> ·
              Scope: <strong>${demandScope === 'unplanned_only' ? 'Unplanned Orders Only' : 'All Open Orders'}</strong>
              ${includeInTransit ? ' · Adjusted for In-Transit Stock' : ''}
            </div>
          </div>
          <div class="meta-right">
            <div>Date: <strong>${formatDisplayDate(planDate)}</strong></div>
            <div>Items to Produce: <strong>${items.length}</strong></div>
          </div>
        </div>

        <div class="summary-grid">
          <div class="summary-box">
            <div class="summary-label">Products</div>
            <div class="summary-val">${items.length}</div>
          </div>
          <div class="summary-box">
            <div class="summary-label">Total Demand</div>
            <div class="summary-val">${formatQty(totalDemand)}</div>
          </div>
          <div class="summary-box">
            <div class="summary-label">In Stock</div>
            <div class="summary-val">${formatQty(totalStock)}</div>
          </div>
          <div class="summary-box">
            <div class="summary-label">Min Production</div>
            <div class="summary-val" style="color:#be123c">${formatQty(totalMinProd)}</div>
          </div>
          <div class="summary-box">
            <div class="summary-label">Planned (Kg Eq.)</div>
            <div class="summary-val" style="color:#1d4ed8">${formatQty(totalPlanned)}${totalWeightKg > 0 ? ` (${formatQty(totalWeightKg)} Kg)` : ''}</div>
          </div>
        </div>

        <table>
          <thead>
            <tr>
              <th style="width:28px">#</th>
              <th style="text-align:left">Product &amp; Shortage Orders</th>
              <th style="width:45px">Unit</th>
              <th style="width:62px; text-align:right">Demand</th>
              <th style="width:62px; text-align:right">In Stock</th>
              <th style="width:68px; text-align:right">In Transit</th>
              <th style="width:68px; text-align:right">Min Prod</th>
              <th style="width:68px; text-align:right">Plan Qty</th>
              <th style="width:70px; text-align:right">Alt / Kg</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
          <tfoot>
            <tr>
              <td colspan="3" class="text-right">TOTAL</td>
              <td class="text-right">${formatQty(totalDemand)}</td>
              <td class="text-right">${formatQty(totalStock)}</td>
              <td class="text-right">—</td>
              <td class="text-right min-prod">${formatQty(totalMinProd)}</td>
              <td class="text-right planned-prod">${formatQty(totalPlanned)}</td>
              <td class="text-right">${totalWeightKg > 0 ? `${formatQty(totalWeightKg)} KG` : '—'}</td>
            </tr>
          </tfoot>
        </table>
      </body>
    </html>
  `;

  const doc = iframe.contentWindow.document;
  doc.open();
  doc.write(html);
  doc.close();
  setTimeout(() => {
    iframe.contentWindow.focus();
    iframe.contentWindow.print();
  }, 200);
};

const ProductionPrintModal = ({
  isOpen,
  onClose,
  items = [],
  locationName,
  includeInTransit,
  demandScope,
}) => {
  const today = new Date().toISOString().slice(0, 10);
  const totalMinProd = roundQty(items.reduce((s, i) => s + i.minProductionQty, 0));
  const totalPlanned = roundQty(items.reduce((s, i) => s + i.plannedProdQty, 0));

  return (
    <Modal open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <ModalContent className="max-w-4xl">
        <ModalHeader>
          <div className="flex items-center gap-3 pr-10">
            <div className="p-2 rounded-lg bg-indigo-50 text-indigo-600">
              <Factory size={20} />
            </div>
            <div>
              <h2 className="text-lg font-bold text-slate-800">Production Job Sheet Preview</h2>
              <p className="text-xs text-slate-500 flex items-center gap-2">
                <span className="inline-flex items-center gap-1"><Calendar size={11} /> {formatDisplayDate(today)}</span>
                <span>·</span>
                <span className="inline-flex items-center gap-1"><Boxes size={11} /> {locationName}</span>
                <span>·</span>
                <span>{items.length} item{items.length !== 1 ? 's' : ''}</span>
              </p>
            </div>
          </div>
        </ModalHeader>

        <ModalBody>
          {items.length === 0 ? (
            <div className="py-10 text-center text-sm text-slate-400">
              No items require production under the current filters.
            </div>
          ) : (
            <div className="rounded-xl border border-slate-200 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase text-[10px]">
                    <tr>
                      <th className="px-3 py-2 text-left">#</th>
                      <th className="px-3 py-2 text-left">Product</th>
                      <th className="px-3 py-2 text-left">Godown</th>
                      <th className="px-3 py-2 text-right">Demand</th>
                      <th className="px-3 py-2 text-right">In Stock</th>
                      <th className="px-3 py-2 text-right">Min Prod</th>
                      <th className="px-3 py-2 text-right">Planned</th>
                      <th className="px-3 py-2 text-right">Kg / Bag Eq.</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {items.map((item, idx) => (
                      <tr key={item.productId} className="hover:bg-slate-50/70">
                        <td className="px-3 py-2 text-slate-400">{idx + 1}</td>
                        <td className="px-3 py-2">
                          <div className="font-semibold text-slate-800">{item.productName}</div>
                          <div className="text-[10px] text-slate-400">
                            {item.shortOrdersCount} short order{item.shortOrdersCount !== 1 ? 's' : ''} · {item.parties.join(', ')}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-slate-600">
                          <div className="font-medium">
                            {item.targetGodowns?.length > 0
                              ? item.targetGodowns.map(g => g.godownName).join(', ')
                              : 'Any Own Godown'}
                          </div>
                          {item.positiveGodownStocks?.length > 0 && (
                            <div className="text-[10px] text-emerald-700">
                              Stock: {item.positiveGodownStocks.map(g => `${g.godownName} (${formatQty(g.available)})`).join(', ')}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums">{formatQty(item.totalDemand)} {item.unit}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-600">{formatQty(item.availableStock)} {item.unit}</td>
                        <td className="px-3 py-2 text-right tabular-nums font-bold text-rose-600">{formatQty(item.minProductionQty)} {item.unit}</td>
                        <td className="px-3 py-2 text-right tabular-nums font-bold text-blue-700">{formatQty(item.plannedProdQty)} {item.unit}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-500">
                          {item.plannedProdAltQty != null ? `${formatQty(item.plannedProdAltQty)} ${item.altUnit}` : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-slate-50 border-t border-slate-200 font-bold">
                    <tr>
                      <td colSpan={5} className="px-3 py-2 text-right text-slate-600">TOTAL</td>
                      <td className="px-3 py-2 text-right tabular-nums text-rose-600">{formatQty(totalMinProd)}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-blue-700">{formatQty(totalPlanned)}</td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}
        </ModalBody>

        <ModalFooter>
          <Button variant="outline" size="sm" onClick={onClose}>Close</Button>
          <Button
            size="sm"
            disabled={items.length === 0}
            onClick={() => printProductionPlanToIframe({ items, locationName, planDate: today, includeInTransit, demandScope })}
            className="gap-1.5"
          >
            <Printer size={14} />
            Print Job Sheet
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
};

export default ProductionPrintModal;
