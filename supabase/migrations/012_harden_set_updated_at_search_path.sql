-- Migration 012: Harden public.set_updated_at() search_path (Supabase Security Advisor lint 0011)
-- Idempotent migration: safe to run after 001–011.

ALTER FUNCTION public.set_updated_at() SET search_path = '';
