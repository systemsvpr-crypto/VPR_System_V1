-- Manually entered AVG Daily Consumption (Ultimate IMS). When set, it overrides
-- the figure calculated from dispatches; NULL keeps the calculated value.
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS avg_daily_consumption numeric;
