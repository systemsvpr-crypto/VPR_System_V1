import { downloadTable } from '@/lib/spreadsheetIO';

/**
 * Generates and downloads a dynamic CSV / Excel template for Pricing Tab bulk import.
 * The rank columns are generated dynamically from active ranks in the database.
 *
 * Columns:
 * - Group Name: Name of the pricing group (upsert: updates if exists, creates if new)
 * - [Rank Name] Rate (₹): Rate for each rank (e.g. "A Rate (₹)", "B Rate (₹)")
 */
export function downloadPricingTemplate(ranks = [], existingGroups = [], format = 'csv') {
  const activeRanks = (ranks || []).filter((r) => r.is_active !== false);
  const rankColNames = activeRanks.map((r) => `${r.rank_name} Rate (₹)`);
  const headers = ['Group Name', ...rankColNames];

  let sampleRows = [];
  if (Array.isArray(existingGroups) && existingGroups.length > 0) {
    sampleRows = existingGroups.slice(0, 4).map((g, idx) => {
      const name = g.group_name || '';
      const rates = activeRanks.map((r, rIdx) => {
        const existing = g.rank_rates?.[r.rank_name] ?? (
          r.rank_name === 'A' ? g.a_rate :
          r.rank_name === 'B' ? g.b_rate :
          r.rank_name === 'C' ? g.c_rate : null
        );
        if (existing !== null && existing !== undefined && existing !== '') {
          return existing;
        }
        return Number((7.5 - rIdx * 0.5 + idx * 0.25).toFixed(2));
      });
      return [name, ...rates];
    });
  } else {
    sampleRows = [
      ['Halal Premium', ...activeRanks.map((_, i) => Number((8.5 - i * 0.5).toFixed(2)))],
      ['Halal Economy', ...activeRanks.map((_, i) => Number((7.0 - i * 0.5).toFixed(2)))],
      ['Local Brand', ...activeRanks.map((_, i) => Number((6.5 - i * 0.5).toFixed(2)))],
    ];
  }

  downloadTable({
    rows: [headers, ...sampleRows],
    filename: 'pricing_import_template',
    format,
    sheetName: 'Pricing Template',
  });
}
