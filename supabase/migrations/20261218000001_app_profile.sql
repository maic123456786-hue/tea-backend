create table if not exists public.app_profile (
  id smallint primary key default 1 check (id = 1),
  ai_remark_name text not null default 'tea',
  user_remark_name text not null default '茶茶',
  updated_at timestamptz not null default now()
);

insert into public.app_profile (id, ai_remark_name, user_remark_name)
values (1, 'tea', '茶茶')
on conflict (id) do nothing;

alter table public.app_profile enable row level security;
