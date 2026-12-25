alter table public.api_listings add column if not exists deleted_at timestamptz;
