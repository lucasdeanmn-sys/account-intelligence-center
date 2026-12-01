// Pre-flight QA checks for the renewal report. Pure, unit-testable logic that
// scans the computed report (+ the renewal deals' line items + the CSA snapshot)
// and surfaces the classes of discrepancy that otherwise only get caught when
// Joan or Adtran bounces an invoice:
//   - price/value blow-ups   (Mid-Rivers $36k/sub → $9B; Blue Valley $3,600 Pursuit)
//   - deal qty ≠ report count (Pioneer 4,800 vs 4,400; Cajun 1,200 vs 1,000)
//   - wrong band/tier         (Clay County 7,200 priced at the 1k-2.5k tier)
//   - billed ≫/≪ usage        (Townes 9,500 vs 1,725; Beresford 4,000 vs 920)
//   - extension not billed    (New Hope missing POM)
//   - active account, no renewal cycle set (Ignite — never appears on any list)
import type { RenewalEntry } from "@/lib/types";
import type { RenewalDealInfo } from "@/lib/hubspot";
import { MSI_PRODUCT_TIERS, msiTierForCount } from "@/lib/hubspot";

export interface QaWarning {
  company: string;
  severity: "critical" | "high" | "medium";
  /** short kebab slug for grouping/filtering */
  category: string;
  /** one-line label */
  title: string;
  /** the specifics, with the two numbers that disagree */
  detail: string;
}

export interface CsaQaRecord {
  instance: string;
  circuits: number;
  renewalDate: string | null;
  status: string | null;
  platform: string | null;
  licenseCount: number | null;
}

// Every real MSI/NOC360 per-unit rate is under ~$4 — a per-unit line priced
// above this is almost certainly a flat/annual dollar amount typed into the
// unit-price field (the Mid-Rivers $36,000 and Blue Valley $3,600 cases).
const PER_UNIT_PRICE_CEILING = 10;
// A single renewal line should be in the tens of thousands, not millions.
const LINE_AMOUNT_CEILING = 500_000;
// Flag billed-vs-usage divergence beyond this ratio (either direction).
const USAGE_RATIO = 3;
// Only surface "no renewal date" for instances with real scale (skip trials).
const NO_DATE_MIN_CIRCUITS = 1000;

const fmt = (n: number | null | undefined) => (n == null ? "—" : n.toLocaleString());

export function runQaChecks(
  entries: RenewalEntry[],
  infoByDeal: Map<string, RenewalDealInfo>,
  csaRecords: CsaQaRecord[]
): QaWarning[] {
  const w: QaWarning[] = [];
  const add = (
    company: string,
    severity: QaWarning["severity"],
    category: string,
    title: string,
    detail: string
  ) => w.push({ company, severity, category, title, detail });

  for (const e of entries) {
    if (e.cancelled) continue;
    const info = e.renewalDealId ? infoByDeal.get(e.renewalDealId) : undefined;
    const lineItems = info?.lineItems ?? [];

    // 1. Price / value sanity — the money-ending bugs.
    for (const li of lineItems) {
      if ((li.qty ?? 0) >= 10 && (li.price ?? 0) > PER_UNIT_PRICE_CEILING) {
        add(e.company, "critical", "price-sanity",
          `Unit price $${fmt(li.price)} on a ${fmt(li.qty)}-unit line`,
          `"${li.name.trim()}" is $${fmt(li.price)}/unit × ${fmt(li.qty)} — that reads like a flat/annual amount typed into a per-unit rate (real rates are under ~$4/unit).`);
      }
      if ((li.amount ?? 0) > LINE_AMOUNT_CEILING) {
        add(e.company, "critical", "value-ceiling",
          `Line amount $${fmt(li.amount)}`,
          `"${li.name.trim()}" totals $${fmt(li.amount)} — a single renewal line should be tens of thousands. Check the unit price × quantity.`);
      }
    }

    // 2. Deal's billed quantity ≠ the report's computed renewal count.
    if (info?.billedQty != null && e.renewalCount != null && info.billedQty !== e.renewalCount) {
      add(e.company, "high", "qty-mismatch",
        `Deal bills ${fmt(info.billedQty)}, report computes ${fmt(e.renewalCount)}`,
        `The renewal deal's line-item quantity (${fmt(info.billedQty)}) doesn't match the computed renewal count (${fmt(e.renewalCount)}). Confirm which is correct before it's invoiced.`);
    }

    // 3. Band/tier mismatch on the MSI base line.
    const baseLi = lineItems.find((l) => l.isBase);
    if (baseLi?.productId && baseLi.qty != null) {
      const curTier = MSI_PRODUCT_TIERS.find((t) => t.id === baseLi.productId);
      const expTier = msiTierForCount(baseLi.qty);
      if (curTier && expTier && curTier.id !== expTier.id) {
        add(e.company, "high", "band-mismatch",
          `Banded ${curTier.name} but qty ${fmt(baseLi.qty)} is ${expTier.name}`,
          `MSI line sits on the ${curTier.name} tier ($${curTier.price}/unit) while ${fmt(baseLi.qty)} belongs in ${expTier.name} ($${expTier.price}/unit). Re-band it.`);
      }
    }

    // 4. Billed vs CSA usage outlier.
    if (e.csaCount != null && e.csaCount > 0 && e.renewalCount != null && e.renewalCount > 1000) {
      const ratio = e.renewalCount / e.csaCount;
      if (ratio >= USAGE_RATIO || ratio <= 1 / USAGE_RATIO) {
        const dir = ratio >= 1 ? `${ratio.toFixed(1)}× above` : `${(1 / ratio).toFixed(1)}× below`;
        add(e.company, "medium", "usage-outlier",
          `Billing ${fmt(e.renewalCount)} vs usage ${fmt(e.csaCount)}`,
          `Renewal count ${fmt(e.renewalCount)} is ${dir} CSA usage ${fmt(e.csaCount)}. Fine if it's the committed count, but worth a look (downsize not applied, or a CSA under-count).`);
      }
    }

    // 5. Extension expected on the account but missing from the renewal deal.
    //    Fiberlytix is intentionally billed separately (Ryan) — never flag it.
    const expectedExts = (e.extensionNames ?? []).filter((n) => !/fiberlytix/i.test(n));
    if (e.hasExtension && expectedExts.length > 0 && info) {
      if (!lineItems.some((l) => l.isExtension)) {
        add(e.company, "high", "missing-extension",
          `Extension (${expectedExts.join(", ")}) not on the deal`,
          `This account has an active extension (${expectedExts.join(", ")}) but the renewal deal carries no extension line item — it may go unbilled.`);
      }
    }
  }

  // 6. Coverage: active CSA instances with no renewal_date never surface on any
  //    renewal list (the Ignite miss). Dedupe by name (multi-tenant instances
  //    appear as several rows) and roll them into one grouped warning so the
  //    panel stays about the per-deal issues.
  const noDate = new Map<string, CsaQaRecord>();
  for (const r of csaRecords) {
    if (!(r.status ?? "").toLowerCase().includes("production")) continue;
    if (r.renewalDate) continue;
    if ((r.circuits ?? 0) < NO_DATE_MIN_CIRCUITS) continue;
    const key = (r.instance ?? "").toLowerCase().trim();
    if (!key) continue;
    const prev = noDate.get(key);
    if (!prev || (r.circuits ?? 0) > (prev.circuits ?? 0)) noDate.set(key, r);
  }
  const noDateList = Array.from(noDate.values()).sort((a, b) => (b.circuits ?? 0) - (a.circuits ?? 0));
  if (noDateList.length) {
    const names = noDateList.map((r) => `${r.instance} (${fmt(r.circuits)})`);
    add("Coverage", "high", "no-renewal-date",
      `${noDateList.length} active account${noDateList.length !== 1 ? "s" : ""} with no renewal date`,
      `These are Production in CSA but have no renewal_date in NOCAdmin, so they never land on any month's renewal list — set a renewal cycle for each: ${names.join(", ")}.`);
  }

  const rank = { critical: 0, high: 1, medium: 2 } as const;
  return w.sort((a, b) => rank[a.severity] - rank[b.severity] || a.company.localeCompare(b.company));
}
