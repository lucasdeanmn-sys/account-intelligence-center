import { NextRequest, NextResponse } from "next/server";
import type { RenewalEntry } from "@/lib/types";
import { getRenewalDealInfo } from "@/lib/hubspot";
import type { RenewalDealInfo } from "@/lib/hubspot";
import { fetchSnapshot } from "@/lib/csa";
import { runQaChecks } from "@/lib/renewalQa";
import type { CsaQaRecord } from "@/lib/renewalQa";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

// Pre-flight QA scan for the renewal report. The page POSTs the deals it's
// already showing; here we pull the renewal deals' line items (prices/products)
// and the CSA snapshot, then run the pure checks in renewalQa.ts.
export async function POST(req: NextRequest) {
  try {
    const { deals } = (await req.json()) as { deals?: RenewalEntry[] };
    if (!deals?.length) {
      return NextResponse.json({ error: "deals array required" }, { status: 400 });
    }

    const renewalDealIds = Array.from(
      new Set(deals.map((d) => d.renewalDealId).filter((id): id is string => !!id))
    );

    const [infoByDeal, snapshot] = await Promise.all([
      renewalDealIds.length
        ? getRenewalDealInfo(renewalDealIds).catch(() => new Map<string, RenewalDealInfo>())
        : Promise.resolve(new Map<string, RenewalDealInfo>()),
      fetchSnapshot().catch(() => ({ records: [] as any[] })),
    ]);

    const csaRecords: CsaQaRecord[] = (snapshot.records ?? []).map((r: any) => ({
      instance: r.instance,
      circuits: r.circuits ?? 0,
      renewalDate: r.renewalDate ?? null,
      status: r.status ?? null,
      platform: r.platform ?? null,
      licenseCount: r.licenseCount ?? null,
    }));

    const warnings = runQaChecks(deals, infoByDeal, csaRecords);
    const counts = {
      critical: warnings.filter((x) => x.severity === "critical").length,
      high: warnings.filter((x) => x.severity === "high").length,
      medium: warnings.filter((x) => x.severity === "medium").length,
      total: warnings.length,
    };
    return NextResponse.json({ warnings, counts });
  } catch (error: any) {
    console.error("QA check error:", error);
    return NextResponse.json(
      { error: error?.message || "QA check failed" },
      { status: 500 }
    );
  }
}
