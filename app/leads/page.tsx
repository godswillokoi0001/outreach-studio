"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { clearPageState, usePersistedPageState } from "@/lib/usePersistedPageState";
import { countLeadBuckets, leadQualificationBucket } from "@/lib/lead-counts";
import { Bot, Globe, Link2, Loader2, Phone, Plus, Search, SlidersHorizontal, X } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { Badge, Banner, Card, EmptyState, ErrorBanner, Field, LoadingState, Modal, Pager } from "@/components/ui";
import { MoreActionsMenu } from "@/components/ui/PageActionBar";
import { SegmentedTabs } from "@/components/ui/SegmentedTabs";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { confirmDialog, useToast } from "@/components/Feedback";
import { errorMessage } from "@/lib/client";
import { normalizeEmail } from "@/lib/columns";
import { isLeadMissingVerifiedContact } from "@/lib/search/contactGate";
import { isInvalidContactLead, leadContactVerification } from "@/lib/contact-verification";
import { BULK_DELETE_CHUNK_SIZE, summarizeLeadCleanup } from "@/lib/lead-cleanup";
import { NarratorControl } from "@/components/NarratorControl";
import { BulkVerifyContacts } from "@/components/BulkVerifyContacts";
import { countEmailGate, isVerifyContactEligible } from "@/lib/email-gate";
import { AskAiResearchModal } from "@/components/AskAiResearchModal";
import {
  bulkDeleteCleanupLeads,
  createLead,
  deleteLeadCascade,
  getLeadDetail,
  listCampaigns,
  listLeads,
  listSuppressions,
  moveLeadsToCampaign,
  updateLeadFields,
} from "@/lib/store";
import { fmtDate, fmtDay, label, priorityTone, scoreClass, statusTone } from "@/lib/format";
import type { Campaign, Lead, LeadStatus } from "@/lib/types";

const PAGE_SIZE = 20;

export default function LeadsPage() {
  const { user } = useAuth();
  const toast = useToast();
  const [allLeads, setAllLeads] = useState<Lead[]>([]);
  const [suppressedEmails, setSuppressedEmails] = useState<string[]>([]);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [renderNow] = useState(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [campaignFilter, setCampaignFilter, resetCampaign] = usePersistedPageState<string>("leads:campaign", "all");
  const [campaignFilters, setCampaignFilters] = useState<string[]>([]);
  const [qualFilter, setQualFilter] = useState<"all" | "qualified" | "not_qualified" | "needs_review">("all");
  const [locationFilter, setLocationFilter] = useState("");
  const [industryFilter, setIndustryFilter] = useState("");
  const [companySizeFilter, setCompanySizeFilter] = useState("all");
  const [hasEmailFilter, setHasEmailFilter] = useState(false);
  const [hasPhoneFilter, setHasPhoneFilter] = useState(false);
  const [hasSocialFilter, setHasSocialFilter] = useState(false);
  const [needsVerificationFilter, setNeedsVerificationFilter] = usePersistedPageState<boolean>(
    "leads:needs_verification",
    false,
  );
  const [invalidFilter, setInvalidFilter] = usePersistedPageState<boolean>(
    "leads:invalid_contact",
    false,
  );
  const [dateAddedFilter, setDateAddedFilter] = useState<"all" | "today" | "7d" | "30d">("all");
  const [scoreFilter, setScoreFilter] = useState<"all" | "high" | "medium" | "low">("all");
  const [sortOption, setSortOption] = useState<"newest" | "oldest" | "score_desc" | "score_asc" | "az" | "za">("newest");
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [checked, setChecked] = useState<string[]>([]);
  const [bulkCampaign, setBulkCampaign] = useState("");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage, resetPage] = usePersistedPageState<number>("leads:page", 1);
  const [selected, setSelected] = useState<Lead | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "bad" | "info"; text: string } | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [deleteProgress, setDeleteProgress] = useState<{ done: number; total: number } | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [newLead, setNewLead] = useState({
    business: "",
    contact_name: "",
    role: "",
    email: "",
    website: "",
    location: "",
    industry: "",
    notes: "",
    campaignId: "",
  });

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [leadsRes, campRes, suppressionRes] = await Promise.all([
        listLeads(user.uid),
        listCampaigns(user.uid),
        listSuppressions(user.uid).catch(() => []),
      ]);
      setAllLeads(leadsRes);
      setCampaigns(campRes);
      setSuppressedEmails(suppressionRes.map((row) => row.email));
      setSelected((prev) => (prev ? leadsRes.find((l) => l.id === prev.id) ?? null : null));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [user.uid]);

  useEffect(() => {
    let active = true;
    Promise.all([
      listLeads(user.uid),
      listCampaigns(user.uid),
      listSuppressions(user.uid).catch(() => []),
    ]).then(
      ([leadsRes, campRes, suppressionRes]) => {
        if (!active) return;
        setAllLeads(leadsRes);
        setCampaigns(campRes);
        setSuppressedEmails(suppressionRes.map((row) => row.email));
        setSelected((prev) => (prev ? leadsRes.find((l) => l.id === prev.id) ?? null : null));
        setLoading(false);
      },
      (err) => {
        if (!active) return;
        setError(errorMessage(err));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [user.uid]);

  /**
   * The only way to close the drawer. Clearing React state, the persisted id
   * and any URL/storage trace in the same tick is what stops the modal from
   * re-opening itself after Close, Escape or a backdrop click.
   */
  const closeLead = useCallback(() => {
    setSelected(null);
    clearPageState("leads:open");
  }, []);

  // The drawer and search deliberately do not restore across visits: a
  // stale dialog or search reopening unprompted reads as the app acting on
  // its own. Clear any trace older versions persisted.
  useEffect(() => {
    clearPageState("leads:open");
    clearPageState("leads:search");
    clearPageState("leads:query");
  }, []);

  // One definition with Research + BulkVerifyContacts: only leads still
  // eligible for verification. Counting every unverified row (340 incl.
  // sent/disqualified/suppressed) disagreed with the 203 verify queue.
  const unverifiedLeads = useMemo(
    () => allLeads.filter((l) => isVerifyContactEligible(l)),
    [allLeads],
  );
  // Deletion is only for proven-invalid contacts: a persisted invalid
  // verdict (no MX / SMTP rejection), no email, placeholder, invalid
  // format, or do-not-contact. Risky, unverifiable and merely-unchecked
  // prospects are kept for Verify contacts — never deleted as invalid.
  const invalidContactLeads = useMemo(
    () => allLeads.filter((l) => isInvalidContactLead(l)),
    [allLeads],
  );
  // Bulk cleanup: proven disqualified (evidence-based reason only),
  // suppressed, or invalid-contact prospects. Thin-research and
  // unverifiable prospects are kept — the server re-checks every id.
  const cleanupSummary = useMemo(
    () => summarizeLeadCleanup(allLeads, suppressedEmails),
    [allLeads, suppressedEmails],
  );

  const bucketCounts = useMemo(() => countLeadBuckets(allLeads), [allLeads]);

  const campaignNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const c of campaigns) map[c.id] = c.name;
    return map;
  }, [campaigns]);

  const campaignCounts = useMemo(() => {
    const map: Record<string, number> = { unassigned: 0 };
    for (const l of allLeads) {
      const key = l.campaign_id ?? "unassigned";
      map[key] = (map[key] ?? 0) + 1;
    }
    return map;
  }, [allLeads]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const loc = locationFilter.trim().toLowerCase();
    const ind = industryFilter.trim().toLowerCase();
    const now = renderNow;
    const startOfToday = new Date(renderNow);
    startOfToday.setHours(0, 0, 0, 0);

    const result = allLeads.filter((l) => {
      // 1. Campaign filter (multi or single)
      if (campaignFilters.length > 0) {
        const matchesUnassigned = campaignFilters.includes("unassigned") && !l.campaign_id;
        const matchesCampaign = Boolean(l.campaign_id && campaignFilters.includes(l.campaign_id));
        if (!matchesUnassigned && !matchesCampaign) return false;
      } else if (campaignFilter !== "all") {
        if (campaignFilter === "unassigned" && l.campaign_id) return false;
        if (campaignFilter !== "unassigned" && l.campaign_id !== campaignFilter) return false;
      }

      // 2. Qualification bucket — the shared definition (lib/lead-counts),
      // so this filter's Qualified count matches Dashboard/Analytics.
      if (qualFilter !== "all" && leadQualificationBucket(l) !== qualFilter) return false;

      // 3. Location filter
      if (loc && !(l.location ?? "").toLowerCase().includes(loc)) {
        return false;
      }

      // 4. Industry filter
      if (ind && !(l.industry ?? "").toLowerCase().includes(ind)) {
        return false;
      }

      // 5. Company size filter
      if (companySizeFilter !== "all") {
        const combined = `${l.notes ?? ""} ${l.extra ?? ""}`.toLowerCase();
        if (!combined.includes(companySizeFilter.toLowerCase())) {
          return false;
        }
      }

      // 6. Contact info available
      if (hasEmailFilter && !l.email?.trim()) return false;
      if (hasPhoneFilter && !l.phone?.trim()) return false;
      if (hasSocialFilter) {
        const notesLower = (l.notes ?? "").toLowerCase();
        const hasSocialInNotes =
          notesLower.includes("social") ||
          notesLower.includes("linkedin") ||
          notesLower.includes("instagram") ||
          notesLower.includes("twitter") ||
          notesLower.includes("facebook") ||
          notesLower.includes("tiktok") ||
          notesLower.includes("youtube");
        const hasSocialInResearch = Boolean((l.research as unknown as { socials?: unknown[] })?.socials?.length);
        if (!hasSocialInNotes && !hasSocialInResearch) return false;
      }
      if (needsVerificationFilter && !isVerifyContactEligible(l)) {
        return false;
      }
      if (invalidFilter && !isInvalidContactLead(l)) {
        return false;
      }

      // 7. Date added filter
      if (dateAddedFilter === "today") {
        const addedTime = new Date(l.created_at).getTime();
        if (addedTime < startOfToday.getTime()) return false;
      } else if (dateAddedFilter === "7d") {
        const addedTime = new Date(l.created_at).getTime();
        if (addedTime < now - 7 * 86400 * 1000) return false;
      } else if (dateAddedFilter === "30d") {
        const addedTime = new Date(l.created_at).getTime();
        if (addedTime < now - 30 * 86400 * 1000) return false;
      }

      // 8. Lead score / buying-intent level
      const score = l.score ?? 0;
      if (scoreFilter === "high" && score < 80) return false;
      if (scoreFilter === "medium" && (score < 60 || score >= 80)) return false;
      if (scoreFilter === "low" && score >= 60) return false;

      // 9. Search box query
      if (!q) return true;
      const haystack = `${l.business ?? ""} ${l.contact_name ?? ""} ${l.role ?? ""} ${l.email ?? ""} ${l.phone ?? ""} ${l.industry ?? ""} ${l.location ?? ""} ${l.notes ?? ""}`.toLowerCase();
      return haystack.includes(q);
    });

    // 10. Sorting
    result.sort((a, b) => {
      if (sortOption === "newest") {
        return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      }
      if (sortOption === "oldest") {
        return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
      }
      if (sortOption === "score_desc") {
        return (b.score ?? -1) - (a.score ?? -1);
      }
      if (sortOption === "score_asc") {
        return (a.score ?? 999) - (b.score ?? 999);
      }
      if (sortOption === "az") {
        return (a.business ?? "").localeCompare(b.business ?? "");
      }
      if (sortOption === "za") {
        return (b.business ?? "").localeCompare(a.business ?? "");
      }
      return 0;
    });

    return result;
  }, [
    allLeads,
    renderNow,
    campaignFilters,
    campaignFilter,
    qualFilter,
    locationFilter,
    industryFilter,
    companySizeFilter,
    hasEmailFilter,
    hasPhoneFilter,
    hasSocialFilter,
    needsVerificationFilter,
    invalidFilter,
    dateAddedFilter,
    scoreFilter,
    query,
    sortOption,
  ]);

  const clearAllFilters = () => {
    setCampaignFilter("all");
    setCampaignFilters([]);
    setQualFilter("all");
    setLocationFilter("");
    setIndustryFilter("");
    setCompanySizeFilter("all");
    setHasEmailFilter(false);
    setHasPhoneFilter(false);
    setHasSocialFilter(false);
    setNeedsVerificationFilter(false);
    setInvalidFilter(false);
    setDateAddedFilter("all");
    setScoreFilter("all");
    setSearch("");
    setQuery("");
    setSortOption("newest");
    setPage(1);
    setSelected(null);
    resetCampaign();
    resetPage();
  };

  const hasActiveFilters = Boolean(
    campaignFilter !== "all" ||
    campaignFilters.length > 0 ||
    qualFilter !== "all" ||
    locationFilter ||
    industryFilter ||
    companySizeFilter !== "all" ||
    hasEmailFilter ||
    hasPhoneFilter ||
    hasSocialFilter ||
    needsVerificationFilter ||
    invalidFilter ||
    dateAddedFilter !== "all" ||
    scoreFilter !== "all" ||
    query,
  );

  // Only the filters hidden behind the toggle count here, so the button can
  // warn that the list is narrowed even while the panel is closed.
  const advancedFilterCount = [
    locationFilter.trim(),
    industryFilter.trim(),
    companySizeFilter !== "all",
    dateAddedFilter !== "all",
    scoreFilter !== "all",
    hasEmailFilter,
    hasPhoneFilter,
    hasSocialFilter,
  ].filter(Boolean).length;

  const maxPage = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const clampedPage = Math.min(Math.max(1, page), maxPage);
  useEffect(() => {
    if (!loading && page !== clampedPage) setPage(clampedPage);
  }, [loading, page, clampedPage, setPage]);
  const paged = useMemo(
    () => filtered.slice((clampedPage - 1) * PAGE_SIZE, clampedPage * PAGE_SIZE),
    [filtered, clampedPage],
  );

  const update = async (
    id: string,
    patch: { manual_research?: string | null; notes?: string | null; status?: LeadStatus; action?: "requeue" },
  ): Promise<string | null> => {
    setBusy(id);
    setNotice(null);
    try {
      await updateLeadFields(user.uid, id, patch);
      await load();
      setNotice({ tone: "ok", text: "Saved." });
      return null;
    } catch (err) {
      const message = errorMessage(err);
      setNotice({ tone: "bad", text: message });
      toast.error("Could not save prospect", message);
      return message;
    } finally {
      setBusy(null);
    }
  };

  const remove = async (lead: Lead) => {
    const proceed = await confirmDialog({
      title: `Delete ${lead.business ?? lead.email}?`,
      message: "Its emails, follow-ups, replies and activity are deleted with it. This cannot be undone.",
      confirmLabel: "Delete prospect",
      tone: "bad",
    });
    if (!proceed) return;
    setBusy(lead.id);
    setNotice(null);
    try {
      await deleteLeadCascade(user.uid, lead.id);
      // Remove it locally first so the row disappears immediately, then clear
      // every persisted trace so the drawer cannot re-open on a dead id.
      setAllLeads((prev) => prev.filter((l) => l.id !== lead.id));
      setChecked((prev) => prev.filter((id) => id !== lead.id));
      closeLead();
      toast.success("Prospect deleted", `${lead.business ?? lead.email ?? "The prospect"} and its history were removed.`);
      await load();
    } catch (err) {
      const message = errorMessage(err);
      setNotice({ tone: "bad", text: message });
      toast.error("Could not delete prospect", message);
    } finally {
      setBusy(null);
    }
  };

  const moveTo = async (ids: string[], campaignId: string | null): Promise<string | null> => {
    if (ids.length === 0) return null;
    setBusy("move");
    setNotice(null);
    try {
      const moved = await moveLeadsToCampaign(user.uid, ids, campaignId);
      setChecked([]);
      await load();
      if (moved === 0) {
        setNotice({ tone: "info", text: "Nothing to move: those prospects are already there." });
      } else if (campaignId) {
        const campaignName = campaignNames[campaignId] ?? "the campaign";
        setNotice({
          tone: "ok",
          text: `Moved ${moved} prospect${moved === 1 ? "" : "s"} to ${campaignName}. Untouched ones joined its research queue; contacted ones keep their stage.`,
        });
        toast.toast({
          tone: "ok",
          title: `Added ${moved} prospect${moved === 1 ? "" : "s"} to ${campaignName}`,
          message: "The campaign lead count is updated.",
          href: `/campaigns?campaign=${encodeURIComponent(campaignId)}`,
          hrefLabel: "Open Campaign →",
        });
      } else {
        setNotice({ tone: "ok", text: `Took ${moved} prospect${moved === 1 ? "" : "s"} out of their campaign.` });
      }
      return null;
    } catch (err) {
      const message = errorMessage(err);
      setNotice({ tone: "bad", text: message });
      toast.error("Could not move prospects", message);
      return message;
    } finally {
      setBusy(null);
    }
  };

  const handleAddLead = async () => {
    if (busy !== null) return;
    if (!newLead.business.trim() && !newLead.email.trim()) {
      setAddError("Enter a business name or email address.");
      return;
    }
    if (newLead.email.trim() && !normalizeEmail(newLead.email)) {
      setAddError("That email address does not look valid. Fix it, or clear it to add the prospect without one.");
      return;
    }
    setBusy("create");
    setNotice(null);
    setAddError(null);
    try {
      const res = await createLead(user.uid, {
        ...newLead,
        campaignId: newLead.campaignId || null,
      });
      setAddOpen(false);
      setNewLead({
        business: "",
        contact_name: "",
        role: "",
        email: "",
        website: "",
        location: "",
        industry: "",
        notes: "",
        campaignId: "",
      });
      await load();
      if (res.duplicate && res.linked && newLead.campaignId) {
        const campaignName = campaignNames[newLead.campaignId] ?? "the selected campaign";
        setNotice({
          tone: "ok",
          text: `That email was already in your leads, so no duplicate was created — the existing prospect was linked to ${campaignName}.`,
        });
      } else if (res.duplicate) {
        setNotice({ tone: "info", text: "That email is already in your leads, so nothing was added." });
      } else {
        setNotice({ tone: "ok", text: "Prospect added." });
      }
    } catch (err) {
      const message = errorMessage(err);
      setAddError(message);
      toast.error("Could not add prospect", message);
    } finally {
      setBusy(null);
    }
  };

  const cleanUnverified = async () => {
    const { targets, counts } = cleanupSummary;
    if (targets.length === 0) return;
    const breakdown = [
      counts.disqualified ? `${counts.disqualified} proven disqualified` : "",
      counts.suppressed ? `${counts.suppressed} suppressed` : "",
      counts.invalid ? `${counts.invalid} invalid contact` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const ok = await confirmDialog({
      title: `Delete ${targets.length} proven-unfit prospect${targets.length === 1 ? "" : "s"}?`,
      message:
        `Removes only proven-unfit prospects (${breakdown}), with their emails, follow-ups, replies and history. ` +
        "Thin-research disqualifications, risky, unverifiable and merely-unchecked prospects are kept, and verified/qualified prospects are not touched. " +
        "The server re-checks every prospect before deleting. This cannot be undone.",
      confirmLabel: "Delete proven-unfit prospects",
      tone: "bad",
    });
    if (!ok) return;
    setBusy("clean_unverified");
    setNotice(null);
    setDeleteProgress({ done: 0, total: targets.length });
    let removed = 0;
    let skipped = 0;
    const failures: string[] = [];
    try {
      for (let i = 0; i < targets.length; i += BULK_DELETE_CHUNK_SIZE) {
        const chunk = targets.slice(i, i + BULK_DELETE_CHUNK_SIZE);
        try {
          const result = await bulkDeleteCleanupLeads(chunk.map((item) => item.id));
          removed += result.deleted;
          skipped += result.skipped.length;
          for (const failure of result.failures) {
            const item = chunk.find((row) => row.id === failure.leadId);
            failures.push(`${item?.business ?? item?.email ?? failure.leadId}: ${failure.reason}`);
          }
        } catch (err) {
          failures.push(errorMessage(err));
        }
        setDeleteProgress({
          done: Math.min(targets.length, i + chunk.length),
          total: targets.length,
        });
      }
      if (removed > 0) {
        setNeedsVerificationFilter(false);
        setInvalidFilter(false);
        setChecked((prev) => prev.filter((id) => !targets.some((t) => t.id === id)));
      }
      const skippedNote = skipped ? ` ${skipped} kept after the server re-check.` : "";
      if (failures.length > 0) {
        const text = `Deleted ${removed} of ${targets.length} proven-unfit prospects.${skippedNote} ${failures.length} could not be deleted: ${failures.slice(0, 3).join("; ")}${failures.length > 3 ? "; …" : ""}`;
        setNotice({ tone: "bad", text });
        toast.error("Some prospects could not be deleted", text);
      } else {
        setNotice({
          tone: "ok",
          text: `Deleted ${removed} proven-unfit prospect${removed === 1 ? "" : "s"}.${skippedNote}`,
        });
        toast.success("Proven-unfit prospects deleted", `${removed} removed.${skippedNote}`);
      }
    } finally {
      // Always reload: partial progress must be reflected even on failure.
      await load();
      setDeleteProgress(null);
      setBusy(null);
    }
  };

  return (
    <main className="page">
      <WorkspaceHeader
        eyebrow="Pipeline"
        title="Leads"
        summary="Every prospect, their research and their history in one place."
        meta={
          loading ? null : (
            <>
              <strong>{allLeads.length}</strong> prospects{allLeads.length >= 1000 ? " (first 1,000 loaded)" : ""}
              <br />
              {bucketCounts.qualified} qualified (all campaigns) · {bucketCounts.needsReview} need review
              {allLeads.length >= 1000 ? " · counts cover loaded rows only" : ""}
            </>
          )
        }
        primary={
          <button className="btn btn-sm btn-primary" onClick={() => { setAddError(null); setNotice(null); setAddOpen(true); }} type="button">
            <Plus size={14} aria-hidden="true" />
            <span>Add lead</span>
          </button>
        }
        secondary={
          <Link className="btn btn-sm" href="/sheets">
            Import from Sheets
          </Link>
        }
        more={
          cleanupSummary.total > 0
            ? [
                {
                  label:
                    busy === "clean_unverified"
                      ? `Deleting… ${deleteProgress?.done ?? 0} of ${deleteProgress?.total ?? cleanupSummary.total}`
                      : "Delete proven-unfit prospects",
                  section: "List maintenance",
                  hint: String(cleanupSummary.total),
                  tone: "danger" as const,
                  disabled: busy !== null,
                  onSelect: () => void cleanUnverified(),
                },
              ]
            : []
        }
        moreLabel="More"
      />

      <div className="stack">
        <Card tight>
          <div className="stack" style={{ padding: "14px 16px", gap: 12 }}>
            <SegmentedTabs
              ariaLabel="Filter by qualification"
              value={qualFilter}
              onChange={(value) => {
                setQualFilter(value);
                setPage(1);
                setNotice(null);
              }}
              options={[
                { value: "all", label: "All prospects", count: allLeads.length },
                { value: "qualified", label: "Qualified", count: bucketCounts.qualified },
                { value: "needs_review", label: "Needs review", count: bucketCounts.needsReview },
                { value: "not_qualified", label: "Not qualified", count: bucketCounts.notQualified },
              ]}
            />
            <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <div className="search-field" style={{ flex: "1 1 240px", minWidth: 200 }}>
                <Search size={15} aria-hidden="true" />
                <input
                  className="input"
                  style={{ width: "100%" }}
                  placeholder="Search business, contact, email, location…"
                  aria-label="Search prospects"
                  value={search}
                  onChange={(e) => { setSearch(e.target.value); setQuery(e.target.value); setPage(1); setNotice(null); }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      setQuery(search);
                      setPage(1);
                    }
                  }}
                />
              </div>


              {/* Campaign Filter */}
              <select
                className="select"
                style={{ width: 180 }}
                value={campaignFilter}
                onChange={(e) => {
                  setCampaignFilter(e.target.value);
                  setPage(1);
                  setNotice(null);
                }}
                aria-label="Filter by campaign"
              >
                <option value="all">All campaigns</option>
                <option value="unassigned">Unassigned ({campaignCounts.unassigned ?? 0})</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({campaignCounts[c.id] ?? 0})
                  </option>
                ))}
              </select>

              {/* Sort Dropdown */}
              <select
                className="select"
                style={{ width: 160 }}
                value={sortOption}
                onChange={(e) => setSortOption(e.target.value as typeof sortOption)}
                aria-label="Sort prospects"
              >
                <option value="newest">Sort: Newest first</option>
                <option value="oldest">Sort: Oldest first</option>
                <option value="score_desc">Sort: Highest score</option>
                <option value="score_asc">Sort: Lowest score</option>
                <option value="az">Sort: Business A-Z</option>
                <option value="za">Sort: Business Z-A</option>
              </select>

              {/* Advanced Filters Toggle */}
              <button
                type="button"
                className={`btn btn-sm ${showAdvancedFilters || advancedFilterCount > 0 ? "segmented-on" : ""}`}
                onClick={() => setShowAdvancedFilters((prev) => !prev)}
                style={{ gap: 6 }}
                aria-expanded={showAdvancedFilters}
                aria-controls="leads-advanced-filters"
              >
                <SlidersHorizontal size={13} aria-hidden="true" />
                More filters{advancedFilterCount > 0 ? ` · ${advancedFilterCount} on` : ""}
              </button>

              {unverifiedLeads.length > 0 && (
                <button
                    type="button"
                    className={`btn btn-sm ${needsVerificationFilter ? "segmented-on" : ""}`}
                    onClick={() => {
                      setNeedsVerificationFilter((prev) => !prev);
                      setPage(1);
                    }}
                    aria-pressed={needsVerificationFilter}
                    title="Show only leads missing a verified contact"
                  >
                  Needs verification ({unverifiedLeads.length})
                </button>
              )}
              {(
                <button
                    type="button"
                    className={`btn btn-sm ${invalidFilter ? "segmented-on" : ""}`}
                    onClick={() => {
                      setInvalidFilter((prev) => !prev);
                      setPage(1);
                    }}
                    aria-pressed={invalidFilter}
                    title="Show only proven-invalid contacts (dead mailbox, no mail server, placeholder, or do-not-contact)"
                  >
                  Invalid contact ({invalidContactLeads.length})
                </button>
              )}
              <BulkVerifyContacts
                compact
                needsContact={countEmailGate(allLeads).needsContact}
                campaignId={campaignFilter !== "all" && campaignFilter !== "unassigned" ? campaignFilter : null}
                disabled={busy !== null}
                onDone={async () => { const leads = await listLeads(user.uid); setAllLeads(leads); }}
              />
            </div>

            {/* Advanced Filters Drawer */}
            {showAdvancedFilters && (
              <div
                id="leads-advanced-filters"
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(min(200px, 100%), 1fr))",
                  gap: 12,
                  padding: "12px 14px",
                  borderRadius: 8,
                  background: "var(--surface-2)",
                  border: "1px solid var(--line)",
                }}
              >
                <div>
                  <label className="tiny strong" htmlFor="leads-filter-location" style={{ display: "block", marginBottom: 4 }}>Location</label>
                  <input
                    className="input"
                    id="leads-filter-location"
                    style={{ width: "100%", minHeight: 40, fontSize: 13 }}
                    placeholder="City or region"
                    value={locationFilter}
                    onChange={(e) => {
                      setLocationFilter(e.target.value);
                      setPage(1);
                    }}
                  />
                </div>

                <div>
                  <label className="tiny strong" htmlFor="leads-filter-industry" style={{ display: "block", marginBottom: 4 }}>Industry</label>
                  <input
                    className="input"
                    id="leads-filter-industry"
                    style={{ width: "100%", minHeight: 40, fontSize: 13 }}
                    placeholder="Industry"
                    value={industryFilter}
                    onChange={(e) => {
                      setIndustryFilter(e.target.value);
                      setPage(1);
                    }}
                  />
                </div>

                <div>
                  <label className="tiny strong" htmlFor="leads-filter-size" style={{ display: "block", marginBottom: 4 }}>Company size</label>
                  <select
                    className="select"
                    id="leads-filter-size"
                    style={{ width: "100%", minHeight: 40, fontSize: 13 }}
                    value={companySizeFilter}
                    onChange={(e) => {
                      setCompanySizeFilter(e.target.value);
                      setPage(1);
                    }}
                  >
                    <option value="all">Any size</option>
                    <option value="1-10">1–10 employees</option>
                    <option value="11-50">11–50 employees</option>
                    <option value="51-200">51–200 employees</option>
                    <option value="200+">200+ employees</option>
                  </select>
                </div>

                <div>
                  <label className="tiny strong" htmlFor="leads-filter-date" style={{ display: "block", marginBottom: 4 }}>Date added</label>
                  <select
                    className="select"
                    id="leads-filter-date"
                    style={{ width: "100%", minHeight: 40, fontSize: 13 }}
                    value={dateAddedFilter}
                    onChange={(e) => {
                      setDateAddedFilter(e.target.value as typeof dateAddedFilter);
                      setPage(1);
                    }}
                  >
                    <option value="all">All time</option>
                    <option value="today">Added today</option>
                    <option value="7d">Last 7 days</option>
                    <option value="30d">Last 30 days</option>
                  </select>
                </div>

                <div>
                  <label className="tiny strong" htmlFor="leads-filter-score" style={{ display: "block", marginBottom: 4 }}>Score</label>
                  <select
                    className="select"
                    id="leads-filter-score"
                    style={{ width: "100%", minHeight: 40, fontSize: 13 }}
                    value={scoreFilter}
                    onChange={(e) => {
                      setScoreFilter(e.target.value as typeof scoreFilter);
                      setPage(1);
                    }}
                  >
                    <option value="all">All scores</option>
                    <option value="high">80 and above</option>
                    <option value="medium">60–79</option>
                    <option value="low">Under 60</option>
                  </select>
                </div>

                <div>
                  <label className="tiny strong" style={{ display: "block", marginBottom: 4 }}>Contact details available</label>
                  <div className="row" style={{ gap: 10, flexWrap: "wrap", marginTop: 4 }}>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer", fontSize: 11.5 }}>
                      <input
                        type="checkbox"
                        checked={hasEmailFilter}
                        onChange={(e) => {
                          setHasEmailFilter(e.target.checked);
                          setPage(1);
                        }}
                      />
                      Email
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer", fontSize: 11.5 }}>
                      <input
                        type="checkbox"
                        checked={hasPhoneFilter}
                        onChange={(e) => {
                          setHasPhoneFilter(e.target.checked);
                          setPage(1);
                        }}
                      />
                      Phone
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer", fontSize: 11.5 }}>
                      <input
                        type="checkbox"
                        checked={hasSocialFilter}
                        onChange={(e) => {
                          setHasSocialFilter(e.target.checked);
                          setPage(1);
                        }}
                      />
                      Social profiles
                    </label>
                  </div>
                </div>
              </div>
            )}

            <div
              className="row"
              style={{
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 8,
                borderTop: "1px solid var(--line-soft)",
                paddingTop: 10,
              }}
            >
              <div className="row" style={{ gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                <span className="filter-note">
                  Showing <strong style={{ color: "var(--ink)" }}>{filtered.length}</strong> of {allLeads.length}{" "}
                  prospects
                </span>
                {(
                  [
                    qualFilter !== "all" && {
                      label: `Qualification: ${qualFilter.replace("_", " ")}`,
                      clear: () => setQualFilter("all"),
                    },
                    campaignFilter !== "all" && {
                      label: `Campaign: ${campaignFilter === "unassigned" ? "Unassigned" : (campaignNames[campaignFilter] ?? campaignFilter)}`,
                      clear: () => setCampaignFilter("all"),
                    },
                    locationFilter && { label: `Location: ${locationFilter}`, clear: () => setLocationFilter("") },
                    industryFilter && { label: `Industry: ${industryFilter}`, clear: () => setIndustryFilter("") },
                    companySizeFilter !== "all" && {
                      label: `Size: ${companySizeFilter}`,
                      clear: () => setCompanySizeFilter("all"),
                    },
                    hasEmailFilter && { label: "Has email", clear: () => setHasEmailFilter(false) },
                    hasPhoneFilter && { label: "Has phone", clear: () => setHasPhoneFilter(false) },
                    hasSocialFilter && { label: "Has social profiles", clear: () => setHasSocialFilter(false) },
                    needsVerificationFilter && {
                      label: "Needs verification",
                      clear: () => setNeedsVerificationFilter(false),
                    },
                    invalidFilter && {
                      label: "Invalid contact",
                      clear: () => setInvalidFilter(false),
                    },
                    dateAddedFilter !== "all" && {
                      label: `Added: ${dateAddedFilter === "today" ? "today" : dateAddedFilter === "7d" ? "last 7 days" : "last 30 days"}`,
                      clear: () => setDateAddedFilter("all"),
                    },
                    scoreFilter !== "all" && {
                      label: `Score: ${scoreFilter === "high" ? "80+" : scoreFilter === "medium" ? "60–79" : "under 60"}`,
                      clear: () => setScoreFilter("all"),
                    },
                    query && {
                      label: `Search: “${query}”`,
                      clear: () => {
                        setQuery("");
                        setSearch("");
                      },
                    },
                  ] as ({ label: string; clear: () => void } | false | "")[]
                )
                  .filter((chip): chip is { label: string; clear: () => void } => Boolean(chip))
                  .map((chip) => (
                    <span
                      key={chip.label}
                      className="tiny"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        padding: "3px 6px 3px 10px",
                        borderRadius: 999,
                        background: "var(--surface-sunken)",
                        border: "1px solid var(--line)",
                        color: "var(--ink-2)",
                        fontWeight: 550,
                      }}
                    >
                      {chip.label}
                      <button
                        type="button"
                        className="chip-remove"
                        aria-label={`Remove filter: ${chip.label}`}
                        onClick={chip.clear}
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                  </span>
                  ))}
              </div>
              {hasActiveFilters && (
                <button type="button" className="btn btn-sm btn-ghost" onClick={clearAllFilters}>
                  Clear all filters
                </button>
              )}
            </div>
          </div>

          {deleteProgress && (
            <div style={{ padding: "0 16px 12px" }} role="status" aria-live="polite">
              <Banner tone="info">
                Deleting invalid-contact prospects… {deleteProgress.done} of {deleteProgress.total}
              </Banner>
            </div>
          )}
          {notice && (
            <div style={{ padding: "0 16px 12px" }}>
              <Banner tone={notice.tone}>{notice.text}</Banner>
            </div>
          )}
          {error && (
            <div style={{ padding: "0 16px 12px" }}>
              <ErrorBanner onRetry={() => void load()}>{error}</ErrorBanner>
            </div>
          )}

          {loading && allLeads.length === 0 ? (
            <LoadingState label="Loading prospects…" lines={3} />
          ) : error && allLeads.length === 0 ? (
            <EmptyState
              title="Prospects could not be loaded"
              actions={
                <button type="button" className="btn btn-sm btn-primary" onClick={() => void load()}>
                  Try again
                </button>
              }
            >
              This does not mean you have no prospects. Check your connection and try again.
            </EmptyState>
          ) : paged.length === 0 ? (
            <EmptyState
              title={hasActiveFilters || query ? "Nothing matches this view" : "No prospects yet"}
              actions={
                hasActiveFilters || query ? (
                  <button type="button" className="btn btn-sm" onClick={clearAllFilters}>
                    Clear filters
                  </button>
                ) : (
                  <>
                    <button type="button" className="btn btn-sm btn-primary" onClick={() => { setAddError(null); setNotice(null); setAddOpen(true); }}>
                      <Plus size={13} aria-hidden="true" />
                      Add a prospect
                    </button>
                    <Link className="btn btn-sm" href="/sheets">
                      Import from Sheets
                    </Link>
                  </>
                )
              }
            >
              {hasActiveFilters || query
                ? "A search matches business, contact, email and location. Nothing was changed, so clearing a filter widens the list straight away."
                : "Add a prospect by hand, or import a list from Google Sheets. Research and email drafting start as soon as a prospect is in the workspace."}
            </EmptyState>
          ) : (
            <>
            {checked.length > 0 && (
              <div
                className="selection-bar"
                role="region"
                aria-label="Actions for selected prospects"
                style={{ margin: "0 16px 12px" }}
              >
                <span style={{ fontWeight: 650, color: "var(--ink)", fontVariantNumeric: "tabular-nums" }}>
                  {checked.length} selected
                </span>
                <select
                  className="select"
                  style={{ width: 220, maxWidth: "100%" }}
                  aria-label="Campaign to move selected prospects to"
                  value={bulkCampaign}
                  onChange={(e) => setBulkCampaign(e.target.value)}
                >
                  <option value="">Move to campaign…</option>
                  {campaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <div className="row" style={{ marginLeft: "auto", gap: 8, flexWrap: "wrap" }}>
                  <button
                    className="btn btn-sm btn-primary"
                    type="button"
                    disabled={!bulkCampaign || busy !== null}
                    onClick={() => void moveTo(checked, bulkCampaign)}
                  >
                    {busy === "move" ? (
                      <>
                        <Loader2 size={12} className="spin" aria-hidden="true" />
                        Adding…
                      </>
                    ) : (
                      `Add to campaign (${checked.length})`
                    )}
                  </button>
                  <button
                    className="btn btn-sm"
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void moveTo(checked, null)}
                  >
                    Remove from campaign
                  </button>
                  <button className="btn btn-sm btn-ghost" type="button" onClick={() => setChecked([])}>
                    Clear selection
                  </button>
                </div>
              </div>
            )}
            <div className="mobile-only stack" style={{ gap: 10, padding: "0 12px 14px" }}>
              {paged.map((lead) => {
                const socials = lead.research?.socials ?? [];
                return (
                  <article
                    key={lead.id}
                    className="card"
                    style={{ padding: 12, borderRadius: 12, display: "grid", gap: 8, minWidth: 0 }}
                  >
                    <div className="row" style={{ justifyContent: "space-between", gap: 8, minWidth: 0 }}>
                      <input
                        type="checkbox"
                        aria-label={`Select ${lead.business ?? lead.email ?? lead.id}`}
                        checked={checked.includes(lead.id)}
                        onChange={(e) =>
                          setChecked((prev) =>
                            e.target.checked ? [...prev, lead.id] : prev.filter((id) => id !== lead.id),
                          )
                        }
                      />
                      <button
                        type="button"
                        onClick={() => setSelected(lead)}
                        className="strong"
                        style={{
                          border: 0,
                          background: "none",
                          padding: 0,
                          textAlign: "left",
                          minWidth: 0,
                          flex: 1,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          fontSize: 15,
                        }}
                      >
                        {lead.business ?? lead.email ?? "Untitled lead"}
                      </button>
                      <span className={`score ${scoreClass(lead.score)}`} style={{ flexShrink: 0 }}>
                        {lead.score ?? "—"}
                      </span>
                    </div>
                    <div
                      className="tiny muted"
                      style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}
                    >
                      {lead.email ?? lead.contact_name ?? "No verified email yet"}
                    </div>
                    <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                      <Badge tone={statusTone(lead.status)}>{label(lead.status)}</Badge>
                      <span className="tiny muted">
                        {lead.campaign_id ? campaignNames[lead.campaign_id] : "Unassigned"}
                      </span>
                    </div>
                    <div className="row" style={{ justifyContent: "space-between", gap: 8, minWidth: 0 }}>
                      <div className="tiny muted row" style={{ gap: 8, minWidth: 0, flexWrap: "nowrap" }}>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {lead.location ?? lead.industry ?? "—"}
                        </span>
                        {lead.phone && <Phone size={13} aria-label="Phone available" style={{ flexShrink: 0 }} />}
                        {socials.some((s) => /linkedin/i.test(s.platform)) && (
                          <Link2 size={13} aria-label="LinkedIn available" style={{ flexShrink: 0 }} />
                        )}
                        {lead.website && <Globe size={13} aria-label="Website available" style={{ flexShrink: 0 }} />}
                      </div>
                      <MoreActionsMenu
                        items={[
                          { label: "Open prospect", onSelect: () => setSelected(lead) },
                          {
                            label: "Delete prospect",
                            section: "Danger zone",
                            tone: "danger",
                            disabled: busy === lead.id,
                            onSelect: () => void remove(lead),
                          },
                        ]}
                      />
                    </div>
                  </article>
                );
              })}
            </div>
            <div className="table-wrap desktop-only">
              <table className="leads-table">
                <thead>
                  <tr>
                    <th style={{ width: 34 }}>
                      <input
                        type="checkbox"
                        aria-label="Select this page"
                        checked={paged.length > 0 && paged.every((l) => checked.includes(l.id))}
                        onChange={(e) =>
                          setChecked((prev) =>
                            e.target.checked
                              ? Array.from(new Set([...prev, ...paged.map((l) => l.id)]))
                              : prev.filter((id) => !paged.some((l) => l.id === id)),
                          )
                        }
                      />
                    </th>
                    <th style={{ width: 244 }}>Prospect</th>
                    <th style={{ width: 232 }}>Contact</th>
                    <th style={{ width: 146 }}>Location</th>
                    <th className="num" style={{ width: 70 }}>Score</th>
                    <th style={{ width: 126 }}>Status</th>
                    <th className="actions-head" style={{ width: 56 }}><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {paged.map((lead) => (
                    <tr
                      key={lead.id}
                      className="clickable"
                      data-selected={checked.includes(lead.id) ? "true" : "false"}
                      onClick={() => setSelected(lead)}
                    >
                      <td onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${lead.business ?? lead.email ?? lead.id}`}
                          checked={checked.includes(lead.id)}
                          onChange={(e) =>
                            setChecked((prev) =>
                              e.target.checked ? [...prev, lead.id] : prev.filter((id) => id !== lead.id),
                            )
                          }
                        />
                      </td>
                      <td style={{ minWidth: 0 }}>
                        <div className="strong truncate" title={lead.business ?? undefined}>{lead.business ?? "—"}</div>
                        <div className="tiny muted truncate" style={{ marginTop: 2 }}>
                          {[lead.industry, lead.campaign_id ? campaignNames[lead.campaign_id] : "Unassigned"]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      </td>
                      <td style={{ minWidth: 0 }}>
                        {isLeadMissingVerifiedContact(lead).needsVerification ? (
                          <>
                            <div className="truncate" style={{ fontSize: 12.8 }} title={lead.email ?? undefined}>{lead.email ?? lead.contact_name ?? "No email found"}</div>
                            <div style={{ marginTop: 3 }}>
                              {(() => {
                                const verdict = leadContactVerification(lead);
                                return (
                                  <span title={verdict.reason ?? undefined}>
                                    <Badge tone={verdict.invalid ? "bad" : "warn"}>{verdict.label}</Badge>
                                  </span>
                                );
                              })()}
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="truncate" style={{ fontSize: 12.8 }}>
                              {lead.email ?? lead.contact_name ?? "—"}
                            </div>
                            <div className="row" style={{ gap: 6, marginTop: 3, alignItems: "center" }}>
                              <span className="tiny muted truncate" style={{ minWidth: 0 }}>
                                {[lead.contact_name ?? "", lead.role]
                                  .filter(Boolean)
                                  .join(" · ") || "No named contact"}
                              </span>
                              <span className="row" style={{ gap: 4, flexShrink: 0, color: "var(--ink-2)" }}>
                                {lead.phone && <Phone size={12} aria-label="Phone available" />}
                                {(lead.research?.socials ?? []).some((s) => /linkedin/i.test(s.platform)) && (
                                  <Link2 size={12} aria-label="LinkedIn available" />
                                )}
                                {lead.website && <Globe size={12} aria-label="Website available" />}
                              </span>
                            </div>
                          </>
                        )}
                      </td>
                      <td className="tiny" style={{ minWidth: 0 }}>
                        <div className="truncate">{lead.location ?? "—"}</div>
                      </td>
                      <td className="num">
                        <span className={`score ${scoreClass(lead.score)}`}>{lead.score ?? "—"}</span>
                      </td>
                      <td>
                        <Badge tone={statusTone(lead.status)}>{label(lead.status)}</Badge>
                      </td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <div className="row-actions">
                          <MoreActionsMenu
                            items={[
                              { label: "Open prospect", onSelect: () => setSelected(lead) },
                              {
                                label: "Delete prospect",
                                section: "Danger zone",
                                tone: "danger",
                                disabled: busy === lead.id,
                                onSelect: () => void remove(lead),
                              },
                            ]}
                          />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </>
          )}
          <div style={{ padding: "0 16px 14px" }}>
            <Pager page={clampedPage} pageSize={PAGE_SIZE} total={filtered.length} onPage={setPage} />
          </div>
        </Card>
      </div>

      <LeadDetail
        key={selected?.id ?? "none"}
        ownerId={user.uid}
        lead={selected}
        campaigns={campaigns}
        busy={busy === selected?.id || busy === "move"}
        onClose={closeLead}
        onSave={async (patch) => (selected ? update(selected.id, patch) : "No prospect is open.")}
        onMove={async (campaignId) => (selected ? moveTo([selected.id], campaignId) : "No prospect is open.")}
        onDelete={() => selected && void remove(selected)}
        onVerified={async () => {
          const leads = await listLeads(user.uid);
          setAllLeads(leads);
          if (selected) setSelected(leads.find((l) => l.id === selected.id) ?? selected);
        }}
      />

      <Modal open={addOpen} onClose={() => { if (busy !== "create") setAddOpen(false); }} title="Add a prospect">
        <p className="hint" style={{ marginBottom: 12 }}>
          A business name or an email address is enough to start. Everything else can be added later.
        </p>
        {addError && (
          <div style={{ marginBottom: 12 }}>
            <Banner tone="bad">{addError}</Banner>
          </div>
        )}
        <fieldset disabled={busy === "create"} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
        <div className="grid grid-2">
          <Field label="Business name">
            <input
              className="input"
              value={newLead.business}
              onChange={(e) => setNewLead((p) => ({ ...p, business: e.target.value }))}
            />
          </Field>
          <Field label="Email address">
            <input
              className="input"
              type="email"
              value={newLead.email}
              onChange={(e) => setNewLead((p) => ({ ...p, email: e.target.value }))}
            />
          </Field>
          <Field label="Contact name">
            <input
              className="input"
              value={newLead.contact_name}
              onChange={(e) => setNewLead((p) => ({ ...p, contact_name: e.target.value }))}
            />
          </Field>
          <Field label="Role">
            <input
              className="input"
              value={newLead.role}
              onChange={(e) => setNewLead((p) => ({ ...p, role: e.target.value }))}
            />
          </Field>
          <Field label="Website">
            <input
              className="input"
              value={newLead.website}
              onChange={(e) => setNewLead((p) => ({ ...p, website: e.target.value }))}
              placeholder="https://example.com"
            />
          </Field>
          <Field label="Industry">
            <input
              className="input"
              value={newLead.industry}
              onChange={(e) => setNewLead((p) => ({ ...p, industry: e.target.value }))}
            />
          </Field>
          <Field label="Location">
            <input
              className="input"
              value={newLead.location}
              onChange={(e) => setNewLead((p) => ({ ...p, location: e.target.value }))}
            />
          </Field>
          <Field label="Assign to campaign">
            <select
              className="select"
              value={newLead.campaignId}
              onChange={(e) => setNewLead((p) => ({ ...p, campaignId: e.target.value }))}
            >
              <option value="">Leave unassigned</option>
              {campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="Notes">
          <textarea
            className="textarea"
            value={newLead.notes}
            onChange={(e) => setNewLead((p) => ({ ...p, notes: e.target.value }))}
          />
        </Field>
        </fieldset>
        <div className="row" style={{ gap: 8, marginTop: 4 }}>
          <button className="btn btn-primary" disabled={busy === "create"} onClick={() => void handleAddLead()} type="button">
            {busy === "create" ? "Adding…" : "Add lead"}
          </button>
          <button className="btn btn-ghost" disabled={busy === "create"} onClick={() => setAddOpen(false)} type="button">
            Cancel
          </button>
        </div>
      </Modal>
    </main>
  );
}

function LeadDetail({
  ownerId,
  lead,
  campaigns,
  busy,
  onClose,
  onSave,
  onMove,
  onDelete,
  onVerified,
}: {
  ownerId: string;
  lead: Lead | null;
  campaigns: Campaign[];
  busy: boolean;
  onClose: () => void;
  onSave: (patch: { manual_research?: string | null; status?: LeadStatus; action?: "requeue" }) => Promise<string | null>;
  onMove: (campaignId: string | null) => Promise<string | null>;
  onDelete: () => void;
  onVerified: () => Promise<void>;
}) {
  const [hydratedLead, setHydratedLead] = useState<Lead | null>(lead);
  const [manualOverride, setManualOverride] = useState<string | null>(null);
  const [askAiOpen, setAskAiOpen] = useState(false);
  const [hydrating, setHydrating] = useState(Boolean(lead));
  const [hydrationError, setHydrationError] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [hydrationAttempt, setHydrationAttempt] = useState(0);
  const leadId = lead?.id ?? null;

  // List rows omit research and manual notes, so the drawer always loads
  // the full record. Until it arrives, saving notes is disabled: the
  // empty box would otherwise overwrite stored notes with blank text.
  useEffect(() => {
    if (!leadId) return;
    let active = true;
    void getLeadDetail(ownerId, leadId)
      .then((full) => {
        if (!active) return;
        if (full) {
          setHydratedLead((prev) =>
            prev?.id === full.id
              ? { ...full, status: prev.status, campaign_id: prev.campaign_id }
              : full,
          );
        } else {
          setHydrationError("This prospect could not be found. It may have been deleted.");
        }
      })
      .catch((err) => {
        if (active) setHydrationError(errorMessage(err));
      })
      .finally(() => {
        if (active) setHydrating(false);
      });
    return () => {
      active = false;
    };
  }, [ownerId, leadId, hydrationAttempt]);

  // Merge the freshest list row over the hydrated record, keeping the
  // research/notes that list rows do not carry.
  const activeLead =
    lead && hydratedLead?.id === lead.id
      ? {
          ...hydratedLead,
          ...lead,
          research: lead.research ?? hydratedLead.research,
          manual_research: lead.manual_research ?? hydratedLead.manual_research,
        }
      : lead;
  const manual = manualOverride ?? activeLead?.manual_research ?? "";
  if (!activeLead) return null;

  const research = activeLead.research;
  const qualification = activeLead.score_reason;

  const narrative = `${activeLead.business || "Prospect"} in ${activeLead.location || "unspecified location"}. Status: ${label(activeLead.status)}. ${research?.summary ? `Research summary: ${research.summary}.` : "No research summary stored."} ${qualification?.opportunity ? `Observed opportunity: ${qualification.opportunity}.` : ""} ${qualification?.reasons?.length ? `Qualification reasons: ${qualification.reasons.join(". ")}.` : ""} ${qualification?.disqualify_reason ? `Disqualification reason: ${qualification.disqualify_reason}.` : ""}`;

  return (
    <>
      <Modal open={Boolean(activeLead)} onClose={onClose} title={activeLead.business ?? "Prospect"} large>
        <div className="row" style={{ marginBottom: 16, alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Badge tone={statusTone(activeLead.status)}>{label(activeLead.status)}</Badge>
          {activeLead.priority && <Badge tone={priorityTone(activeLead.priority)}>{label(activeLead.priority)} priority</Badge>}
          {activeLead.score !== null && (
            <span className="tiny muted" style={{ fontVariantNumeric: "tabular-nums" }}>
              Score <strong style={{ color: "var(--ink)" }}>{activeLead.score}</strong> / 100
            </span>
          )}
          <div className="row-end row" style={{ gap: 4 }}>
            <NarratorControl text={narrative} />
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setAskAiOpen(true)}
              title="Ask AI about this prospect's research"
            >
              <Bot size={13} aria-hidden="true" />
              Ask AI
            </button>
          </div>
        </div>

      {hydrating && (
        <div style={{ marginBottom: 12 }} role="status" aria-live="polite">
          <Banner tone="info">Loading full prospect details…</Banner>
        </div>
      )}
      {hydrationError && (
        <div style={{ marginBottom: 12 }}>
          <Banner tone="bad">
            Could not load full details: {hydrationError} Saving is disabled so stored notes are not overwritten.{" "}
            <button className="btn btn-sm" style={{ marginLeft: 8 }} type="button" onClick={() => {
                setHydrating(true);
                setHydrationError(null);
                setHydrationAttempt((n) => n + 1);
              }}>
              Retry
            </button>
          </Banner>
        </div>
      )}
      {localError && (
        <div style={{ marginBottom: 12 }}>
          <Banner tone="bad">{localError}</Banner>
        </div>
      )}

      <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 8 }}>Contact</div>
      <dl className="kv" style={{ marginBottom: 20 }}>
        <dt>Email</dt>
        <dd className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          <span>{activeLead.email ?? "—"}</span>
          {activeLead.research?.email_type && (
            <Badge tone={activeLead.research.email_type === "direct" ? "ok" : "info"}>
              {activeLead.research.email_type === "direct" ? "Direct inbox" : "Role inbox"}
            </Badge>
          )}
          {activeLead.research?.mx_verified && <Badge tone="ok">MX verified</Badge>}
          {isLeadMissingVerifiedContact(activeLead).needsVerification && (
            <BulkVerifyContacts compact needsContact={1} leadIds={[activeLead.id]} onDone={onVerified} />
          )}
        </dd>
        <dt>Contact check</dt>
        <dd>
          {(() => {
            const verdict = leadContactVerification(activeLead);
            return (
              <span className="row" style={{ gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                <Badge tone={verdict.state === "verified" ? "ok" : verdict.invalid ? "bad" : "warn"}>
                  {verdict.label}
                </Badge>
                {verdict.reason && <span className="tiny">{verdict.reason}</span>}
                {verdict.checkedAt && (
                  <span className="tiny muted">Checked {fmtDate(verdict.checkedAt)}</span>
                )}
                {!verdict.state && <span className="tiny muted">Not checked yet — run Verify contact.</span>}
              </span>
            );
          })()}
        </dd>
        <dt>Phone</dt>
        <dd>{activeLead.phone ? <a href={`tel:${activeLead.phone}`}>{activeLead.phone}</a> : "—"}</dd>
        <dt>Contact</dt>
        <dd>
          {activeLead.contact_name ?? "—"} {activeLead.role ? `· ${activeLead.role}` : ""}
        </dd>
        {(activeLead.research?.socials?.length ?? 0) > 0 && (
          <>
            <dt>Social profiles</dt>
            <dd className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              {activeLead.research!.socials!.map((soc, idx) => (
                <a key={idx} href={soc.url} target="_blank" rel="noreferrer" className="tiny">
                  {soc.platform}
                </a>
              ))}
            </dd>
          </>
        )}
        {(activeLead.research?.contact_source_urls?.length ?? 0) > 0 && (
          <>
            <dt>Contact sources</dt>
            <dd className="stack" style={{ gap: 2 }}>
              {activeLead.research!.contact_source_urls!.slice(0, 4).map((src, idx) => (
                <a key={idx} href={src.sourceUrl} target="_blank" rel="noreferrer" className="tiny">
                  [{src.channel}] {src.sourceUrl}
                </a>
              ))}
            </dd>
          </>
        )}
        <dt>Website</dt>
        <dd>
          {activeLead.website ? (
            <a href={activeLead.website} target="_blank" rel="noreferrer">
              {activeLead.website}
            </a>
          ) : (
            "—"
          )}
        </dd>
        <dt>Location · industry</dt>
        <dd>
          {activeLead.location ?? "—"} · {activeLead.industry ?? "—"}
        </dd>
        <dt>Source</dt>
        <dd>
          {activeLead.source ?? "—"} {activeLead.sheet_row ? `· row ${activeLead.sheet_row}` : ""}
        </dd>
        <dt>Researched</dt>
        <dd>{activeLead.research_at ? fmtDay(activeLead.research_at) : "Not researched yet"}</dd>
      </dl>

      <div className="grid grid-2">
        <div className="stack">
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 8 }}>Research</div>
            {research ? (
              <>
                <p style={{ fontSize: 13.2 }}>{research.summary}</p>
                <div className="row" style={{ gap: 6, marginBottom: 8 }}>
                  <Badge tone={research.insufficient_data ? "warn" : "ok"}>
                    Confidence {research.confidence} / 100
                  </Badge>
                  <Badge>Website {research.website_status.replace(/_/g, " ")}</Badge>
                </div>
                {research.findings.length > 0 && (
                  <ul style={{ fontSize: 12.8, paddingLeft: 16 }}>
                    {research.findings.map((finding, index) => (
                      <li key={index} style={{ marginBottom: 4 }}>
                        <span className="strong">{finding.area}</span> ({finding.severity}): {finding.observation}
                        {finding.evidence && <span className="tiny"> — evidence: {finding.evidence}</span>}
                      </li>
                    ))}
                  </ul>
                )}
                {research.inferences.length > 0 && (
                  <p className="tiny">Unverified inferences: {research.inferences.join("; ")}</p>
                )}
                <p className="tiny" style={{ marginTop: 6 }}>
                  <strong>Angle:</strong> {research.recommended_angle}
                </p>
                {(research.audit_evidence?.length || research.mobile_screenshot_url || research.verified_site_issues?.length) && (
                  <div
                    style={{
                      marginTop: 10,
                      padding: "10px 12px",
                      borderRadius: 8,
                      border: "1px solid var(--line)",
                      background: "var(--surface-2)",
                    }}
                  >
                    <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 8 }}>Verified website issues</div>
                    <div className="row" style={{ gap: 10, alignItems: "flex-start", flexWrap: "wrap" }}>
                      {research.mobile_screenshot_url && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={research.mobile_screenshot_url}
                          alt={`Mobile view of ${activeLead.business || "website"}`}
                          style={{
                            width: 104,
                            height: "auto",
                            maxHeight: 190,
                            objectFit: "cover",
                            borderRadius: 6,
                            border: "1px solid var(--line-soft)",
                            flexShrink: 0,
                          }}
                        />
                      )}
                      <div style={{ flex: 1, minWidth: 180 }}>
                        {research.audit_evidence && research.audit_evidence.length > 0 ? (
                          <ul style={{ fontSize: 12.2, paddingLeft: 16, margin: 0 }}>
                            {research.audit_evidence.map((ev, idx) => (
                              <li key={idx} style={{ marginBottom: 5 }}>
                                <Badge tone="info">{ev.severity === "major" ? "Major" : "Minor"}</Badge>{" "}
                                <Badge tone="info">{ev.evidence_type}</Badge>{" "}
                                <span className="strong">{ev.issue}</span>
                                <div className="tiny muted">Proof: {ev.proof}</div>
                              </li>
                            ))}
                          </ul>
                        ) : (research.verified_site_issues?.length ?? 0) > 0 ? (
                          <ul style={{ fontSize: 12.2, paddingLeft: 16, margin: 0 }}>
                            {research.verified_site_issues!.slice(0, 3).map((issue, idx) => (
                              <li key={idx}>{issue.issue}</li>
                            ))}
                          </ul>
                        ) : (
                          <p className="tiny muted" style={{ margin: 0 }}>
                            No urgent mobile issues were verified.
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <p className="tiny">No research yet. Run it from Prospect research, or add your own notes.</p>
            )}
          </div>

          <div>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 8 }}>Qualification</div>
            {qualification ? (
              <>
                <p style={{ fontSize: 13 }}>{qualification.opportunity}</p>
                <ul className="tiny" style={{ paddingLeft: 16 }}>
                  {(qualification.reasons ?? []).map((reason, index) => (
                    <li key={index}>{reason}</li>
                  ))}
                </ul>
                {qualification.disqualify_reason && (
                  <p className="tiny">Why not qualified: {qualification.disqualify_reason}</p>
                )}
                <p className="tiny">
                  Recommended service: {qualification.recommended_service ?? "—"} · Value:{" "}
                  {qualification.value_tier ?? "—"}
                </p>
              </>
            ) : (
              <p className="tiny">Not scored yet. Qualification runs after research.</p>
            )}
          </div>
        </div>

        <div className="stack">
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 8 }}>Your notes</div>
            <textarea
              className="textarea"
              value={manual}
              disabled={hydrating || Boolean(hydrationError)}
              onChange={(e) => setManualOverride(e.target.value)}
              placeholder="What you know about this business, and anything the email should take into account."
            />
            <div className="row" style={{ marginTop: 8 }}>
              <button
                className="btn btn-sm"
                disabled={busy || hydrating || Boolean(hydrationError)}
                type="button"
                onClick={() =>
                  void onSave({ manual_research: manual }).then((err) => {
                    setLocalError(err);
                    if (!err) {
                      setManualOverride(null);
                      setHydratedLead((prev) => (prev ? { ...prev, manual_research: manual } : prev));
                    }
                  })
                }
              >
                {busy ? "Saving…" : hydrating ? "Loading…" : "Save notes"}
              </button>
              <button
                className="btn btn-sm"
                disabled={busy || hydrating || Boolean(hydrationError)}
                type="button"
                onClick={() =>
                  void onSave({ manual_research: manual, action: "requeue" }).then((err) => {
                    setLocalError(err);
                    if (!err) {
                      setManualOverride(null);
                      setHydratedLead((prev) =>
                        prev
                          ? { ...prev, manual_research: manual, research: null, research_at: null, score: null, score_reason: null }
                          : prev,
                      );
                    }
                  })
                }
              >
                Save and re-research
              </button>
            </div>
            <p className="hint" style={{ marginTop: 6 }}>
              “Save and re-research” replaces the stored research and queues this prospect again, with your
              notes included.
            </p>
          </div>

          <Field label="Status" hint="Changing this by hand overrides the pipeline stage.">
            <select
              className="select"
              value={activeLead.status}
              disabled={busy || hydrating}
              onChange={(e) =>
                void onSave({ status: e.target.value as LeadStatus }).then((err) => setLocalError(err))
              }
            >
              {(
                [
                  "new",
                  "queued_research",
                  "researched",
                  "qualified",
                  "disqualified",
                  "needs_research",
                  "needs_contact",
                  "email_generated",
                  "approved",
                  "sent",
                  "replied",
                  "bounced",
                  "followup_pending",
                  "converted",
                  "unsubscribed",
                  "suppressed",
                ] as LeadStatus[]
              ).map((value) => (
                <option key={value} value={value}>
                  {label(value)}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Campaign">
            <select
              className="select"
              value={activeLead.campaign_id ?? ""}
              disabled={busy || hydrating}
              onChange={(e) => void onMove(e.target.value || null).then((err) => setLocalError(err))}
            >
              <option value="">No campaign</option>
              {campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {c.id === activeLead.campaign_id ? " (current)" : ""}
                </option>
              ))}
            </select>
            <p className="hint" style={{ marginTop: 6 }}>
              Moving a prospect keeps its research, score and email history. An untouched prospect joins the new
              campaign&apos;s research queue; one already contacted keeps its stage so it is never emailed twice.
            </p>
          </Field>

          {activeLead.extra && (
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 8 }}>Extra sheet data</div>
              <p className="tiny">{activeLead.extra}</p>
            </div>
          )}
          <div style={{ borderTop: "1px solid var(--line-soft)", paddingTop: 12 }}>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 8 }}>Danger zone</div>
            <button className="btn btn-sm btn-danger" disabled={busy || hydrating} onClick={onDelete} type="button">
              Delete prospect
            </button>
            <p className="hint" style={{ marginTop: 6 }}>
              Deletes this prospect with its emails, follow-ups and replies.
            </p>
          </div>
        </div>
      </div>
    </Modal>

    {askAiOpen && (
      <AskAiResearchModal
        open={askAiOpen}
        onClose={() => setAskAiOpen(false)}
        prospectName={activeLead.business || activeLead.email || "Prospect"}
        prospectData={activeLead as unknown as Record<string, unknown>}
      />
    )}
  </>
  );
}
