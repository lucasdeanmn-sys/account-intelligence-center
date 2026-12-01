import { NextRequest, NextResponse } from "next/server";
import { getMsiDealsByStartDate, getMsiDealsByStartMonth, getMsiDealsByCompanyInstanceId, searchMsiDealsByCompanyName, searchDeals, getDealsByIds, getDealNotesBatch, getDealCompanyMap, getDealCompanyNocIds, getActiveExtensionCompanies, getProcessedStageIds, getRenewalBilledCounts, normExtCo, CANCEL_SENTINEL, MSI_STAGE_READY, MSI_STAGE_DID_NOT_RENEW, MSI_STAGE_VERBAL_BOOKING } from "@/lib/hubspot";
import type { ExtensionIndex } from "@/lib/hubspot";
import { fetchCsaForMonth } from "@/lib/csa";
import type { CsaInstance } from "@/lib/csa";
import type { RenewalEntry } from "@/lib/types";
import { decodeNoteEntities, extractItalicYearEntries, extractNonItalicYearEntries, stripNonLicenseYearLines, parseTermYears, computeSheetNote } from "@/lib/m1Note";

export const maxDuration = 90;
export const dynamic = "force-dynamic";

// NOC360 renewal flags the license for review when it towers over actual usage
// (≥ this multiple of rounded usage) — a possibly stale/high license_count that
// would over-bill if used as the floor. Below it, the license is trusted as the
// committed floor. 2× catches the egregious case the old usage-only rule feared
// (Premier once read 84k vs ~28k usage) while letting normal committed floors
// through (Norvado's 20k vs ~15.5k usage is 1.29×).
const NOC360_LICENSE_REVIEW_MULTIPLE = 2;

// Normalize a company name for fuzzy matching: lowercase, strip punctuation/spaces.
// "Fiber Connect" → "fiberconnect", "La Ward Telephone" → "lawardtelephone"
function normName(s: string): string {
  return s.toLowerCase().replace(/[\s\-_.,&()'"]/g, "");
}

// Returns true if two company name strings refer to the same company.
function companyNamesMatch(a: string, b: string): boolean {
  const na = a.toLowerCase().trim();
  const nb = b.toLowerCase().trim();
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  // Also try stripped comparison ("FiberConnect" ↔ "Fiber Connect")
  const nna = normName(a);
  const nnb = normName(b);
  return nna.includes(nnb) || nnb.includes(nna);
}

function extractCompany(dealName: string): string {
  // Standard format: "Company Name (MSI - Year N)"
  const parenIdx = dealName.indexOf(" (MSI");
  if (parenIdx > 0) return dealName.slice(0, parenIdx).trim();
  // Non-standard: "Company Name MSI Year N" (no parentheses)
  const plainIdx = dealName.indexOf(" MSI");
  if (plainIdx > 0) return dealName.slice(0, plainIdx).trim();
  return dealName.trim();
}

// Handles regular hyphen, en dash, and em dash
function extractYearFromName(dealName: string): number | null {
  // Matches all formats:
  //   "MSI - Year N"        → standard format (dash before Year)
  //   "MSI Year N"          → no dash
  //   "MSI Year - N"        → non-standard (dash after Year, e.g. Fiber Connect)
  //   "MSI – Year N"        → en dash variants
  //   "MSI Reboot - Year N" → one interstitial word (e.g. UCS churn-and-return
  //     "Reboot" deals). Without this, Reboot deals parsed as year 0 and lost
  //     the candidate sort to old churned deals with higher year numbers.
  const m = dealName.match(/MSI(?:\s+\w+)?\s*[-–—]?\s*Year\s*[-–—]?\s*(\d+)/i);
  return m ? parseInt(m[1], 10) : null;
}

function lastDayOfPreviousMonth(isoDate: string): string {
  const d = new Date(isoDate + "T00:00:00.000Z");
  d.setDate(d.getDate() - 1);
  return d.toISOString().split("T")[0];
}

function addOneYear(isoDate: string): string {
  const d = new Date(isoDate + "T00:00:00.000Z");
  d.setFullYear(d.getFullYear() + 1);
  return d.toISOString().split("T")[0];
}

const MONTH_ABBR = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Detect drift between the signed M1 order form / note and what NOCAdmin (the
// CSA snapshot) currently holds, so the backend gets corrected before its stale
// value feeds the next renewal. Two independent, advisory signals:
//
//   cycle — the note's "MSI Term" start month disagrees with CSA's renewal_date
//           month (a mid-term billing-cycle shift, e.g. Consolidated 11/1 → 6/1).
//           Month-only comparison, so it's immune to the known CSA year-roll bug
//           (renewal_date's YEAR ticks forward overnight; the MONTH is stable).
//
//   count — NOCAdmin's license_count matches NEITHER the order form NOR actual
//           usage (circuits). That's the signature of a stale/wrong count
//           (e.g. Lenoir: order form 5,000, usage ~5,366, but NOCAdmin 12,000).
//           A growth account — where NOCAdmin tracks usage above the order-form
//           floor — is NOT flagged, because license_count still matches circuits.
function computeNocAdminDrift(args: {
  noteMonth: number | null;
  csaRenewalDate: string | null;
  orderFormCount: number | null;
  nocLicenseCount: number | null;
  actualCircuits: number | null;
  hasNote: boolean;
}): RenewalEntry["nocAdminDrift"] {
  const { noteMonth, csaRenewalDate, orderFormCount, nocLicenseCount, actualCircuits, hasNote } = args;
  if (!hasNote) return null; // no signed order form to compare against

  const csaMonth =
    csaRenewalDate && /^\d{4}-\d{2}/.test(csaRenewalDate)
      ? parseInt(csaRenewalDate.slice(5, 7), 10)
      : null;

  // Material difference: more than 100 subs AND more than 2% — filters routine
  // true-up/rounding noise while catching real mismatches.
  const material = (a: number, b: number) =>
    Math.abs(a - b) > 100 && Math.abs(a - b) > 0.02 * Math.max(a, b);

  const kinds: Array<"cycle" | "count"> = [];
  const parts: string[] = [];

  // CSA's renewal_date is the term END (expiration) — the day before the new
  // term starts — so for a 7/1 term start it reads 6/30. The matching
  // expiration month is therefore (note start month − 1). Compare on that basis
  // so an aligned cycle (Lenoir 7/1 start vs 6/30 renewal) isn't false-flagged.
  if (noteMonth != null && csaMonth != null) {
    const expectedExpMonth = noteMonth === 1 ? 12 : noteMonth - 1;
    if (csaMonth !== expectedExpMonth) {
      kinds.push("cycle");
      parts.push(
        `billing cycle — order form starts ${MONTH_ABBR[noteMonth]}, but NOCAdmin renews ${MONTH_ABBR[csaMonth]} (expected ${MONTH_ABBR[expectedExpMonth]})`
      );
    }
  }

  if (
    orderFormCount != null &&
    nocLicenseCount != null &&
    material(nocLicenseCount, orderFormCount) &&
    (actualCircuits == null || material(nocLicenseCount, actualCircuits))
  ) {
    kinds.push("count");
    parts.push(
      `license count — order form ${orderFormCount.toLocaleString()}, NOCAdmin ${nocLicenseCount.toLocaleString()}` +
        (actualCircuits != null ? `, actual usage ${actualCircuits.toLocaleString()}` : "")
    );
  }

  if (!kinds.length) return null;
  return {
    kinds,
    message: `Update NOCAdmin — ${parts.join("; ")}.`,
    noteMonth,
    csaMonth,
    orderFormCount,
    nocLicenseCount,
  };
}

interface M1Parsed {
  dealId: string;
  msiYear: number | null;
  nextMsiYear: number | null;
  orderFormLicense: number | null;
  currentYearLicense: number | null;
  m1NoteHtml: string | null;
  m1NoteId: string | null;
  /** All MSI year numbers found in the note (italic + non-italic), sorted asc. */
  allYearsInNote: number[];
  /** Term length in years parsed from the note title ("3 Year M1 Order Form:"). */
  termYears: number | null;
  /** Number of italicized (already-invoiced) MSI Year entries in the note. */
  italicCount: number;
  /** The italicized (invoiced) MSI year numbers themselves, sorted asc —
   *  used to name specific stray/ambiguous years in needs-review reasons. */
  italicYears: number[];
  /** Non-italic (not-yet-invoiced) MSI year numbers, sorted asc — used to
   *  detect broken italic runs (uninvoiced years below invoiced ones). */
  nonItalicYears: number[];
  /** Billing-cycle start month (1-12) parsed from the note's
   *  "MSI Term: MM/DD through MM/DD" line, or null when absent. Used to drop a
   *  deal whose cycle has been shifted to a different month (e.g. Cherokee
   *  moved Oct→March) but whose stale deal date still matches this report. */
  msiTermStartMonth: number | null;
  /** True when the note shows a co-terminated Monitoring subscription
   *  ("MSI Monitoring Year N" / "Monitoring Term"). */
  hasMonitoring: boolean;
}

// Sheet note derivation now lives in src/lib/m1Note.ts (computeSheetNote):
//   M = termYears — parsed ONLY from the note title, never the bullet count
//   N = italicCount + 1 — position within this order form, not cumulative year
//   N <= M     → "Year N of M on existing M1 agreement"
//   N == M + 1 → "Auto-renewal"
//   A contiguous italic run past the term = Auto-renewal (normal bookkeeping).
//   Missing/garbled title, a BROKEN italic run (uninvoiced year below invoiced
//   ones), or a fully-italicized 1-year form → needs-review (fail loud), never
//   a silent "Auto-renewal" and never a crash.

function parseM1Note(
  dealId: string,
  dealName: string,
  notes: { id?: string; body: string }[]
): M1Parsed {
  const msiYear = extractYearFromName(dealName);
  const nextMsiYear = msiYear ? msiYear + 1 : null;

  // Helper: extract max year number mentioned in a note body
  function maxYearInNote(body: string): number {
    const re = /(?:MSI\s+)?Year\s+(\d+)\s*[-–—−:]\s*[\d,]+/gi;
    let max = 0;
    let hit: RegExpExecArray | null;
    while ((hit = re.exec(body)) !== null) max = Math.max(max, parseInt(hit[1], 10));
    return max;
  }

  // Collect all order/amendment notes. Accept:
  //   "M1 Order Form" / "M1 Order" / "MSI Order Form" (standard labels; some notes
  //   omit "Form", e.g. "Updated 3 year M1 Order:")
  //   "M1 Amend" / "M1 Amendment" / "M1 Amendement" (amendment notes for extensions)
  const m1Notes = notes.filter((n) => {
    const lower = n.body.toLowerCase();
    return (
      lower.includes("m1 order") ||    // catches "M1 Order Form", "M1 Order:", etc.
      lower.includes("msi order form") ||
      lower.includes("m1 amend")       // catches "M1 Amendment" and "M1 Amendement"
    );
  });
  if (!m1Notes.length) {
    return { dealId, msiYear, nextMsiYear, orderFormLicense: null, currentYearLicense: null, m1NoteHtml: null, m1NoteId: null, allYearsInNote: [], termYears: null, italicCount: 0, italicYears: [], nonItalicYears: [], msiTermStartMonth: null, hasMonitoring: false };
  }

  // Pick the best note — always prefer the most recently created (highest note ID).
  //
  //  - Regular deal (msiYear known): among notes that mention the current or next
  //    year, pick the one with the highest ID. Fall back to highest ID overall if
  //    none mention those years.
  //  - Extension deal (msiYear null): pick the note with the highest max year;
  //    tiebreak by highest note ID.
  //
  // "Highest note ID = most recently created" is the key rule: if a deal has an
  // old canceled note AND a newer updated note, the updated note always wins.
  const yearRe = (yr: number) => new RegExp(`(?:MSI\\s+)?Year\\s+${yr}\\b`, "i");
  let m1Note: typeof m1Notes[0];
  if (msiYear !== null) {
    const yearMatches = m1Notes.filter(
      (n) => yearRe(nextMsiYear ?? -1).test(n.body) || yearRe(msiYear).test(n.body)
    );
    const candidates = yearMatches.length > 0 ? yearMatches : m1Notes;
    m1Note = candidates.reduce((best, n) =>
      parseInt(n.id ?? "0", 10) > parseInt(best.id ?? "0", 10) ? n : best
    );
  } else {
    // Extension: use the note that covers the most recent year.
    // Tiebreak by note ID (larger = more recently created) to prefer the newest order form.
    m1Note = m1Notes.reduce((best, n) => {
      const nMax = maxYearInNote(n.body);
      const bMax = maxYearInNote(best.body);
      if (nMax !== bMax) return nMax > bMax ? n : best;
      return parseInt(n.id ?? "0", 10) > parseInt(best.id ?? "0", 10) ? n : best;
    });
  }

  const rawHtml = m1Note.body;
  const m1NoteId = m1Note.id ?? null;

  // Decode common HTML entities that HubSpot may store (e.g. &ndash; for –) so
  // the dash-matching regexes below work regardless of how the note was typed.
  const html = decodeNoteEntities(rawHtml);

  // License-year extraction runs on a copy with non-license "Year N" lines
  // stripped (Monitoring / extensions), so e.g. "MSI Monitoring Year 1" can't
  // pollute the MSI-license run and trip a false broken-run needs-review.
  // `html` itself is left intact for term parsing, hasMonitoring, and the
  // returned note body.
  const licenseHtml = stripNonLicenseYearLines(html);

  // Whether this account also carries a Monitoring subscription (co-terminated
  // on the M1, billed separately) — surfaced on the row so it isn't missed.
  const hasMonitoring = /\bMSI\s+Monitoring\b|\bMonitoring\s+(?:Year|Term)\b/i.test(html);

  // Collect italic (already-invoiced) entries: year → count.
  // (Regex details live in m1Note.ts — YEAR_ENTRY_RE handles all three
  // "MSI Year N - count" forms.)
  const italicEntries = extractItalicYearEntries(licenseHtml);
  let m: RegExpExecArray | null;

  // Collect non-italic (upcoming) entries. Parsing lives in m1Note.ts —
  // handles both "Year N - 1,000 (opt_paren)" and paren-only "Year N - (1,000)".
  const nonItalicEntries = extractNonItalicYearEntries(licenseHtml);

  // For extension deals, infer the current year from the highest year in all entries
  let effectiveMsiYear = msiYear;
  if (effectiveMsiYear === null) {
    const allYears = Array.from(italicEntries.keys()).concat(Array.from(nonItalicEntries.keys()));
    if (allYears.length) effectiveMsiYear = Math.max(...allYears);
  }
  const effectiveNextYear = effectiveMsiYear ? effectiveMsiYear + 1 : null;

  // orderFormLicense: the contracted amount for the NEXT year from the M1 note.
  // Primary source: non-italic entry (year not yet invoiced).
  //   Prefer paren (new order-form qty); fall back to main; support paren-only entries.
  // Fallback: italic entry for the same year — handles notes where all years were
  //   pre-italicized at creation time (e.g. "Updated 3 year M1 Order:" with all
  //   entries already in <em> tags). The contracted amount is still valid.
  let orderFormLicense: number | null = null;
  if (effectiveNextYear !== null) {
    if (nonItalicEntries.has(effectiveNextYear)) {
      const e = nonItalicEntries.get(effectiveNextYear)!;
      orderFormLicense = e.paren ?? e.main;
    } else if (italicEntries.has(effectiveNextYear)) {
      orderFormLicense = italicEntries.get(effectiveNextYear)!;
    }
  }

  // currentYearLicense: current year count for auto-renew baseline.
  // Prefer italic entry (already-invoiced); fall back to non-italic if not yet billed.
  // For non-italic: prefer main (full-year count) over paren (partial-term amount).
  let currentYearLicense: number | null = null;
  if (effectiveMsiYear !== null) {
    if (italicEntries.has(effectiveMsiYear)) {
      currentYearLicense = italicEntries.get(effectiveMsiYear)!;
    } else if (nonItalicEntries.has(effectiveMsiYear)) {
      const e = nonItalicEntries.get(effectiveMsiYear)!;
      currentYearLicense = e.main ?? e.paren;
    }
  }

  // Collect all year numbers found in the note (used for sheetNote generation)
  const allYearsInNote = Array.from(
    new Set([
      ...Array.from(italicEntries.keys()),
      ...Array.from(nonItalicEntries.keys()),
    ])
  ).sort((a, b) => a - b);

  const termYears = parseTermYears(html);

  // Return effective year values so extensions show year context in the UI
  return {
    dealId,
    msiYear: effectiveMsiYear,
    nextMsiYear: effectiveNextYear,
    orderFormLicense,
    currentYearLicense,
    m1NoteHtml: html,
    m1NoteId,
    allYearsInNote,
    termYears,
    italicCount: italicEntries.size,
    italicYears: Array.from(italicEntries.keys()).sort((a, b) => a - b),
    nonItalicYears: Array.from(nonItalicEntries.keys()).sort((a, b) => a - b),
    hasMonitoring,
    // "MSI Term: MM/DD through MM/DD" — the billing cycle. First month = cycle
    // start. Authoritative over a stale deal start date.
    msiTermStartMonth: (() => {
      const m = html.match(/MSI\s*Term:\s*(\d{1,2})\s*\/\s*\d{1,2}/i);
      return m ? parseInt(m[1], 10) : null;
    })(),
  };
}

export async function GET(req: NextRequest) {
  if (!process.env.HUBSPOT_ACCESS_TOKEN) {
    return NextResponse.json({ error: "HubSpot not configured" }, { status: 503 });
  }

  const monthParam = req.nextUrl.searchParams.get("month");
  const yearParam = req.nextUrl.searchParams.get("year");
  const startDateParam = req.nextUrl.searchParams.get("startDate");

  if (!monthParam && !yearParam && !startDateParam) {
    return NextResponse.json({ error: "month and year required" }, { status: 400 });
  }

  try {
    let startDate: string;

    if (startDateParam) {
      startDate = startDateParam;
    } else {
      const month = parseInt(monthParam!, 10);
      const year = parseInt(yearParam!, 10);
      if (!month || !year || month < 1 || month > 12) {
        return NextResponse.json({ error: "valid month (1-12) and year required" }, { status: 400 });
      }
      const nextMonth = month === 12 ? 1 : month + 1;
      const nextYear = month === 12 ? year + 1 : year;
      startDate = `${nextYear - 1}-${String(nextMonth).padStart(2, "0")}-01`;
    }

    const renewalStartDate = addOneYear(startDate);
    const expirationDate = lastDayOfPreviousMonth(renewalStartDate);

    // Fetch HubSpot deals, CSA data, extensions, and processed stage IDs in parallel.
    // The subscription_start_date search is the primary source.
    // CSA is the authoritative list of which companies are renewing this month —
    // any CSA instance not found by the date search gets a targeted name lookup.
    const renewalStartMs = new Date(renewalStartDate + "T00:00:00.000Z").getTime();
    const renewalEndMs   = new Date(renewalStartDate + "T23:59:59.999Z").getTime();

    const [startDateDeals, renewalDeals, startMonthDeals, csaResult, extensionIndex, processedStageIds] = await Promise.all([
      getMsiDealsByStartDate(startDate),
      getMsiDealsByStartDate(renewalStartDate),
      // startMonth pool: catches companies whose subscription_start_date is set to a
      // non-standard day within the expected start month (e.g. Syntrio June 19 vs
      // June 1). Searching the full month is more reliable than the closeDate approach
      // because closedate is set when the deal was sold, not to the expiration date.
      getMsiDealsByStartMonth(startDate.substring(0, 7)).catch(() => [] as any[]),
      fetchCsaForMonth(expirationDate).catch((err: Error) => {
        console.error("CSA fetch error (non-fatal):", err.message);
        return null;
      }),
      getActiveExtensionCompanies().catch((): ExtensionIndex => ({ byName: new Map(), byNocId: new Map(), pendingNocLookup: [] })),
      getProcessedStageIds().catch(() => new Set<string>()),
    ]);

    // Build lookup maps from extracted company name → deal.
    // Skip extension deals — they share the company name but belong to a separate pipeline.
    // closeDate map is used as a Tier 0 fallback for companies whose subscription_start_date
    // is set to a non-standard day (e.g. June 19 instead of June 1).
    const buildDealMap = (deals: any[]): Map<string, any> => {
      const map = new Map<string, any>();
      for (const d of deals) {
        if (/extension/i.test(d.properties?.dealname ?? "")) continue;
        if (!/\bYear\b/i.test(d.properties?.dealname ?? "")) continue;
        const co = extractCompany(d.properties?.dealname ?? "");
        if (co && !map.has(co.toLowerCase())) map.set(co.toLowerCase(), d);
      }
      return map;
    };
    const startDateMap = buildDealMap(startDateDeals);
    // Exclude future-year deals from the closeDate pool — only keep deals whose
    // subscription_start_date is before the renewal month (i.e. the current-year deal).
    // Using ssd < renewalStartMs rather than a single-day window because some companies
    // have non-standard start days (e.g. June 19 instead of June 1).
    // startMonthMap: all deals starting in the same calendar month as startDate
    // (e.g. June 2025), filtered to exclude future-year deals (ssd >= renewalStartMs).
    // Syntrio starts June 19, 2025 — this catches it even though June 19 ≠ June 1.
    const startMonthMap = buildDealMap(
      startMonthDeals.filter((d: any) => {
        const ssd = parseInt(d.properties?.subscription_start_date ?? "0", 10);
        return ssd > 0 && ssd < renewalStartMs;
      })
    );

    const seenIds = new Set<string>();
    const currentDeals: any[] = [];
    // Maps deal ID → the CSA instance name that was matched to it.
    // More reliable than noc_instance_id for the extension lookup because it's set
    // directly from the CSA match result — e.g. the Bartlett Electric Cooperative
    // MSI deal maps to "BEC Communication" if the CSA instance is "BEC Communication".
    const dealCSANameMap = new Map<string, string>();
    // CSA instances whose matched deal was already claimed by another instance
    // (e.g. a sub-tenant name-matching the parent's deal). Tracked so they count
    // as represented and don't get flagged as unmatched.
    const duplicateCsaMatches = new Set<string>();
    // Debug info: track how each CSA instance was resolved (for troubleshooting)
    const _csaDebug: { instance: string; method: string; dealName?: string }[] = [];

    // Partition CSA renewals by platform: MSI instances go through deal
    // matching; NOC360 instances become CSA-only report rows (own section,
    // own email) and never touch the MSI deal-matching tiers.
    const msiInstances = (csaResult?.instances ?? []).filter((i) => i.platform !== "NOC360");
    const noc360Instances = (csaResult?.instances ?? []).filter((i) => i.platform === "NOC360");

    if (msiInstances.length) {
      // CSA is the authoritative list. For each CSA instance, find its HubSpot deal:
      //   Tier 1 — startDate pool (fastest: already fetched, no extra API call)
      //   Tier 2 — instanceId → company → deals (reliable: bypasses name matching entirely)
      //   Tier 3 — name-based token search (last resort for companies missing an instanceId)
      const needFallback: typeof msiInstances = [];

      for (const inst of msiInstances) {
        // Tier 1a: subscription_start_date pool
        // Tier 1b: closeDate pool (catches companies with non-standard ssd, e.g. June 19)
        let found: any = null;
        let foundMethod = "startDate";
        for (const [co, deal] of Array.from(startDateMap.entries())) {
          if (companyNamesMatch(co, inst.instanceName)) { found = deal; break; }
        }
        if (!found) {
          for (const [co, deal] of Array.from(startMonthMap.entries())) {
            if (companyNamesMatch(co, inst.instanceName)) { found = deal; foundMethod = "startMonth"; break; }
          }
        }
        if (found && !seenIds.has(found.id)) {
          seenIds.add(found.id);
          currentDeals.push(found);
          dealCSANameMap.set(found.id, inst.instanceName);
          _csaDebug.push({ instance: inst.instanceName, method: foundMethod, dealName: found.properties?.dealname });
        } else if (found) {
          // Deal already claimed by another CSA instance. Previously this fell
          // through silently and the instance vanished from the report.
          duplicateCsaMatches.add(inst.instanceName);
          _csaDebug.push({ instance: inst.instanceName, method: "duplicate(dealAlreadyMatched)", dealName: found.properties?.dealname });
        } else {
          needFallback.push(inst);
          _csaDebug.push({ instance: inst.instanceName, method: "pending" });
        }
      }

      if (needFallback.length > 0) {
        // Tier 2: instanceId → company → deals
        // Skip for null-instanceId instances (new customers pre-kickoff) — avoids a
        // pointless search for noc_instance_id="null" and falls straight to Tier 3.
        const instanceIdResults = await Promise.allSettled(
          needFallback.map((inst) =>
            inst.instanceId !== null
              ? getMsiDealsByCompanyInstanceId(inst.instanceId)
              : Promise.resolve([])
          )
        );

        const needNameSearch: typeof msiInstances = [];

        for (let i = 0; i < needFallback.length; i++) {
          const res = instanceIdResults[i];
          const inst = needFallback[i];
          const debugIdx = _csaDebug.findIndex(d => d.instance === inst.instanceName && d.method === "pending");

          if (res.status !== "fulfilled" || !res.value.length) {
            // instanceId search failed or returned nothing — fall through to name search
            needNameSearch.push(inst);
            if (debugIdx >= 0) _csaDebug[debugIdx].method = "instanceId:noResults→nameSearch";
            continue;
          }

          // Filter: must be an MSI non-extension deal.
          // Prefer deals outside the renewal window (those are the CURRENT year deals).
          // If the company only has renewal-window deals (new Year-1 customer), allow
          // those through — their first deal starts on renewalStartDate.
          const msiDeals = res.value.filter((d: any) => {
            const name = d.properties?.dealname ?? "";
            // A Verbal-Booking deal is a FUTURE pre-sale of the next term, never
            // the current expiring year — excluding it stops the year counter
            // from being inflated by one (which spawned a duplicate: New Hope AL).
            if (d.properties?.dealstage === MSI_STAGE_VERBAL_BOOKING) return false;
            return name.includes("MSI") && !/extension/i.test(name);
          });
          const nonRenewalCandidates = msiDeals.filter((d: any) => {
            const ssd = parseInt(d.properties?.subscription_start_date ?? "0", 10);
            // Require a real start date AND starting before the renewal month.
            // Using ssd < renewalStartMs (not a single-day window) so companies
            // with non-standard start days (e.g. June 19 vs June 1) are handled.
            return ssd > 0 && ssd < renewalStartMs;
          });
          const candidates = nonRenewalCandidates.length > 0 ? nonRenewalCandidates : msiDeals;

          if (!candidates.length) {
            needNameSearch.push(inst);
            if (debugIdx >= 0) _csaDebug[debugIdx].method = "instanceId:noMsiMatch→nameSearch";
            continue;
          }

          // Pick best: highest MSI year → latest subscription_start_date
          candidates.sort((a: any, b: any) => {
            const yA = extractYearFromName(a.properties?.dealname ?? "") ?? 0;
            const yB = extractYearFromName(b.properties?.dealname ?? "") ?? 0;
            if (yB !== yA) return yB - yA;
            const sA = parseInt(a.properties?.subscription_start_date ?? "0", 10);
            const sB = parseInt(b.properties?.subscription_start_date ?? "0", 10);
            return sB - sA;
          });

          const best = candidates[0];
          if (!seenIds.has(best.id)) {
            seenIds.add(best.id);
            currentDeals.push(best);
            dealCSANameMap.set(best.id, inst.instanceName);
            if (debugIdx >= 0) {
              _csaDebug[debugIdx].method = "instanceId:found";
              _csaDebug[debugIdx].dealName = best.properties?.dealname;
            }
          } else {
            duplicateCsaMatches.add(inst.instanceName);
            if (debugIdx >= 0) {
              _csaDebug[debugIdx].method = "instanceId:duplicate(dealAlreadyMatched)";
              _csaDebug[debugIdx].dealName = best.properties?.dealname;
            }
          }
        }

        // Tier 3: name-based token search for anything still unresolved
        if (needNameSearch.length > 0) {
          const nameResults = await Promise.allSettled(
            needNameSearch.map((inst) => searchMsiDealsByCompanyName(inst.instanceName))
          );

          for (let i = 0; i < needNameSearch.length; i++) {
            const res = nameResults[i];
            const inst = needNameSearch[i];
            const debugIdx = _csaDebug.findIndex(d => d.instance === inst.instanceName && (d.method.startsWith("instanceId:") || d.method === "pending"));

            if (res.status !== "fulfilled") {
              if (debugIdx >= 0) _csaDebug[debugIdx].method = "nameSearch:error";
              continue;
            }

            const returnedNames = res.value.map((d: any) => d.properties?.dealname ?? "?").join(" | ");

            // First, filter to name-matching non-extension deals (no date constraint yet).
            const allMatches = res.value.filter((d: any) => {
              if (/extension/i.test(d.properties?.dealname ?? "")) return false;
              // Verbal Booking = future pre-sale, never the current year (see Tier 2).
              if (d.properties?.dealstage === MSI_STAGE_VERBAL_BOOKING) return false;
              const co = extractCompany(d.properties?.dealname ?? "");
              return companyNamesMatch(co, inst.instanceName);
            });
            // For companies with a known instanceId, prefer deals outside the
            // renewal window (current-year deals).  Mirror Tier 2's logic: fall
            // back to all name-matches if every deal starts at/after renewalStart
            // (e.g. a company whose deal ssd was recently updated or a Year-1 deal).
            //
            // NOTE: we require ssd > 0 (a real start date) here.  Accepting ssd === 0
            // as "any deal with no start date" was allowing Year N+1 deals (whose ssd
            // happens to be null/unset) to win over Year N deals when sorted by year
            // number, causing service_terminated to be stamped on the wrong deal.
            const candidates = (() => {
              if (inst.instanceId === null || !allMatches.length) return allMatches;
              const pastWindow = allMatches.filter((d: any) => {
                const ssd = parseInt(d.properties?.subscription_start_date ?? "0", 10);
                return ssd > 0 && ssd < renewalStartMs;
              });
              return pastWindow.length > 0 ? pastWindow : allMatches;
            })();

            if (!candidates.length) {
              if (debugIdx >= 0) _csaDebug[debugIdx].method = `nameSearch:noMatch(returned:${returnedNames})`;
              continue;
            }

            candidates.sort((a: any, b: any) => {
              const yA = extractYearFromName(a.properties?.dealname ?? "") ?? 0;
              const yB = extractYearFromName(b.properties?.dealname ?? "") ?? 0;
              if (yB !== yA) return yB - yA;
              const sA = parseInt(a.properties?.subscription_start_date ?? "0", 10);
              const sB = parseInt(b.properties?.subscription_start_date ?? "0", 10);
              return sB - sA;
            });

            const best = candidates[0];
            if (!seenIds.has(best.id)) {
              seenIds.add(best.id);
              currentDeals.push(best);
              dealCSANameMap.set(best.id, inst.instanceName);
              if (debugIdx >= 0) {
                _csaDebug[debugIdx].method = "nameSearch:found";
                _csaDebug[debugIdx].dealName = best.properties?.dealname;
              }
            } else {
              duplicateCsaMatches.add(inst.instanceName);
              if (debugIdx >= 0) {
                _csaDebug[debugIdx].method = "nameSearch:duplicate(dealAlreadyMatched)";
                _csaDebug[debugIdx].dealName = best.properties?.dealname;
              }
            }
          }
        }
      }
      // Mop-up: catch MSI deals for companies not covered by a CSA instance
      // (e.g. new customers pre-kickoff who have an active HubSpot deal but no CSA record,
      // or companies whose CSA instanceName didn't match any deal in Tiers 1-3).
      // Sources: startDateDeals (exact-day ssd match) PLUS startMonthDeals filtered to
      // pre-renewal dates — this ensures companies with a non-standard ssd (e.g. June 19
      // instead of June 1) that also lack a CSA record still appear in the report.
      // Deduplicate by company name and pick the highest MSI year to avoid pulling in
      // old-year deals for companies already resolved via instanceId search.
      const seenCompanyNorms = new Set(
        currentDeals.map((d: any) => normName(extractCompany(d.properties?.dealname ?? "")))
      );
      const mopUpByCompany = new Map<string, any>(); // normName → best deal
      const mopUpSources = [
        ...startDateDeals,
        ...startMonthDeals.filter((d: any) => {
          const ssd = parseInt(d.properties?.subscription_start_date ?? "0", 10);
          return ssd > 0 && ssd < renewalStartMs;
        }),
      ];
      // Build a fast lookup: is this company known to CSA for a DIFFERENT month?
      // If a company is in allInstances but NOT in this month's instances, their
      // renewal is in a different period — don't pull their old HubSpot deal into
      // this report via mop-up.  (e.g. Fiber Connect expires 5/31/2027 — an old
      // July 2025 deal exists in HubSpot but should not appear in June 2026.)
      const currentMonthCsaNames = msiInstances.map(i => i.instanceName);
      const isInOtherMonthCsa = (coName: string): boolean => {
        if (!csaResult) return false;
        const inCurrent = currentMonthCsaNames.some(n => companyNamesMatch(n, coName));
        if (inCurrent) return false; // their month — algorithm should have caught it
        return csaResult.allInstances.some(n => companyNamesMatch(n.instanceName, coName));
      };

      for (const d of mopUpSources) {
        if (seenIds.has(d.id)) continue;
        const name = d.properties?.dealname ?? "";
        if (!name.includes("MSI") || /extension/i.test(name)) continue;
        // Verbal Booking = future pre-sale, never the current year (see Tier 2).
        if (d.properties?.dealstage === MSI_STAGE_VERBAL_BOOKING) continue;
        // Skip non-annual MSI deals (e.g. "United (MSI Enable/Disable)") — require "Year N"
        if (!/\bYear\b/i.test(name)) continue;
        const co = normName(extractCompany(name));
        if (seenCompanyNorms.has(co)) continue; // already covered by CSA match
        // Skip companies whose CSA renewal is in a different month
        if (isInOtherMonthCsa(extractCompany(name))) continue;
        const yr = extractYearFromName(name) ?? 0;
        const prev = mopUpByCompany.get(co);
        const prevYr = prev ? (extractYearFromName(prev.properties?.dealname ?? "") ?? 0) : -1;
        if (yr > prevYr) mopUpByCompany.set(co, d);
      }
      for (const [, d] of Array.from(mopUpByCompany.entries())) {
        seenIds.add(d.id);
        currentDeals.push(d);
        const name = d.properties?.dealname ?? "";
        _csaDebug.push({ instance: extractCompany(name), method: "startDate:noCSA", dealName: name });
      }
    } else {
      // CSA unavailable — fall back to the subscription_start_date results as-is
      for (const d of startDateDeals) {
        if (!seenIds.has(d.id)) { seenIds.add(d.id); currentDeals.push(d); }
      }
    }

    // Keep only main MSI deals — extension deals live in the extensions pipeline.
    // Also require "Year" in the name to exclude non-annual MSI deals (e.g. "MSI Enable/Disable").
    const filtered = currentDeals.filter((d: any) => {
      const name: string = d.properties?.dealname ?? "";
      return name.includes("MSI") && !/extension/i.test(name) && /\bYear\b/i.test(name);
    });

    if (!filtered.length) {
      return NextResponse.json({
        deals: [],
        expirationDate,
        renewalStartDate,
        csaInstances: csaResult?.allInstances ?? [],
        csaError: csaResult === null ? "CSA data unavailable" : null,
      });
    }

    const renewalDealMap = new Map<string, any>();
    for (const rd of renewalDeals) {
      if (rd.properties?.dealname?.includes("(MSI")) {
        const co = extractCompany(rd.properties.dealname);
        renewalDealMap.set(co.toLowerCase(), rd);
      }
    }

    // Fetch notes, company noc_instance_ids, and fresh deal properties in parallel.
    // getDealsByIds uses the batch/read endpoint (not search) so it bypasses HubSpot's
    // search-index lag — important for detecting service_terminated set moments ago.
    //
    // noc_instance_id lookup: combine MSI deal IDs + extension deal IDs into a single
    // getDealCompanyNocIds call.  Extension deals were deferred by getActiveExtensionCompanies
    // (pendingNocLookup) precisely so they can piggyback here instead of running as a
    // separate call during the parallel fetch phase (where HubSpot rate-limiting can
    // silently drop individual association lookups, leaving byNocId empty for some companies).
    const filteredIds = filtered.map((d: any) => d.id);
    const extPending = extensionIndex.pendingNocLookup ?? [];
    const nocLookupIds = extPending.length
      ? [...filteredIds, ...extPending.map((e) => e.dealId)]
      : filteredIds;

    // Fetch the deal→company association map once (~1 batch call) and share it
    // between the notes fetch and the noc_instance_id lookup — each previously
    // re-fetched every deal→companies association individually.
    const [dealCompanyMap, freshDeals] = await Promise.all([
      getDealCompanyMap(nocLookupIds),
      getDealsByIds(filteredIds, ["service_terminated", "did_not_renew", "subscription_start_date", "dealstage"]).catch(() => []),
    ]);
    const [notesByDealId, allNocIds] = await Promise.all([
      getDealNotesBatch(filteredIds, dealCompanyMap),
      getDealCompanyNocIds(nocLookupIds, dealCompanyMap),
    ]);

    // Split allNocIds: MSI deals → nocIdMap, extension deals → populate byNocId
    const nocIdMap = new Map<string, number | null>();
    for (const id of filteredIds) {
      nocIdMap.set(id, allNocIds.get(id) ?? null);
    }
    for (const { dealId, extName } of extPending) {
      const nid = allNocIds.get(dealId);
      if (nid != null) {
        const existing = extensionIndex.byNocId.get(nid) ?? [];
        if (!existing.includes(extName)) existing.push(extName);
        extensionIndex.byNocId.set(nid, existing);
      }
    }

    // Build maps from deal ID → fresh service_terminated / did_not_renew values.
    // These come from batch/read (not search), so they're immune to HubSpot's
    // search-index lag. We also capture the fresh start date + stage: right after
    // a processing run the search index can briefly return the just-created
    // renewal deal (start = NEXT term) as if it were the current expiring deal,
    // which flipped "Processed" back to "Process". The fresh start date lets the
    // processed check below recognize that case regardless of index state.
    const freshSvcTermMap = new Map<string, string>();
    const freshDnrSet = new Set<string>();
    const freshSsdMsMap = new Map<string, number>();
    const freshStageMap = new Map<string, string>();
    for (const d of freshDeals) {
      const val = d.properties?.service_terminated;
      if (val) freshSvcTermMap.set(String(d.id), val);
      if (d.properties?.did_not_renew === "true") freshDnrSet.add(String(d.id));
      // batch/read returns subscription_start_date as an ISO date ("2026-12-01"),
      // whereas search returns a ms-epoch string — normalize both to epoch ms.
      const rawSsd = d.properties?.subscription_start_date;
      if (rawSsd) {
        const s = String(rawSsd);
        const ms = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
        if (ms > 0) freshSsdMsMap.set(String(d.id), ms);
      }
      if (d.properties?.dealstage) freshStageMap.set(String(d.id), d.properties.dealstage);
    }

    // Parse M1 notes with regex (fast, no AI required)
    const parsedMap = new Map<string, M1Parsed>();
    for (const deal of filtered) {
      const rawNotes = notesByDealId.get(deal.id) ?? [];
      const notes = rawNotes.map((n: any) => ({
        id: n.id ?? "",
        body: n.properties?.hs_note_body ?? "",
      }));
      const parsed = parseM1Note(deal.id, deal.properties?.dealname ?? "", notes);
      parsedMap.set(deal.id, parsed);
    }

    // CSA id → circuits map (empty if CSA fetch failed)
    const csaIdMap: Map<number, number> = csaResult?.idMap ?? new Map();
    const multiTenantIds: Set<number> = csaResult?.multiTenantIds ?? new Set();

    // Build a map from CSA instance ID → instance name so we can write the
    // canonical sheet name (e.g. "BEC Communication") rather than the HubSpot
    // deal name (e.g. "Bartlett Electric Cooperative").
    // Build instance ID → name map. Use the first name encountered for each ID
    // so that when multiple records share an ID (sub-tenants), the primary/first
    // CSA name wins rather than being overwritten by the sub-tenant entry.
    const instanceNameByIdMap = new Map<number, string>();
    for (const inst of csaResult?.allInstances ?? []) {
      if (inst.instanceId !== null && !instanceNameByIdMap.has(inst.instanceId)) {
        instanceNameByIdMap.set(inst.instanceId, inst.instanceName);
      }
    }

    // Drop deals whose billing cycle has been shifted to a different month.
    // A deal's subscription_start_date can go stale after a mid-term M1
    // revision (Cherokee County shifted Oct→March to avoid October true-ups,
    // but its old October-dated deal still matched the September report). The
    // note's "MSI Term" month is authoritative; when it disagrees with this
    // report's cycle month, the deal belongs to a different month.
    const renewalStartMonth =
      new Date(renewalStartDate + "T00:00:00.000Z").getUTCMonth() + 1;
    const wrongCycle: { dealName: string; termMonth: number }[] = [];
    const cycleFiltered = filtered.filter((deal: any) => {
      const tm = parsedMap.get(deal.id)?.msiTermStartMonth ?? null;
      if (tm != null && tm !== renewalStartMonth) {
        wrongCycle.push({ dealName: deal.properties?.dealname ?? deal.id, termMonth: tm });
        return false;
      }
      return true;
    });
    if (wrongCycle.length) {
      console.log(
        `[cycle] excluded ${wrongCycle.length} deal(s) whose MSI Term month ≠ ${renewalStartMonth}:`,
        wrongCycle.map((w) => `${w.dealName} (month ${w.termMonth})`).join("; ")
      );
    }

    // Build enriched entries
    const entries: RenewalEntry[] = cycleFiltered.map((deal: any) => {
      const company = extractCompany(deal.properties?.dealname ?? "");
      const parsed = parsedMap.get(deal.id) ?? {
        dealId: deal.id,
        msiYear: null,
        nextMsiYear: null,
        orderFormLicense: null,
        currentYearLicense: null,
        m1NoteHtml: null,
        m1NoteId: null,
        allYearsInNote: [] as number[],
        termYears: null,
        italicCount: 0,
        italicYears: [] as number[],
        nonItalicYears: [] as number[],
        msiTermStartMonth: null,
        hasMonitoring: false,
      };
      const msiYear = parsed.msiYear ?? extractYearFromName(deal.properties?.dealname ?? "");
      const nextMsiYear = msiYear ? msiYear + 1 : null;
      const orderFormLicense: number | null = parsed.orderFormLicense ?? null;
      const currentYearLicense: number | null = parsed.currentYearLicense ?? null;

      // ID-based CSA match: noc_instance_id → CSA circuits + instance name
      const nocInstanceId = nocIdMap.get(deal.id) ?? null;
      const csaCountById: number | null =
        nocInstanceId != null ? (csaIdMap.get(nocInstanceId) ?? null) : null;

      // csaInstanceName must be resolved before the fallback so the name-based
      // lookup can use it.  Compute it here; the comment block below explains it.
      const csaInstanceNameRaw: string | null =
        dealCSANameMap.get(deal.id) ??
        (nocInstanceId != null ? (instanceNameByIdMap.get(nocInstanceId) ?? null) : null);

      // Name-based fallback. The ID map is empty whenever CSA's renewal_date
      // for these instances isn't in the report month — including the common
      // case where the daily snapshot rolls the date forward a year the moment
      // a term ticks over (observed 2026-09-01 → 2026-09-02: every September
      // renewal jumped to 2027-09-30). We already KNOW these deals expire this
      // month (HubSpot start-date match), so resolve their CSA instance by
      // identity against the FULL snapshot records, not the month-filtered set.
      const csaByName = (() => {
        if (csaCountById !== null || !csaResult) return null;
        const needle = csaInstanceNameRaw ?? company;
        const inInstances = csaResult.instances.find((i) =>
          companyNamesMatch(i.instanceName, needle)
        );
        if (inInstances) return { circuits: inInstances.circuits, name: inInstances.instanceName };
        const inRecords = csaResult.records.find((r) =>
          companyNamesMatch(r.instance, needle)
        );
        return inRecords ? { circuits: inRecords.circuits, name: inRecords.instance } : null;
      })();

      const csaCount: number | null = csaCountById ?? csaByName?.circuits ?? null;
      const csaRounded: number | null =
        csaCount !== null ? Math.max(1000, Math.ceil(csaCount / 50) * 50) : null;
      // Prefer the resolved raw name; fall back to the record matched by the
      // name-based snapshot search so the sheet still gets the canonical name.
      const csaInstanceName: string | null = csaInstanceNameRaw ?? csaByName?.name ?? null;

      // Full CSA snapshot record for this company (carries license_count and
      // renewal_date, which the ID/name circuit lookups above don't surface).
      // Used only for NOCAdmin-drift detection — best-effort, no flag when unresolved.
      const csaDriftRec = csaResult
        ? csaResult.records.find((r) =>
            companyNamesMatch(r.instance, csaInstanceName ?? company)
          ) ?? null
        : null;
      const nocAdminDrift = computeNocAdminDrift({
        noteMonth: parsed.msiTermStartMonth ?? null,
        csaRenewalDate: csaDriftRec?.renewalDate ?? null,
        orderFormCount: orderFormLicense ?? currentYearLicense ?? null,
        nocLicenseCount: csaDriftRec?.licenseCount ?? null,
        actualCircuits: csaCount,
        hasNote: !!parsed.m1NoteId,
      });

      // Renewal count = max(order form, CSA rounded, current year license).
      // Order form sets the contracted floor, but if actual usage (CSA rounded)
      // has grown beyond the contracted amount we bill the higher number.
      let renewalCount: number | null = null;
      if (orderFormLicense !== null || csaRounded !== null || currentYearLicense !== null) {
        renewalCount = Math.max(orderFormLicense ?? 0, csaRounded ?? 0, currentYearLicense ?? 0);
      }

      // Never let the current deal double as its own renewal deal. This
      // happened when a current deal's subscription_start_date was hand-edited
      // to the NEXT term's start (Relyant, Aug 2026): the date-keyed dedupe
      // matched the deal to itself and processing mangled it in place instead
      // of creating Year N+1.
      let renewalDeal = renewalDealMap.get(company.toLowerCase()) ?? null;
      if (renewalDeal?.id === deal.id) renewalDeal = null;
      const renewalDealName = `${company} (MSI - Year ${nextMsiYear ?? "?"})`;

      const dealName = deal.properties?.dealname ?? "";
      // Some deal names carry a legacy alias in a trailing parenthetical —
      // "Relyant Communications (Wilkes Telephone & Electric Company)" — while
      // their extension deals use the base name alone. Match on both.
      const companyBase = company.replace(/\s*\([^)]*\)\s*$/, "").trim();
      // Extension lookup — preference order:
      // 1. noc_instance_id (most reliable — shared company object, immune to name mismatches)
      // 2. Exact lowercase company name from MSI deal
      // 3. Normalised company name (strips LLC/Inc/etc.)
      // 4. Alias-stripped base name (exact and normalised)
      // 5. CSA instance name (exact and normalised) — bridges "Bartlett Electric" ↔ "BEC Communication"
      const extensionNames: string[] =
        (nocInstanceId != null ? extensionIndex.byNocId.get(nocInstanceId) : undefined) ??
        extensionIndex.byName.get(company.toLowerCase()) ??
        extensionIndex.byName.get(normExtCo(company)) ??
        (companyBase !== company
          ? (extensionIndex.byName.get(companyBase.toLowerCase()) ??
             extensionIndex.byName.get(normExtCo(companyBase)))
          : undefined) ??
        (csaInstanceName
          ? (extensionIndex.byName.get(csaInstanceName.toLowerCase()) ??
             extensionIndex.byName.get(normExtCo(csaInstanceName)))
          : undefined) ??
        [];
      const hasExtension = extensionNames.length > 0;

      // svcTerminated: check freshSvcTermMap first (batch/read, no search-index lag),
      // then the property from the initial search query as a fallback.
      const renewalStage: string = renewalDeal?.properties?.dealstage ?? "";
      const svcTerminated =
        freshSvcTermMap.get(deal.id) ??
        (deal.properties?.service_terminated || null);

      const multiTenant = nocInstanceId != null && multiTenantIds.has(nocInstanceId);

      // Detect cancellation.  Signals checked in decreasing reliability:
      //
      //  0. did_not_renew === true (most reliable, current convention):
      //     Dedicated flag set by the cancel route; service_terminated then
      //     carries the REAL term-end date for reviewers and reports.
      //
      //  1. service_terminated === CANCEL_SENTINEL (legacy convention):
      //     Older cancels stamped 2000-01-01 as a magic marker.  Kept for
      //     backward compatibility with deals cancelled before the flag existed.
      //
      //  2. dealstage === MSI_STAGE_DID_NOT_RENEW:
      //     Deal was explicitly moved to the "Did Not Renew" stage in HubSpot.
      //     Reliable — stage is fetched with the initial deal query.
      //
      //  3. Company note tagged with this expiration date ("Did not renew — YYYY-MM-DD"):
      //     Created by Step 3 of the cancel route.  Found via getCompanyNotesForDeal
      //     for ANY deal associated with the company — survives deal-ID changes.
      //     The date tag prevents false positives in future renewal periods.
      //
      //  4. Plain "Did not renew" (no date tag):
      //     Legacy — M1 note prepends (Step 1) and pre-date-tag standalone deal notes.
      //     Still checked for backward compatibility.
      const rawNotes = notesByDealId.get(deal.id) ?? [];
      // service_terminated is a HubSpot `date` property → reads back as
      // "YYYY-MM-DD". Normalize (handles a stray ms value too) so date
      // comparisons are apples-to-apples. "2000-01-01" is the legacy cancel
      // sentinel's date form (CANCEL_SENTINEL is its ms epoch).
      const svcTermDate = svcTerminated
        ? /^\d+$/.test(String(svcTerminated))
          ? new Date(Number(svcTerminated)).toISOString().slice(0, 10)
          : String(svcTerminated).slice(0, 10)
        : "";
      const SENTINEL_DATE = "2000-01-01";
      const didNotRenew =
        freshDnrSet.has(deal.id) || deal.properties?.did_not_renew === "true";
      const cancelled =
        didNotRenew ||
        svcTermDate === SENTINEL_DATE ||
        deal.properties?.dealstage === MSI_STAGE_DID_NOT_RENEW ||
        rawNotes.some((n: any) => {
          const body: string = n.properties?.hs_note_body ?? "";
          if (body.includes(`Did not renew — ${expirationDate}`)) return true;
          return body.includes("Did not renew");
        });

      // processed: not cancelled, AND either a billing-stage renewal deal exists
      // for the NEXT term, OR this deal's service_terminated matches THIS cycle's
      // expiration date. Requiring the date to equal expirationDate is critical:
      // a stale termination date from a prior year's renewal (e.g. Citynet's
      // 2025-09-30) must NOT mark this cycle processed — that hid unrenewed
      // deals as done.
      // Lag-immune backstop: if the deal the report selected as "current" is
      // itself a billing-stage deal whose fresh start date is the NEXT term
      // (>= renewalStartMs), the search index handed us the just-created renewal
      // deal as the current one. That only happens once the renewal is already
      // staged, so the cycle IS processed — don't let the stale selection flip
      // the badge back to "Process". Uses batch/read start date + stage, which
      // don't suffer the search-index lag that caused the mis-selection.
      const curFreshSsdMs = freshSsdMsMap.get(String(deal.id)) ?? 0;
      const curFreshStage = freshStageMap.get(String(deal.id)) ?? deal.properties?.dealstage ?? "";
      const selectedDealIsRenewal =
        curFreshSsdMs >= renewalStartMs && processedStageIds.has(curFreshStage);

      const processed = !cancelled && !!(
        (renewalDeal && renewalStage && processedStageIds.has(renewalStage)) ||
        (svcTermDate && svcTermDate === expirationDate) ||
        selectedDealIsRenewal
      );

      // Sheet note: M comes ONLY from the note title, N from the italic count.
      // Missing note / garbled title / stray italics → needs-review, never a
      // silent "Auto-renewal" and never a crash.
      const noteResult = computeSheetNote({
        noteHtml: parsed.m1NoteHtml,
        termYears: parsed.termYears ?? null,
        italicYears: parsed.italicYears ?? [],
        nonItalicYears: parsed.nonItalicYears ?? [],
      });

      return {
        currentDealId: deal.id,
        currentDealName: dealName,
        company,
        hasExtension,
        hasMonitoring: parsed.hasMonitoring ?? false,
        msiYear,
        nextMsiYear,
        orderFormLicense,
        currentYearLicense,
        csaCount,
        csaRounded,
        renewalCount,
        renewalDealId: renewalDeal?.id ?? null,
        renewalDealName,
        renewalStartDate,
        expirationDate,
        m1NoteHtml: parsed.m1NoteHtml ?? null,
        m1NoteId: parsed.m1NoteId ?? null,
        nocInstanceId,
        csaInstanceName,
        sheetNote: noteResult.sheetNote,
        needsReview: noteResult.needsReview,
        needsReviewReason: noteResult.needsReviewReason,
        platform: "MSI",
        extensionNames,
        processed,
        cancelled,
        multiTenant,
        nocAdminDrift,
        csaStatus: csaDriftRec?.status ?? null,
        // CSA shows the account churned (Disabled) but it isn't marked cancelled
        // yet — it would otherwise be billed. Flag so the termination is caught.
        terminationRisk: csaDriftRec?.status === "Disabled" && !cancelled,
      };
    });

    // Fail loud: CSA is the authoritative renewal list, but until now a CSA
    // instance that matched no HubSpot deal in any tier simply vanished from
    // the report (only a _csaDebug breadcrumb remained). Surface each one as a
    // needs-review row instead so missing/misnamed/misdated deals get found.
    const matchedCsaNames = new Set<string>([
      ...Array.from(dealCSANameMap.values()),
      ...Array.from(duplicateCsaMatches),
    ]);
    // Belt and suspenders: skip instances already represented in the report
    // via the mop-up (deal found by date pool without a CSA-tier match).
    // Three signals, because CSA↔HubSpot names can diverge completely (e.g.
    // CSA "CKV Brethren Home" ↔ deal "Morefield"):
    //   1. name match against entry company / CSA instance name
    //   2. noc_instance_id match (entry's ID comes from the HubSpot company
    //      association — independent of whether the CSA tiers resolved)
    //   3. CSA domain root vs entry company ("morefield.com" ↔ "Morefield")
    const representedInEntries = (inst: { instanceName: string; instanceId: number | null; domain: string | null }): boolean => {
      const domainRoot = inst.domain
        ? inst.domain.replace(/^www\./i, "").split(".")[0]
        : null;
      return entries.some(
        (e) =>
          companyNamesMatch(e.company, inst.instanceName) ||
          (e.csaInstanceName ? companyNamesMatch(e.csaInstanceName, inst.instanceName) : false) ||
          (inst.instanceId != null && e.nocInstanceId != null && e.nocInstanceId === inst.instanceId) ||
          (domainRoot !== null && domainRoot.length >= 5 && companyNamesMatch(e.company, domainRoot))
      );
    };
    const unmatchedCsaInstances = msiInstances.filter(
      (inst) =>
        !matchedCsaNames.has(inst.instanceName) &&
        inst.status !== "Disabled" && // churned accounts don't renew
        !representedInEntries(inst)
    );
    for (const inst of unmatchedCsaInstances) {
      const csaCount = inst.circuits ?? null;
      const csaRounded =
        csaCount !== null ? Math.max(1000, Math.ceil(csaCount / 50) * 50) : null;
      const statusPart =
        inst.status && inst.status !== "Production" ? `, status: ${inst.status}` : "";
      entries.push({
        currentDealId: `csa-unmatched:${inst.instanceName}`,
        currentDealName: "(no HubSpot deal matched)",
        company: inst.instanceName,
        hasExtension: false,
        msiYear: null,
        nextMsiYear: null,
        orderFormLicense: null,
        currentYearLicense: null,
        csaCount,
        csaRounded,
        renewalCount: null,
        renewalDealId: null,
        renewalDealName: `${inst.instanceName} (MSI - Year ?)`,
        renewalStartDate,
        expirationDate,
        m1NoteHtml: null,
        m1NoteId: null,
        nocInstanceId: inst.instanceId ?? null,
        csaInstanceName: inst.instanceName,
        sheetNote: "NEEDS REVIEW — CSA renewal with no matching HubSpot deal",
        needsReview: true,
        needsReviewReason:
          `CSA lists "${inst.instanceName}" renewing this month (${csaCount?.toLocaleString() ?? "?"} circuits${statusPart}), ` +
          `but no HubSpot MSI deal matched by start date, instance ID, or name search. ` +
          `Check: (a) the current-year deal's subscription_start_date, (b) whether the deal name ` +
          `matches the CSA instance name, or (c) whether this is a sub-tenant instance with no deal of its own.`,
        unmatchedCsa: true,
        platform: "MSI",
        extensionNames: [],
        processed: false,
        cancelled: false,
        multiTenant: inst.instanceId != null && multiTenantIds.has(inst.instanceId),
      });
    }

    // NOC360 renewals: CSA-only rows, processable like MSI ones. Processing
    // creates a yearly "Company (NOC360 Renewal - YYYY)" deal (no M1 note, no
    // expiring deal). Order Form column shows the CSA license count; renewal
    // count mirrors the MSI billing rule (max of license vs rounded actual
    // usage). Detect already-created yearly deals here so a reload shows
    // Processed and re-processing reuses the deal instead of duplicating it.
    const renewalYear = new Date(renewalStartDate + "T00:00:00.000Z").getUTCFullYear();
    const startDateMs = new Date(startDate + "T00:00:00.000Z").getTime();
    const [existingNoc360Deals, priorNoc360Deals]: any[][] =
      noc360Instances.length > 0
        ? await Promise.all([
            searchDeals(
              [
                { propertyName: "dealname", operator: "CONTAINS_TOKEN", value: "NOC360" },
                { propertyName: "subscription_start_date", operator: "EQ", value: String(renewalStartMs) },
              ],
              ["dealname", "dealstage"]
            ).catch(() => []),
            // Last year's yearly deals (their term started when this one's
            // expires) — a cancel sentinel on one means this instance was
            // marked Did Not Renew, so the row stays cancelled across
            // browsers/reloads without relying on localStorage.
            searchDeals(
              [
                { propertyName: "dealname", operator: "CONTAINS_TOKEN", value: "NOC360" },
                { propertyName: "subscription_start_date", operator: "EQ", value: String(startDateMs) },
              ],
              ["dealname", "service_terminated", "did_not_renew"]
            ).catch(() => []),
          ])
        : [[], []];
    // Collapse multi-record NOC360 instances into one row per company. CSA can
    // return several records under one instance name (sub-tenants) — Premier
    // Communications had three (1,309 / 1,697 / 30,337 circuits) that should
    // bill as a single line, not three. Group by instance_id when present, else
    // by instance name; sum raw circuits THEN round (summing pre-rounded values
    // would double-count the rounding). _count>1 marks an aggregated row.
    const noc360Grouped = (() => {
      const groups = new Map<string, CsaInstance & { _count: number }>();
      for (const inst of noc360Instances) {
        const key =
          inst.instanceId != null
            ? `id:${inst.instanceId}`
            : `name:${inst.instanceName.toLowerCase().trim()}`;
        const g = groups.get(key);
        if (g) {
          g.circuits = (g.circuits ?? 0) + (inst.circuits ?? 0);
          if (inst.licenseCount != null) g.licenseCount = (g.licenseCount ?? 0) + inst.licenseCount;
          // Active if ANY record is active (only skip when every record is Disabled).
          if (inst.status !== "Disabled" && g.status === "Disabled") g.status = inst.status;
          g._count += 1;
        } else {
          groups.set(key, { ...inst, _count: 1 });
        }
      }
      return Array.from(groups.values());
    })();
    for (const inst of noc360Grouped) {
      if (inst.status === "Disabled") continue;
      const csaCount = inst.circuits ?? null;
      const csaRounded =
        csaCount !== null ? Math.max(1000, Math.ceil(csaCount / 50) * 50) : null;
      const lic = inst.licenseCount ?? null;
      // The committed license is the floor: a NOC360 renewal never bills below it
      // even when rounded usage is lower (Norvado: 20,000 committed vs ~15,550
      // usage → bill 20,000), and bills rounded usage when usage has grown past
      // the license. renewalCount = max(rounded usage, license).
      //
      // Guard: a license_count can read stale-HIGH for a few accounts (Premier
      // once showed 84k vs ~28k usage), which would over-bill if trusted as the
      // floor. When the license towers over usage (≥ NOC360_LICENSE_REVIEW_MULTIPLE×)
      // we still surface it but flag the row for a human check instead of silently
      // billing it.
      const renewalCount =
        csaRounded != null && lic != null
          ? Math.max(csaRounded, lic)
          : csaRounded ?? lic ?? null;
      const licenseTowersOverUsage =
        csaRounded != null && lic != null && lic > csaRounded * NOC360_LICENSE_REVIEW_MULTIPLE;
      const noc360DealName = `${inst.instanceName} (NOC360 Renewal - ${renewalYear})`;
      const existingDeal = existingNoc360Deals.find(
        (d) => d.properties?.dealname === noc360DealName
      );
      const existingStage = existingDeal?.properties?.dealstage ?? null;
      const priorDeal = priorNoc360Deals.find(
        (d) =>
          d.properties?.dealname ===
          `${inst.instanceName} (NOC360 Renewal - ${renewalYear - 1})`
      );
      const noc360Cancelled =
        priorDeal?.properties?.did_not_renew === "true" ||
        priorDeal?.properties?.service_terminated === CANCEL_SENTINEL;
      entries.push({
        currentDealId: `csa-noc360:${inst.instanceName}`,
        currentDealName: "NOC360 renewal (from CSA)",
        company: inst.instanceName,
        hasExtension: false,
        msiYear: null,
        nextMsiYear: null,
        orderFormLicense: lic,
        currentYearLicense: null,
        csaCount,
        csaRounded,
        renewalCount,
        renewalDealId: existingDeal?.id ?? null,
        renewalDealName: noc360DealName,
        renewalStartDate,
        expirationDate,
        m1NoteHtml: null,
        m1NoteId: null,
        nocInstanceId: inst.instanceId ?? null,
        csaInstanceName: inst.instanceName,
        sheetNote: "NOC360 renewal",
        needsReview: licenseTowersOverUsage,
        needsReviewReason: licenseTowersOverUsage
          ? `License ${lic?.toLocaleString()} is ${(lic! / csaRounded!).toFixed(1)}× the rounded usage ${csaRounded?.toLocaleString()} — verify it's a real committed floor, not a stale/high reading, before billing the license.`
          : null,
        unmatchedCsa: false,
        platform: "NOC360",
        csaLicenseCount: lic,
        extensionNames: [],
        processed: !!(existingDeal && existingStage && processedStageIds.has(existingStage)),
        cancelled: noc360Cancelled,
        multiTenant: inst._count > 1,
      });
    }

    // ── Billing-queue cross-check ───────────────────────────────────────────
    // A renewal deal sitting in "Ready for Billing" for THIS cycle that the
    // normal date/CSA matching didn't surface means a company is staged to bill
    // but fell off the list (Joan: "it's in the Hubspot billing que but not on
    // this list"). Recover each as a row so it's visible and gets emailed.
    //
    // Scope to Ready-for-Billing only — NOT Invoiced. An Invoiced renewal is
    // done and Joan already billed it; re-surfacing every completed renewal
    // whose expiring deal has rolled off the active list is pure noise (a past
    // month showed 21 Invoiced renewals that way). "Billing queue" = staged,
    // not yet invoiced.
    const representedRenewalIds = new Set(
      entries.map((e) => e.renewalDealId).filter((id): id is string => !!id)
    );
    const queueCandidates = renewalDeals.filter((d: any) => {
      const name = d.properties?.dealname ?? "";
      if (/extension/i.test(name) || !/\bYear\b/i.test(name)) return false;
      if (d.properties?.dealstage !== MSI_STAGE_READY) return false;
      if (representedRenewalIds.has(String(d.id))) return false;
      const co = extractCompany(name);
      // Ignore unmatched-CSA stubs here: they carry no real deal, so a stub for
      // the same company (e.g. CSA "Dumont Telephone Co" vs deal "Dumont") must
      // NOT mask a genuine Ready-for-Billing renewal — otherwise the real deal
      // never surfaces and drops out of the email.
      return !entries.some((e) => !e.unmatchedCsa && companyNamesMatch(e.company, co));
    });
    if (queueCandidates.length) {
      const billed = await getRenewalBilledCounts(
        queueCandidates.map((d: any) => String(d.id))
      ).catch(() => new Map<string, number>());
      const supersededStubIds = new Set<string>();
      for (const d of queueCandidates) {
        const name = d.properties?.dealname ?? "";
        const company = extractCompany(name);
        const yr = extractYearFromName(name);
        // A recovered deal supersedes any unmatched-CSA stub for the same
        // company — carry the stub's CSA context onto the real row and drop it.
        const stub = entries.find(
          (e) =>
            e.unmatchedCsa &&
            (companyNamesMatch(e.company, company) ||
              (e.csaInstanceName ? companyNamesMatch(e.csaInstanceName, company) : false))
        );
        if (stub) supersededStubIds.add(stub.currentDealId);
        entries.push({
          currentDealId: `billing-queue:${d.id}`,
          currentDealName: name,
          company,
          hasExtension: false,
          msiYear: yr,
          nextMsiYear: yr,
          orderFormLicense: null,
          currentYearLicense: null,
          csaCount: stub?.csaCount ?? null,
          csaRounded: stub?.csaRounded ?? null,
          renewalCount: billed.get(String(d.id)) ?? stub?.csaRounded ?? null,
          renewalDealId: String(d.id),
          renewalDealName: name,
          renewalStartDate,
          expirationDate,
          m1NoteHtml: null,
          m1NoteId: null,
          nocInstanceId: stub?.nocInstanceId ?? null,
          csaInstanceName: stub?.csaInstanceName ?? null,
          sheetNote: null,
          needsReview: true,
          needsReviewReason:
            "In the HubSpot billing queue for this cycle but missed by the normal matching — verify it belongs on this month's list.",
          platform: "MSI",
          extensionNames: [],
          processed: true,
          cancelled: false,
          multiTenant: false,
          billingQueueOnly: true,
        });
      }
      // Remove the superseded unmatched-CSA stubs now that the real deals are in.
      if (supersededStubIds.size) {
        for (let i = entries.length - 1; i >= 0; i--) {
          if (supersededStubIds.has(entries[i].currentDealId)) entries.splice(i, 1);
        }
      }
    }

    entries.sort((a, b) => a.company.localeCompare(b.company));

    const csaInstances: CsaInstance[] = csaResult?.allInstances ?? [];
    const csaError: string | null = csaResult === null ? "CSA data unavailable" : null;

    return NextResponse.json({ deals: entries, expirationDate, renewalStartDate, csaInstances, csaError, excludedWrongCycle: wrongCycle, _csaDebug });
  } catch (error: any) {
    console.error("MSI renewals GET error:", error);
    return NextResponse.json({ error: error.message || "Internal server error" }, { status: 500 });
  }
}
