// Any product whose Brand Name starts with "PP" (e.g. "PP", "PP 150g", "PP 51 mic")
// belongs to the single "PP" group regardless of its Category.
export const isPpBrand = (brandName) => (brandName || '').trim().toUpperCase().startsWith('PP');

// Builds the canonical product_groups.group_name for a Brand + Category pair.
// PP products always resolve to "PP"; all other products concatenate Brand + Category.
export const buildProductGroupName = (brandName, category) => {
  if (isPpBrand(brandName)) return 'PP';
  const brand = (brandName || '').trim();
  const cat = (category || '').trim();
  return `${brand}${cat}`;
};

// A product's "Grouping" is "PP" for PP brands, or Brand Name + Category combined
// (e.g. brand_name "150g" + category "Chutney" -> "150g Chutney") — used by
// dropdowns and fallback displays so all callers share one definition.
export const getProductGrouping = (product) => {
  if (isPpBrand(product?.brand_name)) return 'PP';
  const parts = [product?.brand_name, product?.category]
    .map(v => (v || '').trim())
    .filter(Boolean);
  return parts.join(' ');
};

// Collapses all whitespace + lowercases for group name deduplication.
// "Damru LdKirana", "DamruLdKirana", and "damru ld kirana" all normalize to "damruldkirana".
export const normalizeGroupKey = (str) => (str || '').replace(/\s+/g, '').toLowerCase();

