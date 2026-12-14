-- Migration: 20261111000003_enable_realtime.sql
-- Add accounts and user_settings to the supabase_realtime publication for instant cross-device synchronization

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'accounts'
    ) then
      alter publication supabase_realtime add table public.accounts;
    end if;

    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'user_settings'
    ) then
      alter publication supabase_realtime add table public.user_settings;
    end if;
  end if;
end $$;
