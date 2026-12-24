import type { Metadata } from "next";
import { B612 } from "next/font/google";
import type { StaticImageData } from "next/image";
import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";
import { OutageSimulation } from "./simulation";
import dashboardDark from "./shots/dashboard-dark.webp";
import dashboardLight from "./shots/dashboard-light.webp";
import monitorDark from "./shots/monitor-dark.webp";
import monitorLight from "./shots/monitor-light.webp";
import statusDark from "./shots/status-dark.webp";
import statusLight from "./shots/status-light.webp";
import styles from "./landing.module.css";

// Drawn for cockpit displays. Downloaded at build time and served from this origin.
const b612 = B612({ subsets: ["latin"], weight: ["400", "700"], display: "swap", variable: "--font-b612" });

const REPOSITORY = "https://github.com/Drifty-Cyber/statuswatch";
const TITLE = "Statuswatch: uptime checks that confirm before they alert";
const DESCRIPTION =
  "Checks websites, APIs and ports every minute, confirms a failure before opening an incident, alerts the team and keeps a public status page.";

const siteUrl = process.env.WEB_URL?.trim();

export const landingMetadata: Metadata = {
  // Without WEB_URL, Next.js uses the Vercel production address, or localhost in development.
  ...(siteUrl && URL.canParse(siteUrl) ? { metadataBase: new URL(siteUrl) } : {}),
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: "/" },
  openGraph: { title: TITLE, description: DESCRIPTION, url: "/", siteName: "Statuswatch", type: "website" },
  twitter: { card: "summary_large_image", title: TITLE, description: DESCRIPTION },
};

/** Sample history. Day 90 is today. */
const BLIPS = new Set([9, 24, 71]);
const OUTAGE = 52;

function dayClass(day: number): string {
  if (day === OUTAGE) return `${styles.bar} ${styles.failed}`;
  return BLIPS.has(day) ? `${styles.bar} ${styles.blip}` : styles.bar;
}

const days = (from: number) => ({ "--from": from }) as CSSProperties;

export function Landing({ signedIn }: { signedIn: boolean }) {
  return (
    <div className={`${styles.page} ${b612.variable}`}>
      <a href="#main" className={styles.skip}>
        Skip to content
      </a>
      <header className={styles.header}>
        <span className={styles.name}>Statuswatch</span>
        <nav aria-label="Main">
          <a href={REPOSITORY}>Source on GitHub</a>
          {signedIn ? <Link href="/app">Open dashboard</Link> : <Link href="/login">Sign in</Link>}
        </nav>
      </header>

      <main id="main">
        <section className={styles.hero}>
          <h1>One failed check is not an outage.</h1>
          <div className={styles.heroText}>
            <p>
              Statuswatch checks your websites, APIs and ports every minute. When something fails it checks again before it opens an incident,
              alerts your team, and keeps a public page of the last 90 days.
            </p>
            <Actions signedIn={signedIn} />
          </div>

          <figure className={styles.record}>
            <div
              className={styles.dayStrip}
              role="img"
              aria-label="Sample uptime record of 90 days: one failed check on each of days 9, 24 and 71, and one confirmed outage on day 52."
            >
              {Array.from({ length: 90 }, (_, i) => (
                <span key={i} className={dayClass(i + 1)} />
              ))}
            </div>
            <figcaption>
              <span className={styles.scale}>
                <span>90 days ago</span>
                <span>Sample record</span>
                <span>Today</span>
              </span>
              <span className={styles.callout} style={days(24)}>
                <i className={`${styles.bar} ${styles.blip}`} aria-hidden />
                <b>Notched bar: a check failed</b>
                The next one passed, so nobody was alerted.
              </span>
              <span className={styles.callout} style={days(52)}>
                <i className={`${styles.bar} ${styles.failed}`} aria-hidden />
                <b>Short bar: an outage</b>
                Two checks failed and a third confirmed it. An incident opened.
              </span>
            </figcaption>
          </figure>
        </section>

        <Section from={1} to={18} id="try" title="Cause an outage" intro="Take a made-up ferry company's ticket sales down and watch both sides of it. Then fail a single check and see what does not happen.">
          <OutageSimulation />
        </Section>

        <Section from={19} to={36} id="screens" title="The app itself" intro="Real screens from Statuswatch, filled with made-up data for the same ferry company.">
          <div className={styles.shots}>
            <Shot
              className={styles.shotMain}
              light={dashboardLight}
              dark={dashboardDark}
              alt="Dashboard with four monitors: three operational and the payment gateway down, with one open incident."
              caption="The dashboard. One service is down, and its incident is open."
            />
            <Shot
              className={styles.shotPhone}
              light={statusLight}
              dark={statusDark}
              alt="Public status page on a phone: a banner says some systems are having problems, followed by the incident, planned maintenance and 90 daily bars for each service."
              caption="The public status page, on a phone."
            />
            <Shot
              className={styles.shotSecond}
              light={monitorLight}
              dark={monitorDark}
              alt="Page of one monitor, with uptime for 24 hours, 7 days and 30 days, and a line chart of response times."
              caption="One monitor, with a day of response times."
            />
          </div>
        </Section>

        <Section from={37} to={54} id="how" title="The hard parts" intro="Four problems that decide whether a monitor can be trusted. Each solution is covered by automated tests.">
          <div className={styles.problems}>
            <Problem title="Confirming before alerting">
              <p>
                A dropped packet should not wake anyone. Two checks in a row must fail, then a third runs at once. Only if that fails too does an
                incident open. It takes two passing checks to close it. A service that keeps switching is marked as flapping, and its alerts are held
                until it settles.
              </p>
              <Sum />
            </Problem>
            <Problem title="No check runs twice">
              <p>
                There is no server that stays awake, so scheduled runs can overlap. Each run claims due monitors in the database with{" "}
                <code>FOR UPDATE SKIP LOCKED</code>, so two runs never take the same one. A claim expires, so a run that crashes does not leave its
                monitors unwatched.
              </p>
              <Claims />
            </Problem>
            <Problem title="Refusing dangerous addresses">
              <p>
                A monitor makes the server fetch whatever address someone types in. Every address it resolves to must be public. That is checked on
                saving and again before each request, the connection goes to the exact address that was checked, and every redirect is checked too.
              </p>
              <table className={`${styles.table} ${styles.verdicts}`}>
                <caption>What the guard decides</caption>
                <tbody>
                  <Verdict target="https://example.com/" verdict="Allowed" why="public address" />
                  <Verdict target="http://169.254.169.254/" verdict="Refused" why="cloud metadata" />
                  <Verdict target="http://10.0.0.5/" verdict="Refused" why="private network" />
                  <Verdict target="http://2130706433/" verdict="Refused" why="127.0.0.1 in disguise" />
                </tbody>
              </table>
            </Problem>
            <Problem title="Who may do what">
              <p>
                Every request checks membership and role on the server. Someone from outside gets the same &ldquo;not found&rdquo; as for an
                organisation that does not exist, and the last owner cannot be removed.
              </p>
              <table className={styles.table}>
                <caption>Roles in an organisation</caption>
                <thead>
                  <tr>
                    <th scope="col">
                      <span className={styles.srOnly}>Permission</span>
                    </th>
                    <th scope="col">Member</th>
                    <th scope="col">Admin</th>
                    <th scope="col">Owner</th>
                  </tr>
                </thead>
                <tbody>
                  <Permission name="See monitors and incidents" member admin />
                  <Permission name="Change monitors, post updates" admin />
                  <Permission name="Invite and remove people" />
                </tbody>
              </table>
            </Problem>
          </div>
        </Section>

        <Section from={55} to={90} id="limits" title="What it does not do" intro="A status page is only useful if it is honest, so the same goes for this one.">
          <div className={styles.closing}>
            <ul>
              <li>Checks run from one region. A network fault there can look like an outage of your service.</li>
              <li>If a run crashes at the wrong moment, an alert can arrive twice. That beats not arriving.</li>
              <li>There is no password reset yet.</li>
            </ul>
            <div>
              <Actions signedIn={signedIn} />
              <p>
                The code, tests and written design decisions are <a href={REPOSITORY}>on GitHub</a>.
              </p>
            </div>
          </div>
        </Section>
      </main>
    </div>
  );
}

function Actions({ signedIn }: { signedIn: boolean }) {
  return (
    <p className={styles.actions}>
      {signedIn ? (
        <Link href="/app" className={styles.primary}>
          Open dashboard
        </Link>
      ) : (
        <>
          <Link href="/register" className={styles.primary}>
            Create an organisation
          </Link>
          <Link href="/login" className={styles.secondary}>
            Sign in
          </Link>
        </>
      )}
    </p>
  );
}

/** Each section takes a stretch of the 90 days. Its heading hangs from the first of them. */
function Section({ from, to, id, title, intro, children }: { from: number; to: number; id: string; title: string; intro: string; children: ReactNode }) {
  return (
    <section className={styles.section} aria-labelledby={id} style={{ "--from": from, "--to": to } as CSSProperties}>
      <div className={styles.rule} aria-hidden />
      <div className={styles.heading}>
        <h2 id={id}>{title}</h2>
        <p>{intro}</p>
      </div>
      {children}
    </section>
  );
}

type ShotProps = { light: StaticImageData; dark: StaticImageData; alt: string; caption: string; className: string };

function Shot({ light, dark, alt, caption, className }: ShotProps) {
  return (
    <figure className={`${styles.shot} ${className}`}>
      <picture>
        <source srcSet={dark.src} media="(prefers-color-scheme: dark)" />
        {/* Already sized and compressed, and next/image cannot switch on the colour scheme. */}
        <img src={light.src} width={light.width} height={light.height} alt={alt} loading="lazy" decoding="async" />
      </picture>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

function Problem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className={styles.problem}>
      <h3>{title}</h3>
      {children}
    </article>
  );
}

function Sum() {
  return (
    <div className={styles.sum} role="img" aria-label="Two failed checks and a failed confirmation make one incident.">
      <span className={styles.sumBars}>
        <span className={styles.bar} />
        <span className={styles.bar} />
        <span className={`${styles.bar} ${styles.failed}`} />
        <span className={`${styles.bar} ${styles.failed}`} />
        <span className={`${styles.bar} ${styles.confirm}`} />
      </span>
      <span className={styles.sumLabels}>
        <span>passed</span>
        <span>failed twice</span>
        <span>confirmed</span>
      </span>
    </div>
  );
}

/** Which of two overlapping runs claimed each of twelve due monitors. */
const CLAIMS = "ABAABABBABAB";

function Claims() {
  return (
    <div className={styles.claims} role="img" aria-label="Twelve due monitors shared between two overlapping runs. Each monitor is claimed by one run only.">
      {["A", "B"].map((run) => (
        <div key={run}>
          <span>Run {run}</span>
          {[...CLAIMS].map((owner, i) => (
            <i key={i} data-claimed={owner === run} />
          ))}
        </div>
      ))}
    </div>
  );
}

function Verdict({ target, verdict, why }: { target: string; verdict: "Allowed" | "Refused"; why: string }) {
  return (
    <tr>
      <th scope="row">
        <code>{target}</code>
      </th>
      <td data-refused={verdict === "Refused"}>
        <b>{verdict}</b> {why}
      </td>
    </tr>
  );
}

function Permission({ name, member = false, admin = false }: { name: string; member?: boolean; admin?: boolean }) {
  return (
    <tr>
      <th scope="row">{name}</th>
      {[member, admin, true].map((allowed, i) => (
        <td key={i}>{allowed ? <b>Yes</b> : "No"}</td>
      ))}
    </tr>
  );
}
