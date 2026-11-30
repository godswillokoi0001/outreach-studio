-- Scrub the stock "stood out" bridge out of every ACTIVE Global Brain module.
--
-- The PRIORITY #0 seed taught a literal pivot example ("That's why it stood out
-- when...") plus a T2 template line and an ELITE sample built on it. Models
-- followed it verbatim, which is why production emails pivoted with the same
-- sentence every time (and, combined with a scraped page title, produced
-- "Your page on ... really showcases deep expertise").
--
-- The composer/rewrite gate now hard-rejects those phrases; this migration
-- removes them from the stored prompt so the model is never taught the crutch
-- in the first place. Idempotent: every replace is a no-op once applied.

do $migration$
begin
  update public.global_knowledge_modules
     set content = replace(
           replace(
             replace(
               replace(
                 replace(content,
                   '- Pivot smoothly ("That''s why it stood out when...") into the real verified finding from independent research, stated plainly and directly on them.',
                   '- Bridge into the real verified finding from independent research in a fresh sentence written for THIS prospect and industry - never a fixed transition formula, never a stock bridge like "That''s why it stood out when...".'),
                 'That''s why the booking form breaking on mobile stood out: the patients who were ready to book are the ones it stops.',
                 'The booking form on your mobile view is where that lets people down: it breaks right before they can pick a time.'),
               '> Which is why it stood out that {{VERIFIED_PROBLEM}}.',
               '> The part worth a look: {{VERIFIED_PROBLEM}}.'),
             'That''s why it caught my eye that {{VERIFIED_PROBLEM}}.',
             'The part worth a look: {{VERIFIED_PROBLEM}}.'),
           '- **BEAT 2 — Their exact verified issue + the silent cost (1-2 sentences).**',
           '- **BEAT 2 — Their exact verified issue + the silent cost (1-2 sentences).** Never reuse a stock bridge ("That''s why it stood out", "Which is why it stood out", "One thing that stood out"): write a fresh sentence for this industry.')
     where is_active = true
       and content ~* 'stood out';
end
$migration$;

-- Read-back: an empty result means no active module still teaches the crutch.
select module_key, version,
       (content ~* 'stood out') as still_mentions_stood_out
  from public.global_knowledge_modules
 where is_active = true
   and content ~* 'stood out'
 order by module_key;
