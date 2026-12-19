alter table public.app_profile
  add column if not exists ai_remark_reacted_at timestamptz,
  add column if not exists ai_remark_reaction_claimed_at timestamptz;

-- Existing remark changes have already been handled by the previous timestamp-based logic.
-- Mark them acknowledged so the new mechanism does not replay an old reaction after deployment.
update public.app_profile
set ai_remark_reacted_at = ai_remark_updated_at
where ai_remark_updated_at is not null;

create or replace function public.claim_ai_remark_reaction()
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  claimed_timestamp timestamptz;
begin
  update public.app_profile
  set ai_remark_reaction_claimed_at = ai_remark_updated_at
  where id = 1
    and ai_remark_updated_at is not null
    and (
      ai_remark_reacted_at is null
      or ai_remark_reacted_at < ai_remark_updated_at
    )
    and (
      ai_remark_reaction_claimed_at is null
      or ai_remark_reaction_claimed_at < ai_remark_updated_at
    )
  returning ai_remark_updated_at into claimed_timestamp;

  return claimed_timestamp;
end;
$$;

revoke all on function public.claim_ai_remark_reaction() from public, anon, authenticated;
grant execute on function public.claim_ai_remark_reaction() to service_role;
