#!/bin/bash
DB="$(/usr/lib/appmage/appmage-user-dirs 1000 --get data)/appmage/chat/chat.db"
sqlite3 -header -column "$DB" <<'SQL'
SELECT
 (SELECT COUNT(*) FROM conversations) AS convs,
 (SELECT COUNT(*) FROM messages) AS msgs,
 (SELECT COUNT(*) FROM conversations WHERE is_pinned=1) AS pinned,
 (SELECT COUNT(*) FROM conversations WHERE title LIKE '+%' OR title IN ('WhatsApp Contact','WhatsApp Business Account')) AS placeholders,
 (SELECT COUNT(*) FROM conversations WHERE avatar_blob_id IS NOT NULL) AS avatars,
 (SELECT COUNT(*) FROM message_parts WHERE blob_id IS NOT NULL) AS parts_blob;
SELECT '--- masked/glyph titles ---' AS x;
SELECT COUNT(*) AS masked_titles FROM conversations WHERE title GLOB '*[•∙·]*';
SELECT '--- recent direct titles ---' AS x;
SELECT substr(title,1,32) AS title, is_pinned FROM conversations
 WHERE kind='direct' ORDER BY last_activity_at DESC LIMIT 15;
SQL
