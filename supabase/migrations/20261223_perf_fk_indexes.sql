-- Read-speed indexes.
--
-- PostgREST resolves every embedded resource in a select (orders -> items ->
-- dispatch_plans -> transactions, deliveries -> godown splits, ...) with a
-- join on the foreign-key column of the child table. Postgres does NOT index
-- foreign-key columns by itself, so without these each parent row scans the
-- whole child table. These indexes turn those scans into lookups and also
-- cover the common filters (status, txn_type / txn_date, created_at order).
--
-- Safe to run more than once (IF NOT EXISTS) and read-only for the data.

-- Sales
CREATE INDEX IF NOT EXISTS idx_sales_orders_customer_id       ON public.sales_orders (customer_id);
CREATE INDEX IF NOT EXISTS idx_sales_orders_created_at        ON public.sales_orders (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_order_items_order_id     ON public.sales_order_items (order_id);
CREATE INDEX IF NOT EXISTS idx_sales_order_items_product_id   ON public.sales_order_items (product_id);
CREATE INDEX IF NOT EXISTS idx_sales_order_items_godown_id    ON public.sales_order_items (godown_id);
CREATE INDEX IF NOT EXISTS idx_sales_order_items_created_at   ON public.sales_order_items (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dispatch_plans_order_item_id   ON public.dispatch_plans (order_item_id);
CREATE INDEX IF NOT EXISTS idx_dispatch_plans_godown_id       ON public.dispatch_plans (godown_id);
CREATE INDEX IF NOT EXISTS idx_dispatch_plans_status          ON public.dispatch_plans (dispatch_status);
CREATE INDEX IF NOT EXISTS idx_dispatch_plans_created_at      ON public.dispatch_plans (created_at DESC);

-- Stock ledger
CREATE INDEX IF NOT EXISTS idx_transactions_dispatch_plan_id  ON public.transactions (dispatch_plan_id);
CREATE INDEX IF NOT EXISTS idx_transactions_product_godown    ON public.transactions (product_id, godown_id);
CREATE INDEX IF NOT EXISTS idx_transactions_godown_id         ON public.transactions (godown_id);
CREATE INDEX IF NOT EXISTS idx_transactions_txn_date          ON public.transactions (txn_date);
CREATE INDEX IF NOT EXISTS idx_transactions_type_date         ON public.transactions (txn_type, txn_date);
CREATE INDEX IF NOT EXISTS idx_transactions_ref_txn_id        ON public.transactions (ref_txn_id);
CREATE INDEX IF NOT EXISTS idx_transactions_pair_id           ON public.transactions (pair_id);
CREATE INDEX IF NOT EXISTS idx_transactions_created_at        ON public.transactions (created_at DESC);

-- Purchase
CREATE INDEX IF NOT EXISTS idx_purchase_indents_created_at          ON public.purchase_indents (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_purchase_indent_items_indent_id      ON public.purchase_indent_items (indent_id);
CREATE INDEX IF NOT EXISTS idx_purchase_indent_items_product_id     ON public.purchase_indent_items (product_id);
CREATE INDEX IF NOT EXISTS idx_purchase_indent_items_group_id       ON public.purchase_indent_items (group_id);
CREATE INDEX IF NOT EXISTS idx_purchase_deliveries_item_id          ON public.purchase_deliveries (item_id);
CREATE INDEX IF NOT EXISTS idx_purchase_deliveries_indent_id        ON public.purchase_deliveries (indent_id);
CREATE INDEX IF NOT EXISTS idx_purchase_deliveries_parent_id        ON public.purchase_deliveries (parent_delivery_id);
CREATE INDEX IF NOT EXISTS idx_purchase_deliveries_transporter_id   ON public.purchase_deliveries (transporter_id);
CREATE INDEX IF NOT EXISTS idx_purchase_deliveries_status           ON public.purchase_deliveries (status);
CREATE INDEX IF NOT EXISTS idx_purchase_deliveries_created_at       ON public.purchase_deliveries (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_purchase_delivery_godowns_delivery   ON public.purchase_delivery_godowns (delivery_id);
CREATE INDEX IF NOT EXISTS idx_purchase_delivery_godowns_godown     ON public.purchase_delivery_godowns (godown_id);

-- Master
CREATE INDEX IF NOT EXISTS idx_products_group_id                    ON public.products (group_id);
CREATE INDEX IF NOT EXISTS idx_product_group_members_group_id       ON public.product_group_members (group_id);
CREATE INDEX IF NOT EXISTS idx_product_group_members_product_id     ON public.product_group_members (product_id);

-- Refresh planner statistics so the new indexes are used right away.
ANALYZE public.sales_orders, public.sales_order_items, public.dispatch_plans, public.transactions,
        public.purchase_indents, public.purchase_indent_items, public.purchase_deliveries,
        public.purchase_delivery_godowns, public.products, public.product_group_members;
