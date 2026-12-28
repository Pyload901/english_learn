-- Summaries written before mistakes were followed already hold corrections.
-- Each one becomes a mistake that is due, so it can come back too.
INSERT INTO "mistakes" ("user_id", "id", "conversation_id", "result", "said", "better", "why", "at")
SELECT c."user_id", gen_random_uuid(), c."id", 'wrong', f ->> 'said', f ->> 'better', coalesce(f ->> 'why', ''), c."updated_at"
FROM "conversations" c
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(c."summary" -> 'fixes') = 'array' THEN c."summary" -> 'fixes' ELSE '[]'::jsonb END
) f
WHERE f ->> 'said' <> '' AND f ->> 'better' <> '';
