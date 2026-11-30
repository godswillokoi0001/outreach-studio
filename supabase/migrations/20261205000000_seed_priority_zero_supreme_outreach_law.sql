-- PRIORITY #0 — Supreme Outreach Law (4-Beat Results-Only Hand-Raiser).
--
-- Idempotent: every ACTIVE Global Brain module gets ONE new version whose
-- content has the law prepended (and the legacy problem-first / self-intro
-- template lines scrubbed). Re-running is a no-op because the marker is
-- already present in the active content.
--
-- The law is intentionally user-agnostic: no founder name, company, portfolio
-- or niche. Each account supplies identity/offer/proof/CTA via its own Master
-- Knowledge, so accounts with ZERO Sources, ZERO Additional Notes and ZERO
-- Sample Emails get identical elite output.

do $migration$
declare
  v_keys text[] := array[
    'module_1_prospecting_research_qualification',
    'module_2_copywriting_psychology_deliverability',
    'module_3_routing_templates_cadence',
    'module_4_replies_objections_closing_compliance'
  ];
  v_key text;
  v_existing text;
  v_scrubbed text;
  v_title text;
  v_version integer;
  v_law text := $law$## PRIORITY #0 — SUPREME OUTREACH LAW (4-BEAT RESULTS-ONLY HAND-RAISER)

**SUPREME PRIORITY #0 OVERRIDE:** This 4-Beat Results-Only Hand-Raiser Law governs 100% of Touch 1 drafts and rewrites for every user. If ANY older template or secondary instruction conflicts with it (e.g., opening with a bug/problem, using "I came across...", or introducing the sender with "I'm a [role] who helps..."), THIS PRIORITY #0 LAW WINS 100% OF THE TIME. NO EXCEPTIONS.

Every Touch 1 email is 65-115 words, Grade 3-5 plain conversational English, short 1-2 sentence paragraphs, and follows exactly these four beats in order:

**BEAT 1 — The "Wait, What???" personalized first line (sentence 1, 1-2 sentences max).**
- Greet by verified first name/title ("Hi Dana," / "Hi Pastor Dana,"); "Hi there," only when live-site and live web research both found no name/role.
- Open immediately with a razor-sharp, genuine, specific acknowledgment of what this prospect actually does, serves, or has built, drawn from a verified appreciation hook.
- BANNED in sentence 1: any problem, bug or critique; "I came across..."; "wanted to reach out"; "I was looking through/at your site"; "I checked out your site"; "I saw your listing"; "Hope this finds you well"; empty flattery ("Love your amazing business/church").

**BEAT 2 — Their exact verified issue + the silent cost (1-2 sentences).**
- Bridge into the real verified finding from independent research in a fresh sentence written for THIS prospect and industry - never a fixed transition formula, never a stock bridge like "That's why it stood out when..." - stated plainly and directly on them.
- Frame it only as the real-world result they are losing today (families/buyers quietly choosing someone else, enquiries bouncing on mobile, lost trust or revenue) — never technical jargon.

**BEAT 3 — Zero self-intro, pure results (1-2 sentences).**
- BANNED everywhere: "My name is...", "I'm a [designer/developer/marketer/consultant/agency/founder]...", "I help [ICP] build/grow/scale...", "We specialize in...", resume talk.
- Speak with quiet authority about the exact practical outcome, grounded in the active user's Master Knowledge, using You/Your at least 2:1 over I/My.

**BEAT 4 — Low-friction hand-raiser CTA (1 short sentence).**
- End with an effortless, curiosity-driven offer from the user's Master Knowledge that makes THEM raise their hand (quick free look / preview / short breakdown). Never demand a 30-minute call in Touch 1 unless the user explicitly configured call CTAs.
- No forced opt-out footer unless the user enabled it; a single canonical sender sign-off.

**NON-NEGOTIABLE SUPPORTING RULES**
- Never fabricate a praise, name, audit finding or metric. Every hook and issue must carry concrete proof from live HTML, an HTTP status, a date check, a screenshot or live web search.
- If independent research finds zero verifiable personalization facts, do not write generic filler: flag the lead as needing manual research.
- Sources / Additional Notes / Sample Emails are OPTIONAL supporting business facts only. With none of them present, quality must be identical: Master Knowledge + live prospect research is enough.
- These rules hold even when the user has zero Sources, zero Additional Notes and zero Sample Emails.$law$;
begin
  foreach v_key in array v_keys loop
    select content
      into v_existing
      from public.global_knowledge_modules
     where module_key = v_key
       and is_active = true
     order by version desc
     limit 1;

    continue when v_existing is null;

    -- Scrub the legacy lines that contradict Priority #0, then prepend the law.
    v_scrubbed := v_existing;
    v_scrubbed := replace(v_scrubbed,
      'Checked out {{PROSPECT_ASSET}} and noticed {{VERIFIED_PROBLEM}}.',
      '{{VERIFIED_APPRECIATION_OF_THEIR_WORK_IN_1_SENTENCE}}.' || E'\n>\n> That''s why it caught my eye that {{VERIFIED_PROBLEM}}.');
    v_scrubbed := replace(v_scrubbed,
      'I help {{USER_ICP_SHORT}} fix this via {{USER_MECHANISM_PLAIN_ENGLISH}}.',
      'The fix is usually simple: {{USER_MECHANISM_PLAIN_ENGLISH}}.');
    v_scrubbed := replace(v_scrubbed,
      'I help {{USER_ICP_SHORT}} move to {{USER_OFFER_PLAIN_ENGLISH}} quickly.',
      '{{USER_OFFER_PLAIN_ENGLISH}} would put that credibility in one place, quickly.');
    v_scrubbed := replace(v_scrubbed,
      'Instead of burying another generic application in a crowded inbox, I wanted to reach out directly.',
      'Rather than add another application to the pile, here is the short version that matters.');

    continue when position('PRIORITY #0 — SUPREME OUTREACH LAW' in v_scrubbed) > 0;

    select coalesce(nullif(title, ''), v_key)
      into v_title
      from public.global_knowledge_modules
     where module_key = v_key
     order by version desc
     limit 1;

    select coalesce(max(version), 0) + 1
      into v_version
      from public.global_knowledge_modules
     where module_key = v_key;

    update public.global_knowledge_modules
       set is_active = false,
           updated_at = now()
     where module_key = v_key
       and is_active = true;

    insert into public.global_knowledge_modules (
      module_key,
      title,
      version,
      content,
      is_active,
      updated_by,
      created_at,
      updated_at
    )
    values (
      v_key,
      coalesce(v_title, v_key),
      v_version,
      v_law || E'\n\n---\n\n' || v_scrubbed,
      true,
      'priority-zero-seed',
      now(),
      now()
    );
  end loop;
end
$migration$;

-- Read-back for the person running this in the SQL editor.
select module_key, version, is_active,
       position('PRIORITY #0 — SUPREME OUTREACH LAW' in content) > 0 as has_priority_zero
  from public.global_knowledge_modules
 where is_active = true
 order by module_key;
