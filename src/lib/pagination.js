const SMALL_STEPS = [10, 25];
const LARGE_STEPS = [200, 500, 1000, 2000, 5000, 10000, 25000, 50000, 100000];

/**
 * Generates dynamic page-size filter options based on `totalItems`.
 * - When `totalItems > max(baseOptions)`: extends with milestone steps up to `totalItems` + `totalItems` itself.
 * - When `totalItems < min(baseOptions)`: uses smaller steps (< `totalItems`) + `totalItems` itself.
 * - When `totalItems <= 0`: returns `baseOptions`.
 */
export const getPageSizeOptions = (totalItems, baseOptions = [50, 100, 150, 200]) => {
  const cleanBase = [...new Set((baseOptions || []).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
  const fallback = cleanBase.length > 0 ? cleanBase : [50, 100, 150, 200];
  const total = Math.floor(Number(totalItems) || 0);
  if (total <= 0) return fallback;

  const allSteps = [...new Set([...SMALL_STEPS, ...fallback, ...LARGE_STEPS])].sort((a, b) => a - b);
  const minBase = fallback[0];

  const candidateSteps = total < minBase
    ? allSteps.filter((n) => n < total)
    : allSteps.filter((n) => n >= minBase && n < total);

  return [...candidateSteps, total];
};

/**
 * Resolves the effective page size matching the dynamic options list while
 * keeping the caller's underlying requested page size intact across filters.
 */
export const resolvePageSize = (requestedSize, totalItems, baseOptions = [50, 100, 150, 200]) => {
  const options = getPageSizeOptions(totalItems, baseOptions);
  const total = Math.floor(Number(totalItems) || 0);
  if (total <= 0) {
    return options.includes(requestedSize) ? requestedSize : options[0];
  }
  if (options.includes(requestedSize)) return requestedSize;
  if (requestedSize > total) return total;
  return options.find((o) => o >= requestedSize) || options[options.length - 1];
};
