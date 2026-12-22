import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { classifyReplyContext } from "./reply-context";
import { fallbackSuggestedReply } from "./suggested-reply-fallback";
import { classifyReplyFast } from "./gmail-reply-sync";
import { buildGettingStartedChecklist } from "./getting-started";
import { searchHelpTopics, SUPPORT_EMAIL } from "./help-content";
import { copyTextToClipboard } from "./clipboard";

const PITCH = /homepage concept|quick call|book a|pricing|what we (?:do|offer)|our services/i;

test("out-of-office: classified, return date kept, suggestion waits and never pitches", () => {
  const body =
    "Thank you for your email. I am out of office on annual leave and will return on Monday 5 January. I will reply when I am back.";
  const context = classifyReplyContext({ subject: "Automatic reply: Hello", body, classification: "interested" });
  assert.equal(context?.kind, "out_of_office");
  assert.match(context?.returnDate ?? "", /Monday 5 January/);
  assert.match(context?.recommendedAction ?? "", /Wait/);

  const suggestion = fallbackSuggestedReply({
    classification: "interested", // misclassified upstream — context must win
    body,
    business: "Grace Fellowship",
    contactName: "Pastor Mark",
    senderName: "Godswill",
  });
  assert.match(suggestion, /Wait — do not send this yet/);
  assert.match(suggestion, /Monday 5 January/);
  assert.doesNotMatch(suggestion, PITCH);
  assert.equal(classifyReplyFast(body).classification, "out_of_office");
});

test("auto-reply: ticket/unmonitored acknowledgements wait, never pitch", () => {
  for (const body of [
    "This is an automated message. Your ticket has been created and our team will respond within two working days. Do not reply to this email.",
    "Thank you for contacting us. We will get back to you shortly. This mailbox is not monitored.",
    "Your message has been received. This is an auto-reply confirming receipt.",
  ]) {
    const context = classifyReplyContext({ body, classification: "more_info" });
    assert.equal(context?.kind, "auto_reply", body);
    const suggestion = fallbackSuggestedReply({ classification: "more_info", body, business: "Grace Fellowship" });
    assert.match(suggestion, /Wait — do not send this yet/);
    assert.doesNotMatch(suggestion, PITCH);
    assert.equal(classifyReplyFast(body).classification, "auto_reply");
  }
});

test("job application: thanked courteously, no pitch, no promise", () => {
  for (const body of [
    "Dear Pastor, I am writing to apply for the position of youth minister. Please find attached my CV. I would love to join your team.",
    "Hello, are you hiring at the moment? My resume is attached and I am interested in any openings.",
    "I would like to apply for a role at your church. My cover letter and résumé are enclosed — attached is my resume.",
  ]) {
    const context = classifyReplyContext({ body, classification: "interested" });
    assert.equal(context?.kind, "job_application", body);
    const suggestion = fallbackSuggestedReply({
      classification: "interested",
      body,
      business: "Grace Fellowship",
      contactName: "Sarah",
      senderName: "Godswill",
    });
    assert.match(suggestion, /Thank you/);
    assert.match(suggestion, /not the right person for hiring/);
    assert.doesNotMatch(suggestion, PITCH);
    assert.doesNotMatch(suggestion, /interview|you(?:'re| are) hired|offer you/i);
    assert.equal(classifyReplyFast(body).classification, "job_application");
  }
});

test("ordinary human replies are not swallowed by context classification", () => {
  for (const body of [
    "Thanks for reaching out. We just hired a new pastor, so timing is tricky — what would a refresh cost?",
    "Sounds good, send it over. I will reply on Monday after our team meeting.",
    "We are interested. Our office manager is away this week but I can talk Thursday.",
    "Not interested, thanks. Please remove me from your list.",
  ]) {
    assert.equal(classifyReplyContext({ body }), null, body);
  }
  // Stored classification alone still protects the suggestion.
  assert.equal(classifyReplyContext({ classification: "out_of_office" })?.kind, "out_of_office");
  assert.equal(classifyReplyContext({ classification: "auto_reply" })?.kind, "auto_reply");
  assert.equal(classifyReplyContext({ classification: "job_application" })?.kind, "job_application");
});

test("suggested-reply generation short-circuits no-pitch contexts before AI", () => {
  const server = readFileSync(new URL("./suggested-reply.ts", import.meta.url), "utf8");
  const contextAt = server.indexOf("classifyReplyContext({");
  const aiAt = server.indexOf("analyseReplyServer(");
  assert.ok(contextAt > -1 && aiAt > -1 && contextAt < aiAt, "context check runs before AI");
  assert.match(server, /recommendedAction: context\.recommendedAction/);

  const route = readFileSync(
    new URL("../app/api/conversations/suggested-reply/route.ts", import.meta.url),
    "utf8",
  );
  assert.match(route, /existing && !body\.force && !context/, "stale pitch is regenerated");

  const page = readFileSync(new URL("../app/conversations/page.tsx", import.meta.url), "utf8");
  assert.match(page, /auto_reply: "Auto-reply"/);
  assert.match(page, /job_application: "Job application"/);
  assert.match(page, /do not pitch/);
});

test("getting-started checklist is truthful from real state only", () => {
  const fresh = buildGettingStartedChecklist({
    knowledgeReady: false,
    missingProfileDetails: ["business name"],
    googleConnected: false,
    googleCanSend: null,
    leadsTotal: 0,
    campaignsTotal: 0,
    draftsTotal: 0,
    sentTotal: 0,
  });
  assert.equal(fresh.doneCount, 0);
  assert.equal(fresh.complete, false);
  assert.equal(fresh.nextStep?.id, "knowledge");
  assert.match(fresh.steps[0].hint, /business name/);

  // A Google token without verified send permission is NOT done.
  const tokenOnly = buildGettingStartedChecklist({
    knowledgeReady: true,
    googleConnected: true,
    googleCanSend: null,
    leadsTotal: 10,
    campaignsTotal: 1,
    draftsTotal: 2,
    sentTotal: 0,
  });
  const google = tokenOnly.steps.find((step) => step.id === "google");
  assert.equal(google?.done, false);
  assert.match(google?.hint ?? "", /not verified/);

  const cannotSend = buildGettingStartedChecklist({
    knowledgeReady: true,
    googleConnected: true,
    googleCanSend: false,
    leadsTotal: 10,
    campaignsTotal: 1,
    draftsTotal: 2,
    sentTotal: 3,
  });
  assert.equal(cannotSend.steps.find((step) => step.id === "google")?.done, false);
  assert.match(cannotSend.steps.find((step) => step.id === "google")?.hint ?? "", /cannot send/);

  const done = buildGettingStartedChecklist({
    knowledgeReady: true,
    googleConnected: true,
    googleCanSend: true,
    leadsTotal: 10,
    campaignsTotal: 1,
    draftsTotal: 2,
    sentTotal: 3,
  });
  assert.equal(done.complete, true);
  assert.equal(done.doneCount, done.total);
  assert.equal(done.nextStep, null);
});

test("help center: searchable topics, support contact, nav and route wired", () => {
  assert.ok(searchHelpTopics("").length >= 8);
  assert.ok(searchHelpTopics("held gatekeeper").some((topic) => topic.id === "gatekeeper"));
  assert.ok(searchHelpTopics("cannot send").some((topic) => topic.id === "google-connection"));
  assert.equal(searchHelpTopics("zzz-no-such-topic").length, 0);
  assert.match(SUPPORT_EMAIL, /@/);

  const page = readFileSync(new URL("../app/help/page.tsx", import.meta.url), "utf8");
  assert.match(page, /buildGettingStartedChecklist/);
  assert.match(page, /loadDashboardBundle/);
  assert.match(page, /mailto:\$\{SUPPORT_EMAIL\}/);
  assert.match(page, /could not be loaded, so nothing here is guessed/);

  for (const file of ["../components/Shell.tsx", "../components/mobile/MobileMenuSheet.tsx", "./routes.ts"]) {
    assert.match(readFileSync(new URL(file, import.meta.url), "utf8"), /"\/help"/, file);
  }
  const dashboard = readFileSync(
    new URL("../components/dashboard/DashboardView.tsx", import.meta.url),
    "utf8",
  );
  assert.match(dashboard, /buildGettingStartedChecklist/);
  assert.doesNotMatch(dashboard, /setupDone \/ 4/);
});

test("silent failures: clipboard reports truth, no fake Copied, alerts revert, sign-out toasts", async () => {
  // No clipboard in this environment: must resolve false, never throw/claim.
  assert.equal(await copyTextToClipboard("secret"), false);

  for (const file of [
    "../components/FormattedChatMessage.tsx",
    "../components/admin/Admin2faGate.tsx",
    "../components/admin/AdminSecurityTab.tsx",
    "../app/conversations/page.tsx",
    "../app/help/page.tsx",
  ]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /navigator\.clipboard/, file);
    assert.match(source, /copyTextToClipboard/, file);
  }

  const shell = readFileSync(new URL("../components/Shell.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(shell, /optimistic UI/);
  assert.match(shell, /setAlertsFeed\(previous\)/);
  assert.match(shell, /toast\.error\("Could not mark/);
  assert.match(shell, /toast\.error\("Sign out failed"/);
  assert.doesNotMatch(shell, /void signOut\(\)/);

  const auth = readFileSync(new URL("../components/AuthProvider.tsx", import.meta.url), "utf8");
  assert.match(auth, /setWorkspaceIssue\(classifyWorkspaceError\(err\)\)/);
});
