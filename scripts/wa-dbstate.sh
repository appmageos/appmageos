#!/usr/bin/env bash
DB="$(/usr/lib/appmage/appmage-user-dirs 1000 --get data)/appmage/chat/chat.db"
sqlite3 -header -column "$DB" <<'SQL'
SELECT 'parts_with_thumb' k, count(*) v FROM message_parts WHERE metadata_json LIKE '%thumbnailBlobId%'
UNION ALL SELECT 'parts_media_no_blob', count(*) FROM message_parts WHERE kind IN ('image','video','audio','voice','document','sticker') AND blob_id IS NULL
UNION ALL SELECT 'msgs', count(*) FROM messages
UNION ALL SELECT 'convs', count(*) FROM conversations
UNION ALL SELECT 'placeholder', count(*) FROM conversations WHERE title LIKE '+%' OR title IN ('WhatsApp Business Account','WhatsApp Contact','WhatsApp Group','New Chat')
UNION ALL SELECT 'placeholder_with_msgs', count(*) FROM conversations c WHERE (c.title LIKE '+%' OR c.title IN ('WhatsApp Business Account','WhatsApp Contact')) AND (SELECT count(*) FROM messages m WHERE m.conversation_id=c.id)>0;
SELECT '--- named vs not (convs with >=1 msg) ---' x;
SELECT CASE WHEN title LIKE '+%' OR title IN ('WhatsApp Business Account','WhatsApp Contact','WhatsApp Group') THEN 'placeholder' ELSE 'named' END st, count(*) n
FROM conversations c WHERE (SELECT count(*) FROM messages m WHERE m.conversation_id=c.id)>0 GROUP BY st;
SELECT '--- sample media parts ---' x;
SELECT kind, blob_id IS NOT NULL has_blob, metadata_json LIKE '%thumbnailBlobId%' has_thumb, count(*) n
FROM message_parts WHERE kind IN ('image','video') GROUP BY kind, has_blob, has_thumb;
SQL
