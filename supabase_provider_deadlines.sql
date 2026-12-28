-- Enrollment deadlines for PayerIQ Pro.
-- Run once in the Supabase SQL editor. Safe to re-run; it only adds a new table.

create table if not exists public.provider_deadlines (
  id            uuid primary key default gen_random_uuid(),
  npi           text not null check (npi ~ '^[0-9]{10}$'),
  kind          text not null check (kind in ('medicare_reval','recred','caqh')),
  payer_code    text not null default '',   -- only used for kind = 'recred'
  due_date      date not null,
  provider_name text,
  updated_by    text,
  updated_at    timestamptz not null default now(),
  unique (npi, kind, payer_code)
);

create index if not exists provider_deadlines_due_idx on public.provider_deadlines (due_date);

-- Only the server (service_role) may touch this table.
alter table public.provider_deadlines enable row level security;
revoke all on public.provider_deadlines from anon, authenticated;
grant select, insert, update, delete on public.provider_deadlines to service_role;
