alter table settlements
  drop constraint if exists settlements_status_check;

alter table settlements
  add constraint settlements_status_check
  check (status in ('submitting', 'approved', 'settled', 'failed'));

create index if not exists settlements_approved_created_at_idx
  on settlements (created_at)
  where status = 'approved';
