-- M4.5 count and opening races. Revision fencing and second_opening already
-- refuse silent overwrite. This milestone indexes conflict evidence for those
-- races. schema_version remains 1.

create index if not exists stock_conflicts_product_status_idx
  on public.stock_conflicts (product_id, status, created_at);
