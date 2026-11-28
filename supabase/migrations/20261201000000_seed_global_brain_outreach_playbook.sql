-- Seed the Universal Outreach & Copywriting Playbook into the Admin Global Brain.
--
-- Idempotent: each active module receives ONE new version whose content is the
-- playbook prepended to the existing module body. Re-running the migration is a
-- no-op because the marker is already present.
--
-- The playbook is user-agnostic on purpose: no founder name, portfolio URL or
-- niche is embedded. Every account brings those via its own Master Knowledge.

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
  v_title text;
  v_version integer;
  v_playbook text := $playbook$## UNIVERSAL OUTREACH & COPYWRITING PLAYBOOK

### 1. Core philosophy - quality over volume
- Precision, evidence-backed 1-to-1 outreach beats bulk template blasting. The "pray and mathematics" volume trap burns sender reputation and produces <1% replies.
- Optimise for engaged leads (a reply or genuine interest), never raw emails sent.

### 2. The God-Level warm-appreciation first line
- Research exists to uncover real, verifiable facts about the prospect's work, mission, recent wins, programs or craft - then open with a warm, specific 1-2 sentence appreciation of it.
- Coffee-shop sanity check: sentences 1-2 must sound like something a real person would say face to face, and they must appreciate what the prospect does BEFORE any website flaw or business gap is mentioned.
- Banned openers: negative fault-finding or bug reports as sentence 1; generic flattery ("Love your brand", "Amazing website"); awkward meta-openers ("I came across your website", "I left a comment on your post", "I saw your listing"); invented compliments about photos, designs, metrics or awards not verified in research.

### 3. Slippery-slope persuasion (PAS + "So what?" + low-friction CTA)
- Bridge from appreciation into ONE verified observation, then translate it into a plain-English "so what?" outcome for their visitors, members, donors or customers.
- Write like one person talking to one reader: 1-3 sentence paragraphs, everyday words, zero corporate buzzwords or AI cliches.
- End with a low-friction written CTA (a simple reply, or a quick no-pressure "free look" once they say yes). Never force a live call in message 1.
- Use a P.S. only when it fits and is honest; never claim "Sent from my phone" unless it was.

### 4. Strict anti-hallucination
- Never fabricate names, emails, audit findings, DOM bugs, case-study stats, or familiarity. If public info is thin or the site is unreachable, write an honest, observation-free note grounded in verified industry/business context and mark the research limited_public_info.

### 5. Same-thread follow-ups and A-C-A replies
- Follow up on the same thread with brief, skimmable, context-aware nudges (never repeating the same pitch); stop immediately on reply, decline or opt-out.
- On a positive reply, use A-C-A: Acknowledge what they said, Compliment one real strength or mission point, then Ask 2-3 brief clarifying questions before building a preview or quoting scope.$playbook$;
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
    continue when position('UNIVERSAL OUTREACH & COPYWRITING PLAYBOOK' in v_existing) > 0;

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
      v_playbook || E'\n\n---\n\n' || v_existing,
      true,
      'playbook-seed',
      now(),
      now()
    );
  end loop;
end
$migration$;

-- Helpful read-back for the person running this in the SQL editor.
select module_key, version, is_active,
       position('UNIVERSAL OUTREACH & COPYWRITING PLAYBOOK' in content) > 0 as has_playbook
  from public.global_knowledge_modules
 where is_active = true
 order by module_key;
