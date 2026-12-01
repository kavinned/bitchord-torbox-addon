-- Add FLAC STREAMINFO format columns for Hi-Res ranking and stream metadata.
-- Apply once to an existing remote database before deploying v1.2.0:
--   wrangler d1 execute bitchord-addon --remote --file=migrations/0001_audio_format.sql
ALTER TABLE tracks ADD COLUMN sample_rate INTEGER;
ALTER TABLE tracks ADD COLUMN bit_depth INTEGER;
