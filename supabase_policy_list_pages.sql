-- Remembers the web page where each payer lists its medical policies.
-- Only the address is saved. The list and every policy are still read live.
create table if not exists public.policy_list_pages (
  key text primary key,
  page text not null,
  hosts text[] not null default '{}',
  updated_at timestamptz not null default now()
);
alter table public.policy_list_pages enable row level security;
revoke all on public.policy_list_pages from anon, authenticated;
grant select, insert, update on public.policy_list_pages to service_role;
