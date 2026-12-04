"use client";

import {
  ArrowDown,
  ArrowRight,
  Check,
  Clock,
  MessageSquare,
  Search,
  ShieldCheck,
  Rocket,
} from "lucide-react";
import { BrandLockup } from "./BrandMark";
import { ThemeToggle } from "./ThemeToggle";

const STEPS = [
  {
    n: "01",
    title: "Tell us what you do in 60 seconds",
    body: "Skip the endless settings forms. Tap your offer, who you help, and how you like to open conversations. You'll see a real sample email for your niche before you even reach the dashboard.",
  },
  {
    n: "02",
    title: "Real live research, zero made-up issues",
    body: "Before a single draft is written, we read their live website and check for real navigation, layout, or outdated-page gaps. We also verify real contact details. If we can't verify a fact, we won't fake it.",
  },
  {
    n: "03",
    title: "Short, human emails that get a hand raised",
    body: "Every draft opens with something genuinely specific about them, names a real issue costing them results, skips the awkward \"Hi, my name is...\" pitch, and ends with an easy, low-pressure way to say yes.",
  },
  {
    n: "04",
    title: "You stay in full control",
    body: "Review every email in one calm place, ask the built-in helper where any name or site detail came from, tweak or undo anytime, and let follow-ups pause automatically the moment someone replies.",
  },
];

const BENEFITS = [
  {
    icon: MessageSquare,
    title: "Sound like yourself, not a template",
    body: "Warm, conversational messages that feel like one thoughtful person reaching out to another.",
  },
  {
    icon: ShieldCheck,
    title: "Never embarrass yourself with fake proof",
    body: "Every website issue and contact detail is tied to real evidence you can double-check in seconds.",
  },
  {
    icon: Clock,
    title: "Spend your energy on replies, not chores",
    body: "Skip the tab-switching, website digging and spreadsheet hunting. Spend that time talking to interested people.",
  },
  {
    icon: Rocket,
    title: "Works right out of the box",
    body: "No prompt engineering, no uploading piles of documents just to get a decent first draft.",
  },
];

const PRINCIPLES = [
  { title: "No shared inboxes", body: "Conversations come from your address, in your name." },
  { title: "No bought lists", body: "Bring prospects you have a reason to contact." },
  { title: "No blind sending", body: "Nothing leaves the workspace without your approval." },
];

export function Landing({
  onSignIn,
  onSignUp,
}: {
  onSignIn: () => void;
  onSignUp: () => void;
}) {
  return (
    <div className="site">
      <header className="site-nav">
        <a className="site-brand" href="#top" aria-label="Knowrevo home">
          <BrandLockup />
        </a>
        <nav className="site-links" aria-label="Sections">
          <a href="#how">How it works</a>
          <a href="#why">Why it works</a>
          <a href="#proof">Proof</a>
        </nav>
        <div className="site-nav-actions">
          <ThemeToggle compact />
          <button type="button" className="btn btn-ghost" onClick={onSignIn}>
            Log in
          </button>
          <button type="button" className="btn btn-primary site-nav-cta" onClick={onSignUp}>
            Start free
          </button>
        </div>
      </header>

      <main id="top">
        <section className="site-hero">
          <div className="site-hero-copy">
            <span className="site-eyebrow">For freelancers, solo builders, and lean teams tired of being ignored</span>
            <h1>Send outreach people actually want to reply to.</h1>
            <p className="site-lede">
              Stop blasting generic templates — and stop spending four hours researching five leads by hand. We look
              into each prospect&apos;s real website, find genuine things worth fixing, and help you write short, human
              emails that make them raise their hand.
            </p>
            <div className="site-actions">
              <button type="button" className="btn btn-primary site-cta" onClick={onSignUp}>
                Start free — takes 60 seconds
                <ArrowRight size={15} />
              </button>
              <a className="btn site-cta-ghost" href="#proof">
                See the before &amp; after
                <ArrowDown size={14} />
              </a>
            </div>
            <p className="site-cta-note">
              No credit card needed · Tap through quick setup and see your first sample email right away
            </p>
            <ul className="site-assurances">
              <li>
                <Check size={13} /> Free to start
              </li>
              <li>
                <Check size={13} /> Uses your Gmail
              </li>
              <li>
                <Check size={13} /> Your data stays yours
              </li>
            </ul>
          </div>

          <div className="site-preview" id="proof">
            <div className="proof-pair">
              <article className="proof-card" data-kind="bad">
                <span className="proof-label">What gets deleted in 2 seconds</span>
                <p className="proof-quote">
                  &ldquo;Hi there, I came across your website and wanted to reach out. I&apos;m a designer who helps
                  businesses elevate their digital presence. Let me know if you have 15 minutes this week!&rdquo;
                </p>
                <span className="proof-caption">
                  Generic opener · Talks about you · Zero proof you actually looked
                </span>
              </article>

              <article className="proof-card" data-kind="good">
                <span className="proof-label">What you&apos;ll send instead</span>
                <p className="proof-quote">
                  &ldquo;Hi Pastor Cathleen, holding onto that warm, small-church feel right in the middle of the Energy
                  Corridor is rare. So when the desktop menu wouldn&apos;t open and last
                  fall&apos;s event flyer was still sitting on the homepage — new families checking you out on Saturday
                  night might wonder if anything&apos;s active. A clean, mobile-ready layout fixes that fast. Want a
                  quick free look at how it could look?&rdquo;
                </p>
                <ul className="proof-tags">
                  <li>
                    <Check size={12} /> Real site checked
                  </li>
                  <li>
                    <Check size={12} /> Verified contact
                  </li>
                  <li>
                    <Check size={12} /> Zero awkward self-pitch
                  </li>
                </ul>
              </article>
            </div>
          </div>
        </section>

        <section className="site-strip-wrap" aria-label="Who it is for">
          <div className="site-strip">
            <span>Built for people who sell on real work</span>
            <div className="site-strip-items">
              <span>Freelancers</span>
              <span>Solo builders</span>
              <span>Design studios</span>
              <span>Consultants</span>
              <span>Small local teams</span>
            </div>
          </div>
        </section>

        <section className="site-section" id="why">
          <div className="site-section-head">
            <span className="site-kicker">Why we built this</span>
            <h2>Cold outreach shouldn&apos;t feel spammy — or eat up your whole day.</h2>
            <p>
              You already know mass-blasting 1,000 strangers with copy-paste emails doesn&apos;t work anymore. People
              smell an automated pitch in half a second and hit delete.
            </p>
            <p>
              Doing real homework on every prospect works way better — except checking websites, hunting down real
              contacts, and writing thoughtful first lines takes hours. We built this so you get the reply rates of
              hand-crafted outreach in a fraction of the time, without ever losing your human voice.
            </p>
          </div>
        </section>

        <section className="site-section" id="how">
          <div className="site-section-head">
            <span className="site-kicker">How it works</span>
            <h2>From &ldquo;who should I email?&rdquo; to real replies — in 4 simple steps.</h2>
          </div>
          <div className="site-steps site-steps-four">
            {STEPS.map((step) => (
              <article key={step.n} className="site-step">
                <span className="site-step-n">{step.n}</span>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="site-section" aria-labelledby="advisor-title">
          <div className="site-advisor">
            <span className="site-advisor-icon" aria-hidden="true">
              <Search size={17} />
            </span>
            <div>
              <h2 id="advisor-title">Not sure which niche or offer to go after next?</h2>
              <p>
                Tell our Growth Advisor your offer, price range, and target location. It runs live market research to
                show you what&apos;s actually working right now, what&apos;s overcrowded, and turns the best angle into
                a ready-to-run campaign in one click.
              </p>
            </div>
          </div>
        </section>

        <section className="site-section" aria-labelledby="benefits-title">
          <div className="site-section-head">
            <span className="site-kicker">What&apos;s in it for you</span>
            <h2 id="benefits-title">Built for people who care about their reputation.</h2>
          </div>
          <div className="site-benefits">
            {BENEFITS.map((benefit) => {
              const Icon = benefit.icon;
              return (
                <article key={benefit.title} className="site-benefit">
                  <span className="site-benefit-icon" aria-hidden="true">
                    <Icon size={16} />
                  </span>
                  <h3>{benefit.title}</h3>
                  <p>{benefit.body}</p>
                </article>
              );
            })}
          </div>
        </section>

        <section className="site-principles" aria-label="Principles">
          {PRINCIPLES.map((item) => (
            <div key={item.title}>
              <strong>{item.title}</strong>
              <span>{item.body}</span>
            </div>
          ))}
        </section>

        <section className="site-final">
          <div className="site-final-copy">
            <span className="site-kicker site-kicker-light">Start free</span>
            <h2>Ready to send outreach you&apos;re actually proud of?</h2>
            <p>
              Jump into the 60-second setup, pick your niche, and see the exact kind of email you&apos;ll be sending —
              completely free to start.
            </p>
            <ul className="site-checks site-checks-light">
              <li>
                <ShieldCheck size={15} />
                <span>Nothing sends until you approve it.</span>
              </li>
              <li>
                <Check size={15} />
                <span>Every claim ties back to a real page you can check.</span>
              </li>
            </ul>
          </div>
          <div className="site-final-cta">
            <h3>Your first sample email is a minute away.</h3>
            <p>No credit card. No setup marathon. Just a look at what you&apos;d be sending.</p>
            <button type="button" className="btn site-cta site-cta-light" onClick={onSignUp}>
              Start free now
              <ArrowRight size={15} />
            </button>
            <span className="site-final-note">Friendly 60-second setup · No credit card required</span>
            <button type="button" className="btn site-cta-ghost site-cta-ghost-light" onClick={onSignIn}>
              Already have an account? Log in
            </button>
          </div>
        </section>
      </main>

      <footer className="site-footer">
        <div className="site-brand">
          <BrandLockup subtitle="Proof-first outreach that sounds like a real human." />
        </div>
        <div className="site-footer-links">
          <a href="/privacy-policy">Privacy</a>
          <a href="/terms">Terms</a>
          <button type="button" onClick={onSignIn}>
            Log in
          </button>
          <button type="button" onClick={onSignUp}>
            Sign up
          </button>
        </div>
      </footer>
    </div>
  );
}
