-- Werkzeug video-convert und Video-Eingabeformate zulassen
-- (docs/superpowers/specs/2026-12-08-video-convert-design.md).
-- Nur Erweiterungen; vorhandene Zeilen bleiben gültig. Beide Listen sind kumulativ:
-- ck_jobs_tool behält alle Werkzeuge bis pdf-to-image (0010), ck_jobs_input_format
-- alle Formate bis zip (0009).
ALTER TABLE jobs DROP CONSTRAINT ck_jobs_tool;
ALTER TABLE jobs ADD CONSTRAINT ck_jobs_tool
 CHECK (tool IN ('image-convert', 'image-compress', 'image-resize', 'pdf-compress', 'audio-convert', 'markdown-pdf', 'pdf-rotate', 'pdf-split', 'pdf-merge', 'image-pdf', 'pdf-to-image', 'video-convert'));
ALTER TABLE jobs DROP CONSTRAINT ck_jobs_input_format;
ALTER TABLE jobs ADD CONSTRAINT ck_jobs_input_format
 CHECK (input_format IN ('jpeg', 'png', 'webp', 'gif', 'bmp', 'ico', 'avif', 'pdf', 'mp3', 'wav', 'flac', 'ogg', 'markdown', 'zip', 'mp4', 'mov', 'm4v', 'webm', 'mkv'));
