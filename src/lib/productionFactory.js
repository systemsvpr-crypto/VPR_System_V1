// Godowns that are also production factories. Stock is still tracked per godown;
// a product group's production_factory_id just says where it is produced.
export const PRODUCTION_FACTORY_NAMES = new Set(['darba', 'dp', 'dusera', 'pp factory']);

export const isProductionFactory = (godownOrName) => {
  const name = typeof godownOrName === 'string' ? godownOrName : godownOrName?.name;
  return PRODUCTION_FACTORY_NAMES.has((name || '').trim().toLowerCase());
};
