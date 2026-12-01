import type { NetNewDeal } from "./types";

const BASE = "https://api.hubapi.com";

// Sentinel value stored in service_terminated when a renewal is marked
// "Did Not Renew".  Chosen as a timestamp clearly before the MSI program
// existed (2000-01-01 UTC) so it can be distinguished from a real
// termination date set by the process route (~2025+ timestamps).
export const CANCEL_SENTINEL = "946684800000";

// HubSpot pipeline and stage IDs for MSI renewals.
// Hardcoded because the dynamic lookup (getClosedWonStage("renewal")) picks
// "Support - Renewal" before "Software - Renewals" due to API ordering.
// HubSpot never reassigns IDs, so these are permanent.
//   Pipeline: Software - Renewals (ID 984885)
//   Stage:    Closed Won - Ready for Billing (ID 157830253)
//   Stage:    Closed Won - Invoiced          (ID 1072203278)
export const MSI_PIPELINE_ID          = "984885";
export const MSI_STAGE_READY          = "157830253";  // Closed Won - Ready for Billing
export const MSI_STAGE_INVOICED       = "1072203278"; // Closed Won - Invoiced
export const MSI_STAGE_DID_NOT_RENEW  = "1629134";   // Did Not Renew
export const MSI_STAGE_VERBAL_BOOKING = "10733957";  // Verbal Booking (pre-sold next term)
export const MSI_EXTENSION_PIPELINE_ID = "152877993"; // Extensions pipeline
export const EXT_STAGE_PENDING_BILLING = "1188588632"; // Extensions: Closed Won - Pending Billing
export const EXT_STAGE_READY           = "257753679";  // Extensions: Closed Won - Ready for Billing
// "Access" pipeline — where a new customer's FIRST-term (Year 1) deal is sold.
// Renewals (Year 2+) move to the MSI renewals pipeline (984885); a genuine new
// logo pending billing lives here in a billing stage, not in 984885.
export const NETNEW_PIPELINE_ID         = "572784";
export const NETNEW_STAGE_PENDING_BILLING = "1141342330"; // Access: Closed Won - Pending Billing
export const NETNEW_STAGE_READY           = "125439091";  // Access: Closed Won - Ready for Billing
// "Monitoring" pipeline — standalone monitoring sales, billed like net-new.
export const MONITORING_PIPELINE_ID          = "2206979804";
export const MONITORING_STAGE_PENDING_BILLING = "3539977960"; // Monitoring: Closed Won - Pending Billing
export const MONITORING_STAGE_READY           = "3539977961"; // Monitoring: Closed Won - Ready for Billing

function token() {
  const t = process.env.HUBSPOT_ACCESS_TOKEN;
  if (!t) throw new Error("HUBSPOT_ACCESS_TOKEN not configured");
  return t;
}

async function hs(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token()}`,
      "Content-Type": "application/json",
    },
    // Explicitly opt out of Next.js Data Cache so HubSpot responses are always
    // fresh — force-dynamic on the route isn't reliably propagated to fetch calls
    // in production builds of Next.js 14.
    cache: "no-store",
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000), // prevent indefinite hangs
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`HubSpot ${res.status} ${method} ${path}: ${text}`);
  }
  return res.json();
}

// HubSpot batch/read accepts at most 100 inputs per call — larger lists get a
// 400 (which callers were swallowing into "empty results"). Chunk and merge.
// Error policy is left to callers: this throws on failure like hs() does.
async function batchRead(
  objectType: string,
  ids: string[],
  properties: string[]
): Promise<any[]> {
  if (!ids.length) return [];
  const results: any[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const res = await hs("POST", `/crm/v3/objects/${objectType}/batch/read`, {
      inputs: ids.slice(i, i + 100).map((id) => ({ id })),
      properties,
    });
    results.push(...(res.results ?? []));
  }
  return results;
}

// ─── Read helpers ─────────────────────────────────────────────────────────────

export async function searchDeals(
  filters: object[],
  properties: string[],
  limit = 100,
  sorts?: object[]
): Promise<any[]> {
  const body: any = {
    filterGroups: [{ filters }],
    properties,
    limit,
  };
  if (sorts) body.sorts = sorts;
  const res = await hs("POST", "/crm/v3/objects/deals/search", body);
  return res.results ?? [];
}

async function fetchNotesByIds(ids: string[]): Promise<any[]> {
  return batchRead("notes", ids, ["hs_note_body", "hs_timestamp"]).catch(() => []);
}

// Batch-read v4 associations for many objects at once (up to 1000 inputs per
// call) instead of one GET per object. Returns Map<fromId, toIds[]>. A failed
// chunk degrades to empty results, matching the .catch(() => ({ results: [] }))
// behaviour of the per-object helpers.
async function batchReadAssociations(
  fromType: string,
  toType: string,
  ids: string[]
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (!ids.length) return map;
  for (let i = 0; i < ids.length; i += 1000) {
    const res = await hs(
      "POST",
      `/crm/v4/associations/${fromType}/${toType}/batch/read`,
      { inputs: ids.slice(i, i + 1000).map((id) => ({ id })) }
    ).catch(() => ({ results: [] }));
    for (const row of res.results ?? []) {
      const fromId = String(row.from?.id ?? "");
      if (!fromId) continue;
      const toIds = (row.to ?? [])
        .map((t: any) => String(t.toObjectId ?? ""))
        .filter(Boolean);
      const existing = map.get(fromId);
      if (existing) existing.push(...toIds);
      else map.set(fromId, toIds);
    }
  }
  return map;
}

// Deal → associated company IDs for many deals in ~1 API call. Shared between
// getDealNotesBatch and getDealCompanyNocIds so the associations are only
// fetched once per request.
export async function getDealCompanyMap(
  dealIds: string[]
): Promise<Map<string, string[]>> {
  return batchReadAssociations("deals", "companies", dealIds);
}

// Batched equivalent of getDealNotes: two association batch calls (deals→notes,
// companies→notes) plus one chunked notes batch-read for the whole deal set,
// instead of 4-5 requests per deal. Semantics match getDealNotes: company notes
// merged in, v3 fallback for deals whose v4 association list is empty, deduped
// by note ID.
export async function getDealNotesBatch(
  dealIds: string[],
  companyMap?: Map<string, string[]>
): Promise<Map<string, any[]>> {
  const result = new Map<string, any[]>();
  if (!dealIds.length) return result;

  const dealCompanies = companyMap ?? (await getDealCompanyMap(dealIds));
  const uniqueCompanyIds = Array.from(
    new Set(dealIds.flatMap((id) => dealCompanies.get(id) ?? []))
  );

  const [dealNoteMap, companyNoteMap] = await Promise.all([
    batchReadAssociations("deals", "notes", dealIds),
    batchReadAssociations("companies", "notes", uniqueCompanyIds),
  ]);

  // v3 fallback for deals whose v4 association list came back empty (older deals)
  const fallbackIds = dealIds.filter(
    (id) => !(dealNoteMap.get(id) ?? []).length
  );
  for (let i = 0; i < fallbackIds.length; i += 10) {
    await Promise.all(
      fallbackIds.slice(i, i + 10).map(async (dealId) => {
        const v3 = await hs(
          "GET",
          `/crm/v3/objects/deals/${dealId}/associations/notes`
        ).catch(() => ({ results: [] }));
        const v3Ids = (v3.results ?? [])
          .map((r: any) => String(r.id))
          .filter(Boolean);
        if (v3Ids.length) dealNoteMap.set(dealId, v3Ids);
      })
    );
  }

  // One deduped batch-read for every note body (chunked at 100 by batchRead)
  const allNoteIds = new Set<string>();
  for (const noteIds of Array.from(dealNoteMap.values())) {
    for (const id of noteIds) allNoteIds.add(id);
  }
  for (const noteIds of Array.from(companyNoteMap.values())) {
    for (const id of noteIds) allNoteIds.add(id);
  }
  const notes = await fetchNotesByIds(Array.from(allNoteIds));
  const noteById = new Map<string, any>(notes.map((n: any) => [String(n.id), n]));

  for (const dealId of dealIds) {
    const directIds = dealNoteMap.get(dealId) ?? [];
    const companyNoteIds = (dealCompanies.get(dealId) ?? []).flatMap(
      (companyId) => companyNoteMap.get(companyId) ?? []
    );
    const seen = new Set<string>();
    const merged: any[] = [];
    for (const id of [...directIds, ...companyNoteIds]) {
      const note = noteById.get(id);
      if (note && !seen.has(id)) {
        seen.add(id);
        merged.push(note);
      }
    }
    result.set(dealId, merged);
  }
  return result;
}

// Batched fetch of engagement objects (emails, meetings, calls…) associated
// with a set of deals. Follows both direct deal associations and company-level
// ones — logged emails often hang off the contact/company rather than the deal
// (e.g. threads the rep was dropped from) — merged and deduped per deal,
// mirroring getDealNotesBatch (minus the notes-specific v3 fallback).
async function getDealEngagementsBatch(
  dealIds: string[],
  objectType: string,
  properties: string[],
  companyMap?: Map<string, string[]>
): Promise<Map<string, any[]>> {
  const result = new Map<string, any[]>();
  if (!dealIds.length) return result;

  const dealCompanies = companyMap ?? (await getDealCompanyMap(dealIds));
  const uniqueCompanyIds = Array.from(
    new Set(dealIds.flatMap((id) => dealCompanies.get(id) ?? []))
  );

  const [dealAssocMap, companyAssocMap] = await Promise.all([
    batchReadAssociations("deals", objectType, dealIds),
    batchReadAssociations("companies", objectType, uniqueCompanyIds),
  ]);

  const allIds = new Set<string>();
  for (const ids of Array.from(dealAssocMap.values())) {
    for (const id of ids) allIds.add(id);
  }
  for (const ids of Array.from(companyAssocMap.values())) {
    for (const id of ids) allIds.add(id);
  }
  const objects = await batchRead(objectType, Array.from(allIds), properties).catch((e) => {
    // Surface scope/permission failures — a silent empty result here reads
    // as "no engagements logged", which is misleading (e.g. MISSING_SCOPES
    // when the private app lacks sales-email-read).
    console.error(`batchRead ${objectType} failed:`, e?.message ?? e);
    return [];
  });
  const byId = new Map<string, any>(objects.map((o: any) => [String(o.id), o]));

  for (const dealId of dealIds) {
    const directIds = dealAssocMap.get(dealId) ?? [];
    const companyObjIds = (dealCompanies.get(dealId) ?? []).flatMap(
      (companyId) => companyAssocMap.get(companyId) ?? []
    );
    const seen = new Set<string>();
    const merged: any[] = [];
    for (const id of [...directIds, ...companyObjIds]) {
      const obj = byId.get(id);
      if (obj && !seen.has(id)) {
        seen.add(id);
        merged.push(obj);
      }
    }
    result.set(dealId, merged);
  }
  return result;
}

export async function getDealEmailsBatch(
  dealIds: string[],
  companyMap?: Map<string, string[]>
): Promise<Map<string, any[]>> {
  return getDealEngagementsBatch(
    dealIds,
    "emails",
    ["hs_email_subject", "hs_email_text", "hs_email_direction", "hs_timestamp"],
    companyMap
  );
}

export async function getDealMeetingsBatch(
  dealIds: string[],
  companyMap?: Map<string, string[]>
): Promise<Map<string, any[]>> {
  return getDealEngagementsBatch(
    dealIds,
    "meetings",
    [
      "hs_meeting_title",
      "hs_meeting_body",
      "hs_meeting_start_time",
      "hs_meeting_end_time",
      "hs_meeting_outcome",
      "hs_timestamp",
    ],
    companyMap
  );
}

async function getCompanyNotesForDeal(dealId: string): Promise<any[]> {
  const companyAssoc = await hs(
    "GET",
    `/crm/v4/objects/deals/${dealId}/associations/companies`
  ).catch(() => ({ results: [] }));
  const companyIds: string[] = (companyAssoc.results ?? [])
    .map((r: any) => String(r.toObjectId ?? ""))
    .filter(Boolean);
  if (!companyIds.length) return [];

  // Fetch note associations for all companies in parallel
  const perCompany = await Promise.all(
    companyIds.map(async (companyId) => {
      const noteAssoc = await hs(
        "GET",
        `/crm/v4/objects/companies/${companyId}/associations/notes`
      ).catch(() => ({ results: [] }));
      const noteIds: string[] = (noteAssoc.results ?? [])
        .map((r: any) => String(r.toObjectId ?? ""))
        .filter(Boolean);
      return fetchNotesByIds(noteIds);
    })
  );
  return perCompany.flat();
}

export async function getDealNotes(dealId: string): Promise<any[]> {
  // Fetch v4 direct associations and company-level notes simultaneously.
  const [v4Assoc, companyNotes] = await Promise.all([
    hs("GET", `/crm/v4/objects/deals/${dealId}/associations/notes`).catch(() => ({ results: [] })),
    getCompanyNotesForDeal(dealId),
  ]);

  let directIds: string[] = (v4Assoc.results ?? [])
    .map((r: any) => String(r.toObjectId))
    .filter((id: string) => id && id !== "undefined");

  // Fall back to CRM v3 if v4 returned nothing (some older deals)
  if (!directIds.length) {
    const v3Assoc = await hs(
      "GET",
      `/crm/v3/objects/deals/${dealId}/associations/notes`
    ).catch(() => ({ results: [] }));
    directIds = (v3Assoc.results ?? [])
      .map((r: any) => String(r.id))
      .filter((id: string) => Boolean(id));
  }

  const directNotes = directIds.length ? await fetchNotesByIds(directIds) : [];

  // Merge direct + company notes, deduplicating by ID
  const seen = new Set<string>();
  const merged: any[] = [];
  for (const note of [...directNotes, ...companyNotes]) {
    const id = String(note.id ?? "");
    if (id && !seen.has(id)) {
      seen.add(id);
      merged.push(note);
    }
  }
  return merged;
}

export async function getDealTasks(dealId: string): Promise<any[]> {
  const assoc = await hs(
    "GET",
    `/crm/v4/objects/deals/${dealId}/associations/tasks`
  ).catch(() => ({ results: [] }));
  const ids: string[] = (assoc.results ?? []).map((r: any) => String(r.toObjectId));
  return batchRead("tasks", ids, [
    "hs_task_subject",
    "hs_task_body",
    "hs_task_status",
    "hs_task_priority",
    "hs_timestamp",
  ]).catch(() => []);
}

export async function getDealContacts(dealId: string): Promise<any[]> {
  const assoc = await hs(
    "GET",
    `/crm/v4/objects/deals/${dealId}/associations/contacts`
  ).catch(() => ({ results: [] }));
  const ids: string[] = (assoc.results ?? []).map((r: any) => String(r.toObjectId));
  return batchRead("contacts", ids, [
    "firstname", "lastname", "email", "phone", "jobtitle",
  ]).catch(() => []);
}

// ─── Write helpers ────────────────────────────────────────────────────────────

async function associate(
  fromType: string,
  fromId: string,
  toType: string,
  toId: string
) {
  return hs(
    "PUT",
    `/crm/v4/objects/${fromType}/${fromId}/associations/default/${toType}/${toId}`
  );
}

export async function createNote(
  dealId: string,
  htmlBody: string,
  ownerId: string
) {
  const note = await hs("POST", "/crm/v3/objects/notes", {
    properties: {
      hs_note_body: htmlBody,
      hs_timestamp: new Date().toISOString(),
      hubspot_owner_id: ownerId,
    },
  });
  await associate("notes", note.id, "deals", dealId);
  return note;
}

/** Create a note on a deal without requiring an owner.
 *  Used by the cancel route to stamp "Did not renew" on deals that have no
 *  existing M1 note, so the server-side cancelled detection works on re-run. */
export async function createDealNote(dealId: string, htmlBody: string): Promise<void> {
  const note = await hs("POST", "/crm/v3/objects/notes", {
    properties: {
      hs_note_body: htmlBody,
      hs_timestamp: new Date().toISOString(),
    },
  });
  await associate("notes", note.id, "deals", dealId);
}

/** Create a note directly on a company object.
 *  Used by the cancel route as the primary detection signal: company notes are
 *  returned by getCompanyNotesForDeal for ANY deal associated with the company,
 *  so cancelled detection works even when the algorithm picks a different deal
 *  between runs (e.g. a company with two MSI deals under different names such
 *  as "NTS Communications" and "Vexus Fiber"). */
export async function createCompanyNote(companyId: string, htmlBody: string): Promise<string> {
  const note = await hs("POST", "/crm/v3/objects/notes", {
    properties: {
      hs_note_body: htmlBody,
      hs_timestamp: new Date().toISOString(),
    },
  });
  await associate("notes", note.id, "companies", companyId);
  return String(note.id);
}

export async function createTask(
  dealId: string,
  subject: string,
  priority: string,
  dueDate: string | null,
  notes: string | null,
  ownerId: string
) {
  const properties: Record<string, string> = {
    hs_task_subject: subject,
    hs_task_priority: priority.toUpperCase(),
    hs_task_status: "NOT_STARTED",
    hubspot_owner_id: ownerId,
    hs_timestamp: dueDate
      ? new Date(dueDate).toISOString()
      : new Date().toISOString(),
  };
  if (notes) properties.hs_task_body = notes;
  const task = await hs("POST", "/crm/v3/objects/tasks", { properties });
  await associate("tasks", task.id, "deals", dealId);
  return task;
}

export async function createContact(
  dealId: string | null,
  firstName: string,
  lastName: string,
  email: string,
  phone: string | null,
  title: string | null,
  ownerId: string
) {
  const properties: Record<string, string> = {
    firstname: firstName,
    lastname: lastName,
    email,
    hubspot_owner_id: ownerId,
  };
  if (phone) properties.phone = phone;
  if (title) properties.jobtitle = title;
  const contact = await hs("POST", "/crm/v3/objects/contacts", { properties });
  if (dealId) await associate("contacts", contact.id, "deals", dealId);
  return contact;
}

export async function createDeal(
  dealName: string,
  stage: string,
  amount: string | null,
  closeDate: string | null,
  companyName: string | null,
  ownerId: string
) {
  const properties: Record<string, string> = {
    dealname: dealName,
    dealstage: stage,
    hubspot_owner_id: ownerId,
  };
  if (amount) properties.amount = amount;
  if (closeDate) {
    properties.closedate = new Date(closeDate).toISOString().split("T")[0];
  }
  const deal = await hs("POST", "/crm/v3/objects/deals", { properties });

  if (companyName) {
    try {
      const search = await hs("POST", "/crm/v3/objects/companies/search", {
        filterGroups: [
          {
            filters: [
              { propertyName: "name", operator: "EQ", value: companyName },
            ],
          },
        ],
        properties: ["name"],
        limit: 1,
      });
      let companyId: string;
      if (search.results?.length > 0) {
        companyId = search.results[0].id;
      } else {
        const co = await hs("POST", "/crm/v3/objects/companies", {
          properties: { name: companyName },
        });
        companyId = co.id;
      }
      await associate("deals", deal.id, "companies", companyId);
    } catch {
      // Don't fail deal creation if company association fails
    }
  }

  return deal;
}

export async function searchProducts(name: string): Promise<any[]> {
  const res = await hs("POST", "/crm/v3/objects/products/search", {
    filterGroups: [
      {
        filters: [
          {
            propertyName: "name",
            operator: "CONTAINS_TOKEN",
            value: name,
          },
        ],
      },
    ],
    properties: ["name", "price", "description"],
    limit: 5,
  }).catch(() => ({ results: [] }));
  return res.results ?? [];
}

// ─── MSI Renewal helpers ──────────────────────────────────────────────────────

const MSI_DEAL_PROPS = [
  "dealname", "dealstage", "pipeline", "amount", "closedate",
  "subscription_start_date", "hubspot_owner_id", "service_terminated", "did_not_renew",
];

/**
 * Find all HubSpot deals associated with the company whose noc_instance_id
 * matches the given CSA instanceId.  Returns raw deal objects (unfiltered).
 *
 * Flow: company search (noc_instance_id=id) → company→deal associations →
 *       batch-read deal properties.
 */
export async function getMsiDealsByCompanyInstanceId(instanceId: number): Promise<any[]> {
  // 1. Find companies with this noc_instance_id
  const coRes = await hs("POST", "/crm/v3/objects/companies/search", {
    filterGroups: [{ filters: [
      { propertyName: "noc_instance_id", operator: "EQ", value: String(instanceId) },
    ]}],
    properties: ["name", "noc_instance_id"],
    limit: 5,
  }).catch(() => ({ results: [] }));
  const companies: any[] = coRes.results ?? [];
  if (!companies.length) return [];

  // 2. Collect deal IDs from all matching companies
  const dealIds = new Set<string>();
  await Promise.all(companies.map(async (co) => {
    const assoc = await hs("GET", `/crm/v4/objects/companies/${co.id}/associations/deals`)
      .catch(() => ({ results: [] }));
    for (const r of (assoc.results ?? [])) {
      dealIds.add(String(r.toObjectId));
    }
  }));
  if (!dealIds.size) return [];

  // 3. Batch-read deal properties (chunked automatically at HubSpot's 100 limit)
  return batchRead("deals", Array.from(dealIds), MSI_DEAL_PROPS).catch(() => []);
}

// Batch-fetch noc_instance_id (Customer Number) from the company associated with each deal.
// Returns a Map<dealId, instanceId | null>. Pass a precomputed deal→companies
// map (from getDealCompanyMap) to skip re-fetching the associations when the
// caller already has them.
export async function getDealCompanyNocIds(
  dealIds: string[],
  companyMap?: Map<string, string[]>
): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  if (!dealIds.length) return result;

  // Step 1: First company association for each deal (~1 batch call)
  const dealCompanies = companyMap ?? (await getDealCompanyMap(dealIds));
  const dealCompanyMap = new Map<string, string>(); // dealId → companyId
  for (const dealId of dealIds) {
    const firstId = (dealCompanies.get(dealId) ?? [])[0];
    if (firstId) dealCompanyMap.set(dealId, firstId);
  }

  // Step 2: Batch-read noc_instance_id from all unique companies
  const uniqueCompanyIds = Array.from(new Set(Array.from(dealCompanyMap.values())));
  if (uniqueCompanyIds.length) {
    const companies = await batchRead("companies", uniqueCompanyIds, [
      "noc_instance_id",
    ]).catch(() => []);

    const companyNocMap = new Map<string, number | null>();
    for (const co of companies) {
      const raw = co.properties?.noc_instance_id;
      const n = raw ? parseInt(raw, 10) : NaN;
      companyNocMap.set(String(co.id), isNaN(n) ? null : n);
    }

    // Step 3: Map deal → noc_instance_id
    for (const [dealId, companyId] of Array.from(dealCompanyMap.entries())) {
      result.set(dealId, companyNocMap.get(companyId) ?? null);
    }
  }

  // Deals with no associated company
  for (const dealId of dealIds) {
    if (!result.has(dealId)) result.set(dealId, null);
  }

  return result;
}

// Normalise a company name for extension lookups: lowercase, trim, strip common
// legal suffixes so "BEC Communication, LLC" and "BEC Communication" both map
// to the same key.
export function normExtCo(s: string): string {
  return s.toLowerCase().trim()
    .replace(/[,.]?\s*(llc|inc|co|corp|ltd)\.?\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

export interface ExtensionIndex {
  /** Lookup by normalised/exact company name prefix from the deal name */
  byName: Map<string, string[]>;
  /** Lookup by noc_instance_id — the most reliable key because the same
   *  company object is shared by both the MSI deal and its extension deal,
   *  even when the two deals use different company name prefixes (e.g.
   *  "Bartlett Electric Cooperative" MSI vs "BEC Communication" extension). */
  byNocId: Map<number, string[]>;
  /** Extension deals whose noc_instance_id lookup is deferred so the main
   *  route can batch them together with the MSI deal company lookups in a
   *  single getDealCompanyNocIds call — avoids a separate lookup that can
   *  silently fail under HubSpot rate-limiting during the parallel fetch. */
  pendingNocLookup: Array<{ dealId: string; extName: string }>;
}

/** Fetch all active MSI extension deals and index them by both name and
 *  noc_instance_id so the route can find extensions regardless of whether
 *  the extension deal name prefix matches the MSI deal company name. */
export async function getActiveExtensionCompanies(): Promise<ExtensionIndex> {
  // Two searches in parallel:
  //   1. Name-based: deals with "MSI" + "Extension" in the name (standard naming)
  //   2. Pipeline-based: all MSI deals in the Extensions pipeline (catches deals
  //      like "Cleveland Utilities (MSI - POM)" that omit the "Extension" keyword)
  const [byNameDeals, byPipelineDeals, pipelineRes] = await Promise.all([
    searchDeals(
      [
        { propertyName: "dealname", operator: "CONTAINS_TOKEN", value: "MSI" },
        { propertyName: "dealname", operator: "CONTAINS_TOKEN", value: "Extension" },
      ],
      ["dealname", "service_terminated", "dealstage"],
      200
    ).catch(() => []),
    searchDeals(
      [
        // Pipeline membership alone qualifies — requiring "MSI" in the name
        // dropped deals like "Buckeye Broadband (Fiber Clarity)" and cost a
        // $29k/yr line item on a processed renewal.
        { propertyName: "pipeline", operator: "EQ", value: MSI_EXTENSION_PIPELINE_ID },
      ],
      ["dealname", "service_terminated", "dealstage", "pipeline"],
      200
    ).catch(() => []),
    hs("GET", "/crm/v3/pipelines/deals").catch(() => ({ results: [] })),
  ]);
  // Merge and deduplicate by deal ID
  const seenDealIds = new Set<string>();
  const deals: any[] = [];
  for (const d of [...byNameDeals, ...byPipelineDeals]) {
    if (!seenDealIds.has(d.id)) { seenDealIds.add(d.id); deals.push(d); }
  }

  // Build a set of Closed Lost stage IDs (isClosed=true, probability=0).
  // Extension deals in Closed Lost are not active and should not count.
  const closedLostIds = new Set<string>();
  for (const p of (pipelineRes.results ?? [])) {
    for (const s of (p.stages ?? []) as any[]) {
      if (
        s.metadata?.isClosed === "true" &&
        (s.metadata?.probability === "0.0" || s.metadata?.probability === "0")
      ) {
        closedLostIds.add(String(s.id));
      }
    }
  }

  const byName  = new Map<string, string[]>();
  const byNocId = new Map<number, string[]>();

  function addToName(key: string, extName: string) {
    const existing = byName.get(key) ?? [];
    if (!existing.includes(extName)) existing.push(extName);
    byName.set(key, existing);
  }

  // Parse each candidate extension deal into company keys + a cleaned base name.
  // We collapse below so a renewal isn't labeled with extensions from past terms:
  //   • a one-time proration ("… Prorated …") is never an ongoing extension — it
  //     catches a mid-term start up to the first renewal, so drop it whenever the
  //     company has a real (non-proration) extension of the same base.
  //   • year-versioned extensions ("POM Year 1", "POM Year 2") keep only the
  //     latest year; a prior year's deal is last term, not this renewal.
  // Without this, Jo-Carroll's 2025 "Prorated - POM" and "POM Year 1" deals both
  // stamped onto its 2026 renewal line. The stored label is the base name ("POM"),
  // matching how a POM line item on the renewal deal renders, so the Adtran email
  // reads the same whether POM lives as a line item or its own deal.
  type ExtEntry = { dealId: string; keys: string[]; base: string; year: number; prorated: boolean };
  const entries: ExtEntry[] = [];

  for (const deal of deals) {
    if (deal.properties?.service_terminated) continue;
    // Skip deals in a Closed Lost stage — the extension was never executed
    if (deal.properties?.dealstage && closedLostIds.has(deal.properties.dealstage)) continue;
    const name: string = deal.properties?.dealname ?? "";
    const inExtPipe = deal.properties?.pipeline === MSI_EXTENSION_PIPELINE_ID;
    let idx = name.indexOf(" (MSI");
    if (idx <= 0 && inExtPipe) idx = name.indexOf(" (");
    if (idx <= 0) continue;
    // Skip regular MSI renewal deals (Year N) — but keep extension deals whose
    // names carry a year (e.g. "All West (MSI Extension - POM Year 1)").
    if (/\bYear\s+\d+\b/i.test(name) && !/extension/i.test(name) && !inExtPipe) continue;
    const raw     = name.slice(0, idx).trim();
    const extName = extractExtensionName(name);
    const yearMatch = extName.match(/\bYear\s+(\d+)\b/i);
    const year = yearMatch ? Number(yearMatch[1]) : 0;
    // Base name: strip the "Year N" and any "Prorated" so variants of the same
    // extension group together and the label is clean (e.g. "POM").
    const base = extName
      .replace(/\bYear\s+\d+\b/i, "")
      .replace(/\bprorated\b/i, "")
      .replace(/[-–—]/g, " ")
      .replace(/\s+/g, " ")
      .trim() || extName.trim();
    const prorated = /\bprorat/i.test(name) || /\bprorat/i.test(extName);
    const keys = [raw.toLowerCase()];
    const normKey = normExtCo(raw);
    if (normKey !== raw.toLowerCase()) keys.push(normKey);
    entries.push({ dealId: deal.id, keys, base, year, prorated });
  }

  // Collapse per (company, base): drop prorations when a real extension exists,
  // then keep only the highest-year entries.
  const groups = new Map<string, ExtEntry[]>();
  for (const e of entries) {
    const gk = `${e.keys[0]}||${e.base.toLowerCase()}`;
    const g = groups.get(gk);
    if (g) g.push(e);
    else groups.set(gk, [e]);
  }
  // Active extension deals and their parsed extension names (post-collapse)
  const active: { dealId: string; extName: string }[] = [];
  for (const group of Array.from(groups.values())) {
    const nonProrated = group.filter((e) => !e.prorated);
    const pool = nonProrated.length ? nonProrated : group;
    const maxYear = Math.max(...pool.map((e) => e.year));
    for (const e of pool.filter((e) => e.year === maxYear)) {
      for (const key of e.keys) addToName(key, e.base);
      active.push({ dealId: e.dealId, extName: e.base });
    }
  }

  // Defer the noc_instance_id lookups for extension deals.
  // The main route will include these deal IDs in its own getDealCompanyNocIds
  // call (which already fetches company IDs for MSI deals), so both sets are
  // resolved in one combined API batch instead of two separate calls that can
  // silently fail under HubSpot rate-limiting during the parallel fetch phase.
  return { byName, byNocId, pendingNocLookup: active };
}

export async function getMsiDealsByStartDate(
  isoDate: string,
  pipelineId?: string
): Promise<any[]> {
  const dayStart = new Date(isoDate + "T00:00:00.000Z").getTime().toString();
  const dayEnd = new Date(isoDate + "T23:59:59.999Z").getTime().toString();
  const filters: object[] = [
    { propertyName: "subscription_start_date", operator: "GTE", value: dayStart },
    { propertyName: "subscription_start_date", operator: "LTE", value: dayEnd },
    { propertyName: "dealname", operator: "CONTAINS_TOKEN", value: "MSI" },
  ];
  if (pipelineId) {
    filters.push({ propertyName: "pipeline", operator: "EQ", value: pipelineId });
  }
  return searchDeals(
    filters,
    ["dealname", "dealstage", "pipeline", "amount", "closedate", "subscription_start_date", "hubspot_owner_id", "service_terminated", "did_not_renew"],
    200
  );
}

/**
 * Find MSI deals whose deal name contains a given company name fragment.
 * Used as a CSA-driven fallback when a company appears in the CSA renewal
 * snapshot but wasn't found by any date-based HubSpot search.
 */
// Generic telecom / business words that make poor HubSpot search tokens because
// they appear in hundreds of deal names and produce noisy, irrelevant results.
// When building the search token we skip these and fall back to shorter but more
// distinctive words (e.g. "La Ward Telephone Co" → "Ward", not "Telephone").
const GENERIC_TELECOM_TOKENS = new Set([
  "communications", "communication", "telephone", "connect", "connected",
  "broadband", "electric", "electrical", "cooperative", "coop", "telecom",
  // NOTE: "fiber" is intentionally omitted — "Fiber Connect" needs "Fiber" as its
  // search token because "Connect" is also generic and would produce worse results.
  "networks", "network", "internet", "services", "service",
  "company", "systems", "system", "co", "inc", "llc", "ltd", "corp",
  "association", "authority", "rural", "mutual", "local",
]);

export async function searchMsiDealsByCompanyName(company: string): Promise<any[]> {
  // Build a distinctive search token from the company name:
  //   1. Split on whitespace, drop single-char tokens
  //   2. Remove generic telecom/business terms (they return hundreds of unrelated deals)
  //   3. If nothing remains after filtering, fall back to the full token list
  //   4. Pick the longest token from the remaining pool
  // Examples:
  //   "La Ward Telephone Co"    → ["Ward"] → "Ward"
  //   "Palo Communications"     → ["Palo"] → "Palo"
  //   "Fiber Connect"           → ["Fiber"] → "Fiber"  ("Connect" is generic; "Fiber" is not in the set)
  //   "BEC Communication"       → ["BEC"]  → "BEC"
  //   "United Communications"   → ["United"] → "United"
  const tokens = company.trim().split(/\s+/).filter((t) => t.length > 1);
  const significant = tokens.filter((t) => !GENERIC_TELECOM_TOKENS.has(t.toLowerCase()));
  const pool = significant.length > 0 ? significant : tokens;
  const mainToken = pool.reduce((a, b) => (a.length >= b.length ? a : b), pool[0] ?? company);
  return searchDeals(
    [
      { propertyName: "dealname", operator: "CONTAINS_TOKEN", value: mainToken },
      { propertyName: "dealname", operator: "CONTAINS_TOKEN", value: "MSI" },
    ],
    ["dealname", "dealstage", "pipeline", "amount", "closedate", "subscription_start_date", "hubspot_owner_id", "service_terminated", "did_not_renew"],
    20
  );
}

/**
 * Fetch MSI deals whose subscription_start_date falls anywhere within a calendar
 * month.  More reliable than getMsiDealsByStartDate (which matches a single day)
 * for companies whose start date is set to a non-standard day — e.g. Syntrio
 * starts June 19, 2025 instead of June 1, 2025.
 *
 * yearMonth: "2025-06"
 */
export async function getMsiDealsByStartMonth(yearMonth: string): Promise<any[]> {
  const [y, m] = yearMonth.split("-").map(Number);
  const firstDay = new Date(`${yearMonth}-01T00:00:00.000Z`).getTime().toString();
  // Last millisecond of the last day of the month
  const lastDayDate = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
  const lastDay = lastDayDate.getTime().toString();
  return searchDeals(
    [
      { propertyName: "subscription_start_date", operator: "GTE", value: firstDay },
      { propertyName: "subscription_start_date", operator: "LTE", value: lastDay },
      { propertyName: "dealname", operator: "CONTAINS_TOKEN", value: "MSI" },
    ],
    ["dealname", "dealstage", "pipeline", "amount", "closedate", "subscription_start_date", "hubspot_owner_id", "service_terminated", "did_not_renew"],
    200
  );
}

/** Batch-fetch deals by ID using the direct object API (not search).
 *  Unlike search, this returns current property values immediately — no index lag. */
export async function getDealsByIds(dealIds: string[], properties: string[]): Promise<any[]> {
  return batchRead("deals", dealIds, properties);
}

export async function getDealLineItems(dealId: string): Promise<any[]> {
  const assoc = await hs("GET", `/crm/v4/objects/deals/${dealId}/associations/line_items`).catch(() => ({ results: [] }));
  const ids: string[] = (assoc.results ?? []).map((r: any) => String(r.toObjectId));
  return batchRead("line_items", ids, [
    "name", "quantity", "price", "amount", "hs_product_id", "recurringbillingfrequency",
  ]).catch(() => []);
}

// Batched: for a set of deal IDs, return the MSI quantity HubSpot will actually
// invoice — the base MSI line item's quantity (non-extension line), or the max
// line-item quantity when no obvious base line is found. Lets the renewal email
// report exactly what's on the deal, instead of a separately-computed report
// figure that can drift from the line item (e.g. Fiber Connect: line item 1,600
// but the emailed figure said 1,000).
export async function getRenewalBilledCounts(
  dealIds: string[]
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const ids = dealIds.filter(Boolean);
  if (!ids.length) return out;
  const assoc = await batchReadAssociations("deals", "line_items", ids);
  const allLiIds = Array.from(new Set(Array.from(assoc.values()).flat()));
  const liList = await batchRead("line_items", allLiIds, ["name", "quantity"]).catch(() => []);
  const liById = new Map<string, any>(liList.map((l: any) => [String(l.id), l]));
  for (const dealId of ids) {
    const items = (assoc.get(dealId) ?? []).map((id) => liById.get(id)).filter(Boolean);
    if (!items.length) continue;
    const base = items.find(
      (l: any) =>
        /^MSI\b/i.test(l.properties?.name ?? "") && !/extension/i.test(l.properties?.name ?? "")
    );
    const qty = base
      ? Number(base.properties?.quantity)
      : Math.max(0, ...items.map((l: any) => Number(l.properties?.quantity) || 0));
    if (qty > 0) out.set(dealId, qty);
  }
  return out;
}

// Richer sibling of getRenewalBilledCounts: for each renewal deal, return both
// the billed MSI quantity AND the extension names actually on the deal (e.g.
// "MSI Extension - POM (10k-50k)" → "POM"). Lets the email reflect what the deal
// really bills, instead of the active-extension index — which drops an extension
// the moment its standalone deal is terminated, even though it's now a line item
// on the renewal (Nuvera's POM did exactly this).
export interface RenewalDealInfo {
  billedQty: number | null;
  /** Extensions on the deal, each with its own quantity — the quantity matters
   *  when it differs from the base count (e.g. Nuvera POM bills on fiber
   *  circuits, 22,300, not the 33,000 MSI count). */
  extensions: { name: string; qty: number | null }[];
  /** Every line item on the deal, with price/amount/product — used by the QA
   *  pre-flight checks (price sanity, band mismatch, value ceiling). */
  lineItems: {
    name: string;
    qty: number | null;
    price: number | null;
    amount: number | null;
    productId: string | null;
    isBase: boolean;
    isExtension: boolean;
  }[];
}
export async function getRenewalDealInfo(
  dealIds: string[]
): Promise<Map<string, RenewalDealInfo>> {
  const out = new Map<string, RenewalDealInfo>();
  const ids = dealIds.filter(Boolean);
  if (!ids.length) return out;
  const assoc = await batchReadAssociations("deals", "line_items", ids);
  const allLiIds = Array.from(new Set(Array.from(assoc.values()).flat()));
  const liList = await batchRead("line_items", allLiIds, [
    "name", "quantity", "price", "amount", "hs_product_id",
  ]).catch(() => []);
  const liById = new Map<string, any>(liList.map((l: any) => [String(l.id), l]));
  for (const dealId of ids) {
    const items = (assoc.get(dealId) ?? []).map((id) => liById.get(id)).filter(Boolean);
    if (!items.length) continue;
    const base = items.find(
      (l: any) =>
        /^(?:MSI|NOC360)\b/i.test(l.properties?.name ?? "") && !/extension/i.test(l.properties?.name ?? "")
    );
    const billedQty = base
      ? Number(base.properties?.quantity)
      : Math.max(0, ...items.map((l: any) => Number(l.properties?.quantity) || 0));
    const extensions = items
      .filter((l: any) => /extension/i.test(l.properties?.name ?? ""))
      .map((l: any) => ({
        name: (l.properties?.name ?? "")
          .replace(/^\s*MSI\s+Extension\s*[-–—]?\s*/i, "")
          .replace(/\s*\([^)]*\)\s*$/, "")
          .trim(),
        qty: Number(l.properties?.quantity) || null,
      }))
      .filter((e: { name: string }) => e.name);
    const num = (v: any) => (v == null || v === "" || isNaN(Number(v)) ? null : Number(v));
    const lineItems = items.map((l: any) => {
      const name = l.properties?.name ?? "";
      return {
        name,
        qty: num(l.properties?.quantity),
        price: num(l.properties?.price),
        amount: num(l.properties?.amount),
        productId: l.properties?.hs_product_id ?? null,
        isBase: l === base,
        isExtension: /extension/i.test(name),
      };
    });
    out.set(dealId, { billedQty: billedQty > 0 ? billedQty : null, extensions, lineItems });
  }
  return out;
}

// ─── Net-new "pending billing" detection ──────────────────────────────────────
// Catch billable deals that AREN'T renewals, so they reach Joan without landing
// in the Adtran renewal list:
//   • new-logo  — an MSI deal in Ready for Billing whose company has no prior MSI
//     term (their first MSI deal).
//   • extension — an extension deal closed-won on its own (Pending/Ready for
//     Billing in the Extensions pipeline), i.e. not merged into an MSI renewal.
// Not month-scoped: new business closes on its own schedule.

// subscription_start_date / date-entered props come back either as a ms-epoch
// string or an ISO/date string depending on the endpoint — normalize to YYYY-MM-DD.
function toYmd(v: any): string | null {
  if (v == null || v === "") return null;
  const s = String(v);
  if (/^\d+$/.test(s)) return new Date(Number(s)).toISOString().slice(0, 10);
  const t = Date.parse(s);
  return isNaN(t) ? s.slice(0, 10) : new Date(t).toISOString().slice(0, 10);
}
function toMs(v: any): number {
  if (v == null || v === "") return 0;
  const s = String(v);
  if (/^\d+$/.test(s)) return Number(s);
  const t = Date.parse(s);
  return isNaN(t) ? 0 : t;
}
function oneYearTermEnd(ymd: string | null): string | null {
  if (!ymd) return null;
  const d = new Date(ymd + "T00:00:00.000Z");
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
function companyFromDealName(dealName: string): string {
  const i = dealName.indexOf(" (MSI");
  if (i > 0) return dealName.slice(0, i).trim();
  const j = dealName.indexOf(" (");
  return j > 0 ? dealName.slice(0, j).trim() : dealName.trim();
}

export async function getNetNewPendingBilling(): Promise<{
  newLogos: NetNewDeal[];
  standaloneExtensions: NetNewDeal[];
  monitoring: NetNewDeal[];
}> {
  // 1. MSI base deals sitting in a billing stage. A genuine new logo's first
  //    term is sold in the Access pipeline (572784) and only moves to the MSI
  //    renewals pipeline (984885) at Year 2 — so scan BOTH: the Access pipeline's
  //    Pending/Ready-for-Billing stages (where real new logos wait) and the MSI
  //    pipeline's Ready-for-Billing (belt-and-suspenders; Year 2+ there is
  //    excluded as a renewal in the loop below). Stage-entry dates differ per
  //    pipeline, so request every billing stage's hs_date_entered_* and pick
  //    whichever is set for movedToBilling.
  const BILLING_STAGE_ENTERED_PROPS = [
    `hs_date_entered_${NETNEW_STAGE_PENDING_BILLING}`,
    `hs_date_entered_${NETNEW_STAGE_READY}`,
    `hs_date_entered_${MSI_STAGE_READY}`,
  ];
  const baseProps = ["dealname", "subscription_start_date", "createdate", "dealstage", "pipeline", ...BILLING_STAGE_ENTERED_PROPS];
  const READY_STAGES = new Set([NETNEW_STAGE_READY, MSI_STAGE_READY]);
  const [accessRfb, msiRfb] = await Promise.all([
    searchDeals(
      [
        { propertyName: "pipeline", operator: "EQ", value: NETNEW_PIPELINE_ID },
        { propertyName: "dealstage", operator: "IN", values: [NETNEW_STAGE_PENDING_BILLING, NETNEW_STAGE_READY] },
        { propertyName: "dealname", operator: "CONTAINS_TOKEN", value: "MSI" },
      ],
      baseProps,
      200
    ).catch(() => [] as any[]),
    searchDeals(
      [
        { propertyName: "pipeline", operator: "EQ", value: MSI_PIPELINE_ID },
        { propertyName: "dealstage", operator: "EQ", value: MSI_STAGE_READY },
        { propertyName: "dealname", operator: "CONTAINS_TOKEN", value: "MSI" },
      ],
      baseProps,
      200
    ).catch(() => [] as any[]),
  ]);
  // Merge + dedup by deal id, dropping extension deals (handled in step 2).
  const byId = new Map<string, any>();
  for (const d of [...accessRfb, ...msiRfb]) {
    if (/extension/i.test(d.properties?.dealname ?? "")) continue;
    if (!byId.has(String(d.id))) byId.set(String(d.id), d);
  }
  const baseRfb = Array.from(byId.values());

  let newLogos: NetNewDeal[] = [];
  if (baseRfb.length) {
    const companyMap = await getDealCompanyMap(baseRfb.map((d: any) => d.id));
    const companyIds = Array.from(
      new Set(baseRfb.flatMap((d: any) => companyMap.get(d.id) ?? []))
    );
    const companyDeals = companyIds.length
      ? await batchReadAssociations("companies", "deals", companyIds)
      : new Map<string, string[]>();
    const relatedIds = Array.from(new Set(Array.from(companyDeals.values()).flat()));
    const related = await batchRead("deals", relatedIds, [
      "dealname",
      "subscription_start_date",
      "pipeline",
    ]).catch(() => [] as any[]);
    const relById = new Map<string, any>(related.map((d: any) => [String(d.id), d.properties]));
    const info = await getRenewalDealInfo(baseRfb.map((d: any) => d.id)).catch(
      () => new Map<string, RenewalDealInfo>()
    );

    for (const d of baseRfb) {
      const thisMs = toMs(d.properties?.subscription_start_date);
      const dealName = d.properties?.dealname ?? "";
      // A deal explicitly labeled "Year 2" (or higher) is a RENEWAL, never a new
      // logo — full stop. The customer's first-term ("Year 1") deal lives in the
      // net-new/sales pipeline (572784), not the MSI renewals pipeline this search
      // scans, and it frequently carries no subscription_start_date, so the
      // prior-term check below can't see it. Trust the explicit year label first.
      const yearNum = (() => {
        const m = dealName.match(/Year\s*[-–—]?\s*(\d+)/i);
        return m ? parseInt(m[1], 10) : null;
      })();
      if (yearNum != null && yearNum >= 2) continue;
      // Backstop: any earlier-dated MSI term for this company (in ANY pipeline,
      // not just MSI renewals) ⇒ renewal, not net-new.
      const cids = companyMap.get(d.id) ?? [];
      const hasPrior = cids.some((cid) =>
        (companyDeals.get(cid) ?? []).some((otherId) => {
          if (String(otherId) === String(d.id)) return false;
          const op = relById.get(String(otherId));
          const onm = op?.dealname ?? "";
          if (!op || !/MSI/i.test(onm) || /extension/i.test(onm)) return false;
          const oMs = toMs(op.subscription_start_date);
          return oMs > 0 && oMs < thisMs;
        })
      );
      if (hasPrior) continue;
      const termStart = toYmd(d.properties?.subscription_start_date);
      const stage = READY_STAGES.has(d.properties?.dealstage) ? "ready" : "pending";
      // Entry date of the CURRENT stage — not just "first billing date set".
      const stageEntered = stage === "ready"
        ? d.properties?.[`hs_date_entered_${NETNEW_STAGE_READY}`] ??
          d.properties?.[`hs_date_entered_${MSI_STAGE_READY}`]
        : d.properties?.[`hs_date_entered_${NETNEW_STAGE_PENDING_BILLING}`];
      newLogos.push({
        dealId: String(d.id),
        dealName: d.properties?.dealname ?? "",
        company: companyFromDealName(d.properties?.dealname ?? ""),
        license: info.get(d.id)?.billedQty ?? null,
        termStart,
        termEnd: oneYearTermEnd(termStart),
        stage,
        pipeline: d.properties?.pipeline ?? NETNEW_PIPELINE_ID,
        movedToBilling: toYmd(stageEntered) ?? toYmd(d.properties?.createdate),
        type: "new-logo",
      });
    }
  }

  // 2. Standalone extensions closed-won on their own (not merged into an MSI deal).
  const extDeals = await searchDeals(
    [
      { propertyName: "pipeline", operator: "EQ", value: MSI_EXTENSION_PIPELINE_ID },
      {
        propertyName: "dealstage",
        operator: "IN",
        values: [EXT_STAGE_PENDING_BILLING, EXT_STAGE_READY],
      },
    ],
    [
      "dealname",
      "subscription_start_date",
      "dealstage",
      "pipeline",
      "createdate",
      `hs_date_entered_${EXT_STAGE_PENDING_BILLING}`,
      `hs_date_entered_${EXT_STAGE_READY}`,
    ],
    200
  ).catch(() => [] as any[]);
  const extInfo = await getRenewalDealInfo(extDeals.map((d: any) => d.id)).catch(
    () => new Map<string, RenewalDealInfo>()
  );
  const standaloneExtensions: NetNewDeal[] = extDeals.map((d: any) => {
    const termStart = toYmd(d.properties?.subscription_start_date);
    const stage = d.properties?.dealstage === EXT_STAGE_READY ? "ready" : "pending";
    const moved = stage === "ready"
      ? d.properties?.[`hs_date_entered_${EXT_STAGE_READY}`]
      : d.properties?.[`hs_date_entered_${EXT_STAGE_PENDING_BILLING}`];
    return {
      dealId: String(d.id),
      dealName: d.properties?.dealname ?? "",
      company: companyFromDealName(d.properties?.dealname ?? ""),
      license: extInfo.get(d.id)?.billedQty ?? null,
      termStart,
      termEnd: oneYearTermEnd(termStart),
      stage,
      pipeline: d.properties?.pipeline ?? MSI_EXTENSION_PIPELINE_ID,
      movedToBilling: toYmd(moved) ?? toYmd(d.properties?.createdate),
      type: "extension" as const,
    };
  });

  // 3. Standalone Monitoring deals in a billing stage. Monitoring is sold in its
  //    own pipeline (2206979804); a closed-won monitoring deal is billable like a
  //    net-new line and should reach Joan the same way, so scan its Pending/Ready
  //    billing stages. Same shape as extensions.
  const monDeals = await searchDeals(
    [
      { propertyName: "pipeline", operator: "EQ", value: MONITORING_PIPELINE_ID },
      {
        propertyName: "dealstage",
        operator: "IN",
        values: [MONITORING_STAGE_PENDING_BILLING, MONITORING_STAGE_READY],
      },
    ],
    [
      "dealname",
      "subscription_start_date",
      "dealstage",
      "pipeline",
      "createdate",
      `hs_date_entered_${MONITORING_STAGE_PENDING_BILLING}`,
      `hs_date_entered_${MONITORING_STAGE_READY}`,
    ],
    200
  ).catch(() => [] as any[]);
  const monInfo = await getRenewalDealInfo(monDeals.map((d: any) => d.id)).catch(
    () => new Map<string, RenewalDealInfo>()
  );
  const monitoring: NetNewDeal[] = monDeals.map((d: any) => {
    const termStart = toYmd(d.properties?.subscription_start_date);
    const stage = d.properties?.dealstage === MONITORING_STAGE_READY ? "ready" : "pending";
    const moved = stage === "ready"
      ? d.properties?.[`hs_date_entered_${MONITORING_STAGE_READY}`]
      : d.properties?.[`hs_date_entered_${MONITORING_STAGE_PENDING_BILLING}`];
    return {
      dealId: String(d.id),
      dealName: d.properties?.dealname ?? "",
      company: companyFromDealName(d.properties?.dealname ?? ""),
      license: monInfo.get(d.id)?.billedQty ?? null,
      termStart,
      termEnd: oneYearTermEnd(termStart),
      stage,
      pipeline: d.properties?.pipeline ?? MONITORING_PIPELINE_ID,
      movedToBilling: toYmd(moved) ?? toYmd(d.properties?.createdate),
      type: "monitoring" as const,
    };
  });

  // Fiberlytix is Ryan's, not billed through this renewal/net-new flow — drop it
  // from every group so it never surfaces in the Net New section (mirrors the
  // Adtran email strip).
  const notFiberlytix = (arr: NetNewDeal[]) =>
    arr.filter((d) => !/fiberlytix/i.test(d.dealName));
  return {
    newLogos: notFiberlytix(newLogos),
    standaloneExtensions: notFiberlytix(standaloneExtensions),
    monitoring: notFiberlytix(monitoring),
  };
}

// Advance a net-new / standalone-extension deal from Pending Billing to the
// Ready-for-Billing stage of whichever pipeline it lives in. Used by the
// msi-tracker "Move to Ready for Billing" button.
const READY_STAGE_BY_PIPELINE: Record<string, string> = {
  [NETNEW_PIPELINE_ID]: NETNEW_STAGE_READY,
  [MSI_PIPELINE_ID]: MSI_STAGE_READY,
  [MSI_EXTENSION_PIPELINE_ID]: EXT_STAGE_READY,
  [MONITORING_PIPELINE_ID]: MONITORING_STAGE_READY,
};
export async function moveDealToReadyForBilling(
  dealId: string,
  pipeline: string
): Promise<{ dealId: string; dealstage: string }> {
  const ready = READY_STAGE_BY_PIPELINE[pipeline];
  if (!ready) throw new Error(`No Ready-for-Billing stage known for pipeline ${pipeline}`);
  await hs("PATCH", `/crm/v3/objects/deals/${dealId}`, {
    properties: { dealstage: ready },
  });
  return { dealId, dealstage: ready };
}

export async function updateNoteBody(noteId: string, htmlBody: string) {
  return hs("PATCH", `/crm/v3/objects/notes/${noteId}`, {
    properties: { hs_note_body: htmlBody },
  });
}

export async function updateLineItem(lineItemId: string, quantity: number) {
  return hs("PATCH", `/crm/v3/objects/line_items/${lineItemId}`, {
    properties: { quantity: String(quantity) },
  });
}

// Update an MSI base line item's quantity AND re-tier it when the renewal count
// crosses into a different band. Processing a renewal deal that already had line
// items used to only bump the quantity (updateLineItem), so a tier jump — e.g.
// Clay County 1,200 → 7,200 — kept the old 1k-2.5k catalog price ($3.12) on
// 7,200 units. We only re-tier when the line's CURRENT product is one of the
// standard MSI catalog tiers and the band actually changes; a negotiated/custom
// product (not in the tier table) keeps its price and only gets the new quantity.
// MSI base lines only — NOC360 (contracted pricing) and extensions are handled
// by their own paths.
export async function updatePrimaryMsiLineItem(
  lineItem: any,
  renewalCount: number
): Promise<void> {
  const curProductId: string | null = lineItem?.properties?.hs_product_id ?? null;
  const onStandardTier = MSI_PRODUCT_TIERS.some((t) => t.id === curProductId);
  const tier = msiTierForCount(renewalCount);
  if (onStandardTier && tier && curProductId !== tier.id) {
    await hs("PATCH", `/crm/v3/objects/line_items/${lineItem.id}`, {
      properties: {
        quantity: String(renewalCount),
        hs_product_id: tier.id,
        name: tier.name,
        price: String(tier.price),
      },
    });
    return;
  }
  await updateLineItem(lineItem.id, renewalCount);
}

export async function updateDealProperties(dealId: string, properties: Record<string, string>) {
  try {
    return await hs("PATCH", `/crm/v3/objects/deals/${dealId}`, { properties });
  } catch (err: any) {
    // Portal conditional validation (added ~June 2026, after this app was built):
    // once deal_registration_partner has a value, six registration fields
    // (deal_reg_rep, deal_reg_date, registration_expiration, n7s_approved,
    // products, current_sales_stage) become required on ANY edit. Hundreds of
    // legacy renewal/extension deals carry partner=Adtran with those fields
    // empty, so any PATCH to them bounces — even one changing an unrelated
    // property like service_terminated or subscription_start_date.
    //
    // Registration data belongs only on new MSI-pipeline deals (where it's
    // filled at registration time); renewals shouldn't carry it. So on this
    // specific error, retry once with the partner value cleared, which removes
    // the conditional requirement. Lazy self-heal: legacy deals get cleaned
    // one at a time, as they're touched, with no mass backfill of fake
    // registration data.
    const msg = String(err?.message ?? "");
    const isConditionalValidation =
      msg.includes("required based on the values of other properties") ||
      (msg.includes("PROPERTY_VALIDATION") && msg.includes("deal_reg"));
    if (isConditionalValidation && !("deal_registration_partner" in properties)) {
      console.warn(
        `updateDealProperties(${dealId}): registration validation hit — retrying with deal_registration_partner cleared`
      );
      return await hs("PATCH", `/crm/v3/objects/deals/${dealId}`, {
        properties: { ...properties, deal_registration_partner: "" },
      });
    }
    throw err;
  }
}

// Returns { pipelineId, stageId } for the "Closed Won - Ready for Billing" stage.
// Searches the pipeline whose label contains pipelineNameSubstring first; if not
// found, falls back to scanning every pipeline for a "ready for billing" stage.
// Returns the set of deal stage IDs that indicate a renewal has been fully
// processed — specifically any stage whose label contains "ready for billing"
// or "invoiced" across all pipelines.
export async function getProcessedStageIds(): Promise<Set<string>> {
  // Always include the known MSI renewal stages so processed detection works
  // even if the pipeline API call fails or returns unexpected data.
  const ids = new Set<string>([MSI_STAGE_READY, MSI_STAGE_INVOICED]);
  const res = await hs("GET", "/crm/v3/pipelines/deals").catch(() => ({ results: [] }));
  const pipelines: any[] = res.results ?? [];
  for (const p of pipelines) {
    for (const s of (p.stages ?? []) as any[]) {
      const l: string = (s.label ?? "").toLowerCase();
      if (l.includes("ready for billing") || l.includes("invoiced")) {
        ids.add(String(s.id));
      }
    }
  }
  return ids;
}

export async function getClosedWonStage(pipelineNameSubstring: string): Promise<{ pipelineId: string; stageId: string } | null> {
  const res = await hs("GET", "/crm/v3/pipelines/deals");
  const pipelines: any[] = res.results ?? [];

  const isTargetStage = (label: string) => {
    const l = label.toLowerCase();
    // Must match "ready for billing" exactly — "billing" alone is too broad and
    // incorrectly matches "Pending Billing" which is an earlier pipeline stage.
    return l.includes("ready for billing");
  };
  const isFallbackClosedWon = (s: any) =>
    s.metadata?.isClosed === "true" && s.metadata?.probability === "1.0";

  // 1. Try the named pipeline first
  const named = pipelines.find((p: any) =>
    p.label?.toLowerCase().includes(pipelineNameSubstring.toLowerCase())
  );
  if (named) {
    const stages: any[] = named.stages ?? [];
    const s = stages.find((s: any) => isTargetStage(s.label ?? "")) ?? stages.find(isFallbackClosedWon);
    if (s) return { pipelineId: named.id, stageId: s.id };
  }

  // 2. Scan all pipelines for "Ready for Billing"
  for (const p of pipelines) {
    const stages: any[] = p.stages ?? [];
    const s = stages.find((s: any) => isTargetStage(s.label ?? ""));
    if (s) return { pipelineId: p.id, stageId: s.id };
  }

  // 3. Last resort: any closed-won stage in any pipeline
  for (const p of pipelines) {
    const stages: any[] = p.stages ?? [];
    const s = stages.find(isFallbackClosedWon);
    if (s) return { pipelineId: p.id, stageId: s.id };
  }

  return null;
}

// Return the first open (non-billing, non-closed) stage ID in the renewal pipeline.
// Used by the unprocess route to roll a renewal deal back out of "Ready for Billing".
export async function getFirstOpenStageId(pipelineNameSubstring: string): Promise<string | null> {
  const res = await hs("GET", "/crm/v3/pipelines/deals").catch(() => ({ results: [] }));
  const pipelines: any[] = res.results ?? [];

  const isClosedOrBilling = (s: any) => {
    const l = (s.label ?? "").toLowerCase();
    return (
      l.includes("billing") || l.includes("invoiced") ||
      s.metadata?.isClosed === "true"
    );
  };

  // Prefer the named pipeline, fall back to any pipeline
  const named = pipelines.find((p: any) =>
    p.label?.toLowerCase().includes(pipelineNameSubstring.toLowerCase())
  );
  const pipeline = named ?? pipelines[0];
  if (!pipeline) return null;

  const stages: any[] = [...(pipeline.stages ?? [])].sort(
    (a: any, b: any) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0)
  );
  const open = stages.find((s) => !isClosedOrBilling(s));
  return open?.id ?? null;
}

export async function createMsiRenewalDeal(
  name: string,
  subscriptionStartDate: string,
  ownerId: string,
  pipelineId?: string,
  stageId?: string,
  extraProperties?: Record<string, string>
) {
  const properties: Record<string, string> = {
    dealname: name,
    hubspot_owner_id: ownerId,
    subscription_start_date: new Date(subscriptionStartDate + "T00:00:00.000Z").getTime().toString(),
    ...extraProperties,
  };
  if (pipelineId) properties.pipeline = pipelineId;
  if (stageId) properties.dealstage = stageId;

  // Resilience: HubSpot rejects the whole create if any ONE property no longer
  // exists in the portal schema (e.g. subscription_term was deleted). Rather
  // than hard-fail the renewal, strip the offending property/properties named
  // in the error and retry — core fields (dealname, dates, stage) are never
  // the culprit, so the deal still lands correctly.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await hs("POST", "/crm/v3/objects/deals", { properties });
    } catch (e: any) {
      const names: string[] = Array.from(
        String(e?.message ?? "").matchAll(/Property\s+\\?"([a-z0-9_]+)\\?"\s+does not exist/gi)
      ).map((m) => m[1]);
      const toStrip = names.filter((n) => n in properties);
      if (!toStrip.length) throw e;
      for (const n of toStrip) delete properties[n];
      console.warn(`createMsiRenewalDeal: dropped non-existent propert${toStrip.length === 1 ? "y" : "ies"} ${toStrip.join(", ")} and retrying`);
    }
  }
  // Final attempt (lets the real error surface if it still fails)
  return hs("POST", "/crm/v3/objects/deals", { properties });
}

// Fetch select custom fields from a deal (for copying to the renewal deal)
const COPYABLE_DEAL_FIELDS = [
  "channel_rep",
  "channel_partner",
  "lead_source",
  "type_of_billing",
  // "subscription_term" removed 2026-10: property deleted from the portal
  // (createMsiRenewalDeal now also self-heals if another field is removed).
  "of_subs_license_",
  "deal_currency_code",
] as const;

export async function getDealCustomFields(
  dealId: string
): Promise<Partial<Record<(typeof COPYABLE_DEAL_FIELDS)[number], string>>> {
  const res = await hs(
    "GET",
    `/crm/v3/objects/deals/${dealId}?properties=${COPYABLE_DEAL_FIELDS.join(",")}`
  );
  const raw = res.properties ?? {};
  const out: Record<string, string> = {};
  for (const f of COPYABLE_DEAL_FIELDS) {
    if (raw[f] != null && raw[f] !== "") out[f] = String(raw[f]);
  }
  return out;
}

// Returns the first company ID associated with a deal, or null.
export async function getDealCompanyId(dealId: string): Promise<string | null> {
  const assoc = await hs(
    "GET",
    `/crm/v4/objects/deals/${dealId}/associations/companies`
  ).catch(() => ({ results: [] }));
  const first = (assoc.results ?? [])[0];
  return first ? String(first.toObjectId) : null;
}

// Associate a deal with a company (default association).
export async function associateDealWithCompany(
  dealId: string,
  companyId: string
): Promise<void> {
  await associate("deals", dealId, "companies", companyId);
}

// Company lookup by name. Returns null (never creates) when no match —
// NOC360 renewal deals use this since they have no current deal to inherit
// an association from.
//
// Exact match first; CSA instance names are often abbreviations of the
// HubSpot company name ("Meeker Coop" vs "Meeker Cooperative Light & Power
// Association"), so fall back to a token search and accept the result only
// if exactly ONE candidate fuzzy-matches — an ambiguous match risks
// associating the wrong company, which is worse than no association.
export async function findCompanyIdByName(name: string): Promise<string | null> {
  const exact = await hs("POST", "/crm/v3/objects/companies/search", {
    filterGroups: [
      { filters: [{ propertyName: "name", operator: "EQ", value: name }] },
    ],
    properties: ["name"],
    limit: 1,
  }).catch(() => ({ results: [] }));
  if (exact.results?.length) return String(exact.results[0].id);

  const tokens = name.trim().split(/\s+/).filter((t) => t.length > 1);
  const significant = tokens.filter((t) => !GENERIC_TELECOM_TOKENS.has(t.toLowerCase()));
  const pool = significant.length > 0 ? significant : tokens;
  const mainToken = pool.reduce((a, b) => (a.length >= b.length ? a : b), pool[0] ?? name);
  const res = await hs("POST", "/crm/v3/objects/companies/search", {
    filterGroups: [
      { filters: [{ propertyName: "name", operator: "CONTAINS_TOKEN", value: mainToken }] },
    ],
    properties: ["name"],
    limit: 20,
  }).catch(() => ({ results: [] }));
  const norm = (s: string) => s.toLowerCase().replace(/[\s\-_.,&()'"]/g, "");
  const target = norm(name);
  const matches = (res.results ?? []).filter((r: any) => {
    const cand = norm(r.properties?.name ?? "");
    return cand.length > 0 && (cand.includes(target) || target.includes(cand));
  });
  return matches.length === 1 ? String(matches[0].id) : null;
}

// Looser company lookup for external systems' legal names (Zuora bills
// "TOTAH TELEPHONE CO" where HubSpot has "Totah Communications", and
// "LA MOTTE TELEPHONE COMPANY" where HubSpot has "LaMotte Telephone").
// Tries the strict lookup first, then distinctive leading tokens and their
// collapsed form ("LA MOTTE" → "LAMOTTE"), accepting a candidate only when
// exactly one distinct company's name starts with the token.
export async function findCompanyIdLoose(name: string): Promise<string | null> {
  const strict = await findCompanyIdByName(name);
  if (strict) return strict;

  const norm = (s: string) => s.toLowerCase().replace(/[\s\-_.,&()'"]/g, "");
  const words = name
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 1 && !GENERIC_TELECOM_TOKENS.has(w.toLowerCase()));
  const tries = Array.from(
    new Set([words[0], words.slice(0, 2).join("")].filter((t) => t && t.length > 2))
  );
  for (const t of tries) {
    const res = await hs("POST", "/crm/v3/objects/companies/search", {
      filterGroups: [
        { filters: [{ propertyName: "name", operator: "CONTAINS_TOKEN", value: t }] },
      ],
      properties: ["name"],
      limit: 5,
    }).catch(() => ({ results: [] }));
    const hits = (res.results ?? []).filter((r: any) =>
      norm(r.properties?.name ?? "").startsWith(norm(t))
    );
    const distinct = new Set(hits.map((r: any) => String(r.id)));
    if (distinct.size === 1) return String(hits[0].id);
  }
  return null;
}

export async function createLineItem(
  dealId: string,
  name: string,
  quantity: number,
  unitPrice: string | null,
  description: string | null,
  productId: string | null,
  recurringBillingFrequency?: string | null
) {
  const properties: Record<string, string> = {
    name,
    quantity: String(quantity),
  };
  if (unitPrice) properties.price = unitPrice;
  if (description) properties.description = description;
  if (productId) properties.hs_product_id = productId;
  if (recurringBillingFrequency) properties.recurringbillingfrequency = recurringBillingFrequency;
  const item = await hs("POST", "/crm/v3/objects/line_items", { properties });
  await associate("line_items", item.id, "deals", dealId);
  return item;
}

// Maps renewal circuit count to the correct MSI product catalog ID + standardized name.
// Tiers match the HubSpot product library naming convention: MSI (xk-yk).
export const MSI_PRODUCT_TIERS: { max: number; id: string; name: string; price: number }[] = [
  { max: 2_500,     id: "1618654015", name: "MSI (1k-2.5k)",   price: 3.12 },
  { max: 5_000,     id: "1618656776", name: "MSI (2.5k-5k)",   price: 1.87 },
  { max: 10_000,    id: "1618656777", name: "MSI (5k-10k)",    price: 1.62 },
  { max: 50_000,    id: "1618654016", name: "MSI (10k-50k)",   price: 1.37 },
  { max: 100_000,   id: "2086570789", name: "MSI (50k-100k)",  price: 1.09 },
  { max: 500_000,   id: "2086400308", name: "MSI (100k-500k)", price: 0.94 },
  { max: 800_000,   id: "2086400312", name: "MSI (500k-800k)", price: 0.87 },
  { max: 2_000_000, id: "2086570803", name: "MSI (800k-2M)",   price: 0.81 },
  { max: 4_000_000, id: "2086400317", name: "MSI (2M-4M)",     price: 0.72 },
];

// A count sitting exactly on a tier boundary (2,500 / 5,000 / 10,000 / …)
// belongs to the HIGHER tier — e.g. 5,000 is the 5k-10k tier, not 2.5k-5k.
// `<=` matched the lower tier first, so Carthage at 5,000 got the 2.5k-5k product
// ($1.87) instead of 5k-10k ($1.62). Match `< max`; the top tier is the catch-all
// for anything at or above the final boundary.
export function msiTierForCount(renewalCount: number) {
  return (
    MSI_PRODUCT_TIERS.find((t) => renewalCount < t.max) ??
    MSI_PRODUCT_TIERS[MSI_PRODUCT_TIERS.length - 1]
  );
}

function getMsiProductId(renewalCount: number): string | null {
  return msiTierForCount(renewalCount)?.id ?? null;
}

function getMsiProductName(renewalCount: number): string {
  return msiTierForCount(renewalCount)?.name ?? "MSI License";
}

// Clone all line items from sourceDealId to targetDealId.
// The first (primary) line item always uses the matching catalog product so
// HubSpot auto-populates the amount; add-on items are copied as-is.
// If the source deal has no line items, a fresh catalog-tiered primary item
// is created so the renewal deal is never left empty.
export async function cloneLineItemsToDeal(
  sourceDealId: string,
  targetDealId: string,
  renewalCount: number
): Promise<void> {
  const items = await getDealLineItems(sourceDealId).catch(() => []);

  if (!items.length) {
    // Source deal has no line items — create a fresh catalog-tiered primary item
    // rather than leaving the renewal deal empty.
    const productId = getMsiProductId(renewalCount);
    const productName = getMsiProductName(renewalCount);
    await createLineItem(targetDealId, productName, renewalCount, null, null, productId, "annually");
    return;
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (i === 0) {
      // Primary MSI line item — use the catalog product (no custom price) so
      // HubSpot pulls the list price and amount auto-populates.
      // Use the standardized tier name (e.g. "MSI (10k-50k)") rather than the
      // catalog's default name or whatever the source deal had.
      const productId = getMsiProductId(renewalCount);
      const productName = getMsiProductName(renewalCount);
      await createLineItem(
        targetDealId,
        productName,
        renewalCount,
        null, // let catalog populate price/amount
        null,
        productId,
        item.properties?.recurringbillingfrequency ?? "annually"
      );
    } else {
      // Add-on line items — clone structure but use the same renewalCount so every
      // line item on the renewal deal reflects the correct circuit count (max of
      // order-form license and CSA rounded circuits).
      await createLineItem(
        targetDealId,
        item.properties?.name ?? "MSI Add-on",
        renewalCount,
        item.properties?.price ?? null,
        null,
        item.properties?.hs_product_id ?? null,
        item.properties?.recurringbillingfrequency ?? null
      );
    }
  }
}

// Extract the human-readable extension type from a deal name.
// e.g. "Eastex (MSI - Extension POM Prorated)"      → "POM"
//      "Eastex (MSI Extension - Fiber Clarity Prorated)" → "Fiber Clarity"
function extractExtensionName(dealName: string): string {
  // Standard format: "Company (MSI - Extension POM Prorated)" → "POM"
  const extMatch = dealName.match(/Extension\s*[-–]?\s*([^)]+)/i);
  if (extMatch) return extMatch[1].replace(/\s*prorated\s*$/i, "").trim();
  // Non-standard format: "Company (MSI - POM)" or "Company (MSI - Clarity)" → "POM" / "Clarity"
  // Some companies have extension deals named without the "Extension" keyword.
  const msiMatch = dealName.match(/\(MSI\s*[-–]\s*([^)]+)\)/i);
  if (msiMatch) return msiMatch[1].replace(/\s*prorated\s*$/i, "").trim();
  // Extensions-pipeline deals without MSI naming: "Company (Fiber Clarity)" → "Fiber Clarity"
  const paren = dealName.match(/\(([^)]+)\)\s*$/);
  if (paren) return paren[1].replace(/\s*prorated\s*$/i, "").trim();
  return dealName.trim();
}

// Weekly safety net: verify recently created renewal deals carry a line item
// for every active extension deal their company has, and no duplicates.
// Returns discrepancies only — an empty array means all clear.
export async function auditRenewalExtensions(
  sinceDays = 14
): Promise<{ dealId: string; dealName: string; problem: string }[]> {
  const cutoff = Date.now() - sinceDays * 86_400_000;
  const recent = await searchDeals(
    [
      { propertyName: "pipeline", operator: "EQ", value: MSI_PIPELINE_ID },
      { propertyName: "createdate", operator: "GTE", value: String(cutoff) },
    ],
    ["dealname", "createdate"],
    100
  ).catch(() => []);
  // Yearly MSI renewals only — NOC360 yearly deals intentionally do not merge
  // extension items (those bill on their own deals).
  const renewals = recent.filter(
    (d: any) =>
      /\(MSI\s*[-–]?\s*Year\s+\d+\)/i.test(d.properties?.dealname ?? "") &&
      !/NOC360 Renewal/i.test(d.properties?.dealname ?? "")
  );
  if (!renewals.length) return [];

  const problems: { dealId: string; dealName: string; problem: string }[] = [];
  for (const deal of renewals) {
    const name: string = deal.properties?.dealname ?? "";
    const parenIdx = name.indexOf(" (MSI");
    const company = parenIdx > 0 ? name.slice(0, parenIdx).trim() : name.trim();
    const [extDeals, items] = await Promise.all([
      getExtensionDealsForCompany(company).catch(() => []),
      getDealLineItems(String(deal.id)).catch(() => []),
    ]);
    const itemNames = items.map((i: any) => (i.properties?.name ?? "").trim());
    const dupes = Array.from(new Set(itemNames.filter((n) => n && itemNames.filter((x) => x === n).length > 1)));
    if (dupes.length) {
      problems.push({ dealId: String(deal.id), dealName: name, problem: `duplicate line items: ${dupes.join(", ")}` });
    }
    const hasExtItem = itemNames.some((n) => /extension|pom|fom|clarity|outage|gis/i.test(n));
    if (extDeals.length && !hasExtItem) {
      problems.push({
        dealId: String(deal.id),
        dealName: name,
        problem: `no extension line item despite active extension deal(s): ${extDeals.map((e) => e.extensionName).join(", ")}`,
      });
    }
  }
  return problems;
}

// Look up ALL active (non-terminated, non-closed-lost) extension deals for a company
// and return each deal's ID + display name + line items so the process route can
// copy them to the renewal deal. A company can have multiple extension deals (e.g. POM + FOM).
export async function getExtensionDealsForCompany(
  company: string
): Promise<{ id: string; extensionName: string; lineItems: any[] }[]> {
  const [byNameDeals, byPipelineDeals, pipelineRes] = await Promise.all([
    searchDeals(
      [
        { propertyName: "dealname", operator: "CONTAINS_TOKEN", value: "MSI" },
        { propertyName: "dealname", operator: "CONTAINS_TOKEN", value: "Extension" },
      ],
      ["dealname", "service_terminated", "dealstage"],
      200
    ).catch(() => []),
    searchDeals(
      [
        // Pipeline membership alone qualifies — requiring "MSI" in the name
        // dropped deals like "Buckeye Broadband (Fiber Clarity)" and cost a
        // $29k/yr line item on a processed renewal.
        { propertyName: "pipeline", operator: "EQ", value: MSI_EXTENSION_PIPELINE_ID },
      ],
      ["dealname", "service_terminated", "dealstage", "pipeline"],
      200
    ).catch(() => []),
    hs("GET", "/crm/v3/pipelines/deals").catch(() => ({ results: [] })),
  ]);
  const seenIds2 = new Set<string>();
  const deals: any[] = [];
  for (const d of [...byNameDeals, ...byPipelineDeals]) {
    if (!seenIds2.has(d.id)) { seenIds2.add(d.id); deals.push(d); }
  }

  const closedLostIds = new Set<string>();
  for (const p of (pipelineRes.results ?? [])) {
    for (const s of (p.stages ?? []) as any[]) {
      if (
        s.metadata?.isClosed === "true" &&
        (s.metadata?.probability === "0.0" || s.metadata?.probability === "0")
      ) {
        closedLostIds.add(String(s.id));
      }
    }
  }

  const needle = company.toLowerCase();
  // Deal names may carry a legacy alias in a trailing parenthetical —
  // "Relyant Communications (Wilkes Telephone & Electric Company)" — while
  // extension deals use the base name alone. Match either form.
  const needleBase = needle.replace(/\s*\([^)]*\)\s*$/, "").trim();
  const matched: { id: string; extensionName: string; lineItems: any[] }[] = [];

  for (const deal of deals) {
    if (deal.properties?.service_terminated) continue;
    if (deal.properties?.dealstage && closedLostIds.has(deal.properties.dealstage)) continue;
    const name: string = deal.properties?.dealname ?? "";
    // Accept deals from the Extensions pipeline regardless of whether "Extension"
    // appears in the name (e.g. "Cleveland Utilities (MSI - POM)")
    const inExtPipeline = deal.properties?.pipeline === MSI_EXTENSION_PIPELINE_ID;
    if (!inExtPipeline && !/extension/i.test(name)) continue;
    let idx = name.indexOf(" (MSI");
    if (idx <= 0 && inExtPipeline) idx = name.indexOf(" (");
    if (idx <= 0) continue;
    const extCompany = name.slice(0, idx).trim().toLowerCase();
    if (extCompany !== needle && extCompany !== needleBase) continue;
    const lineItems = await getDealLineItems(deal.id).catch(() => []);
    matched.push({ id: deal.id, extensionName: extractExtensionName(name), lineItems });
  }

  return matched;
}

/** @deprecated Use getExtensionDealsForCompany (returns all matches) */
export async function getExtensionDealForCompany(
  company: string
): Promise<{ id: string; lineItems: any[] } | null> {
  const all = await getExtensionDealsForCompany(company);
  return all[0] ?? null;
}

// For auto-renew deals: write an italic "MSI Year N - X,XXX" entry into the M1 note.
// • If the year already appears italic  → no-op.
// • If it appears non-italic            → wrap the existing line in <em>.
// • If it's absent                      → insert as <li> after the last bullet, or append <p>.
export async function appendAutoRenewalEntry(
  noteId: string,
  rawHtml: string,
  nextMsiYear: number,
  renewalCount: number
): Promise<void> {
  // Decode HTML entities so dash-matching regexes work regardless of how the note was typed.
  const html = rawHtml
    .replace(/&ndash;/gi, "–")
    .replace(/&mdash;/gi, "—")
    .replace(/&minus;/gi, "−")
    .replace(/&#8211;/gi, "–")
    .replace(/&#8212;/gi, "—")
    .replace(/&#x2013;/gi, "–")
    .replace(/&#x2014;/gi, "—")
    .replace(/&nbsp;/gi, " ");

  const formatted = new Intl.NumberFormat("en-US").format(renewalCount);

  // Is this year BEYOND the M1's contracted term? M1 notes state "N Year M1
  // Order Form" and often pre-list the option year beyond the term (e.g. a
  // "3 Year" M1 listing Years 6-9: 6-8 are contracted, 9 is auto-renew).
  // Contracted years = first listed year .. first + N - 1; anything later is
  // an auto-renewal and its entry carries the "(Auto-renew)" marker whether
  // it's appended fresh or italicized in place.
  const termM = html.match(/(\d+)\s*[- ]?\s*Year\s+M1/i);
  const listedYears = Array.from(html.matchAll(/Year\s+(\d+)\s*[-–—−]/gi)).map((m) =>
    parseInt(m[1], 10)
  );
  const firstYear = listedYears.length ? Math.min(...listedYears) : null;
  const isBeyondTerm =
    termM && firstYear !== null
      ? nextMsiYear > firstYear + parseInt(termM[1], 10) - 1
      : false;
  const AUTO = " (Auto-renew)";

  // Helper: given the text after "Year N - ", rewrite it so the amount actually
  // billed leads and the contracted order-form quantity sits in parentheses
  // after it. Cases:
  //   "(41,500)"        → "45,350 (41,500)"   paren-only
  //   "14,000"          → "15,000 (14,000)"   plain figure was the contracted one
  //   "14,000 (13,500)" → "15,000 (13,500)"   lead refreshed, contracted kept
  //   "15,000 (14,000)" → unchanged           already billing this amount
  // Non-numeric leads (e.g. "Current Sub Count (13,455)") are left alone —
  // there's no contracted number to preserve. Beyond-term entries get the
  // "(Auto-renew)" marker if missing.
  const digits = (v: string) => v.replace(/,/g, "");
  function rewriteSuffix(suffix: string): string {
    let s = suffix.trim();
    const parenOnlyM = s.match(/^\((\d[\d,]*)\)(.*)$/);
    if (parenOnlyM) {
      s = `${formatted} (${parenOnlyM[1]})${parenOnlyM[2]}`;
    } else {
      // Lead number, an optional numeric parenthetical, then any trailing
      // marker such as " (Auto-renew)" — which must not be read as a quantity.
      const m = s.match(/^(\d[\d,]*)(?:\s*\((\d[\d,]*)\))?(.*)$/);
      if (m && digits(m[1]) !== digits(formatted)) {
        s = `${formatted} (${m[2] ?? m[1]})${m[3]}`;
      }
    }
    if (isBeyondTerm && !/auto[- ]?renew/i.test(s)) s += AUTO;
    return s;
  }

  // Already italic — check whether it's paren-only and needs rewriting.
  const alreadyItalicRe = new RegExp(
    `(<(?:em|i)[^>]*>)([^<]*(?:MSI\\s+)?Year\\s+${nextMsiYear}\\s*[-–—−]([^<]*))(<\\/(?:em|i)>)`,
    "i"
  );
  const italicMatch = alreadyItalicRe.exec(html);
  if (italicMatch) {
    const suffix = italicMatch[3].trim();
    const rewritten = rewriteSuffix(suffix);
    if (rewritten !== suffix) {
      const newInner = `MSI Year ${nextMsiYear} - ${rewritten}`;
      await updateNoteBody(noteId, html.replace(alreadyItalicRe,
        (_, open, _inner, _suffix, close) => `${open}${newInner}${close}`
      ));
    }
    return; // already italic (correct or just fixed above)
  }

  // Non-italic entry exists — italicize, rewriting paren-only content
  const existingEntry = new RegExp(
    `(>)([ \\t]*(?:MSI\\s+)?Year\\s+${nextMsiYear}\\s*[-–—−])([^<]*)(<)`,
    "gi"
  );
  if (existingEntry.test(html)) {
    const updated = html.replace(
      existingEntry,
      (_, open, prefix, rest, close) => {
        const newSuffix = rewriteSuffix(rest);
        return `${open}<em>${prefix.trim()} ${newSuffix}</em>${close}`;
      }
    );
    await updateNoteBody(noteId, updated);
    return;
  }

  // No entry for this year — insert into the FIRST <ul> block (the order-form
  // list), just before its closing </ul>.  Notes can have multiple lists
  // (e.g. "Order Form" + "Extensions") so we target only the first one.
  // Fall back to appending a plain <p> if no list is found.
  // A year absent from the note is an auto-renewal unless the term parse
  // proves it's still within the contracted years.
  const appendSuffix = isBeyondTerm || !termM ? AUTO : "";
  const newEntry = `<em>MSI Year ${nextMsiYear} - ${formatted}${appendSuffix}</em>`;
  const firstUlOpen = html.indexOf("<ul");
  if (firstUlOpen !== -1) {
    const firstUlClose = html.indexOf("</ul>", firstUlOpen);
    if (firstUlClose !== -1) {
      // Match the bullet style already used in the note (with inner <p>) so the
      // new entry renders consistently with the existing year entries.
      const newLi = `<li><p style="margin:0;">${newEntry}</p></li>`;
      await updateNoteBody(
        noteId,
        html.slice(0, firstUlClose) + newLi + html.slice(firstUlClose)
      );
      return;
    }
  }
  await updateNoteBody(noteId, html.trimEnd() + `\n<p>${newEntry}</p>`);
}

// Sum all line items on a deal and write the annual MRR (total / 12) to `amount`.
// Uses the catalog price when available; falls back to the stored price property.
// NOC360 catalog tiers (monthly per-sub pricing) — same convention as
// MSI_PRODUCT_TIERS. Used for NOC360 yearly renewal deals, matching how the
// original "(NOC360)" contract deals are modeled: tiered product, qty = subs,
// monthly price, line amount = monthly value.
const NOC360_PRODUCT_TIERS: { max: number; id: string; name: string; price: string }[] = [
  { max: 2_500,     id: "746163125",   name: "NOC360 (0-2.5k Subs)",     price: "0.40" },
  { max: 5_000,     id: "746163126",   name: "NOC360 (2.5k-5k Subs)",    price: "0.24" },
  { max: 10_000,    id: "746167808",   name: "NOC360 (5k-10k Subs)",     price: "0.21" },
  { max: 50_000,    id: "746163212",   name: "NOC360 (10k-50k Subs)",    price: "0.18" },
  { max: 100_000,   id: "795236373",   name: "NOC360 (50k-100k Subs)",   price: "0.14" },
  { max: 500_000,   id: "21236027557", name: "NOC360 (100k-500k Subs)",  price: "0.12" },
  { max: 800_000,   id: "23134647602", name: "NOC360 (500k-800k Subs)",  price: "0.11" },
  { max: 2_000_000, id: "23137496474", name: "NOC360 (800k-2M Subs)",    price: "0.10" },
  { max: 4_000_000, id: "23134647605", name: "NOC360 (2M-4M Subs)",      price: "0.09" },
];

export function noc360ProductForCount(count: number) {
  // Boundary counts belong to the higher tier (same rule as MSI) — match `< max`.
  return NOC360_PRODUCT_TIERS.find((t) => count < t.max) ?? NOC360_PRODUCT_TIERS[NOC360_PRODUCT_TIERS.length - 1];
}

// Contracted NOC360 per-sub rate from the company's original "(NOC360)"
// contract deal. Business rule: pricing is NOT adjusted on renewal — the
// yearly renewal deal keeps the contracted rate; the catalog price is only
// a fallback when no contract deal can be found.
export async function getNoc360ContractPrice(companyId: string): Promise<string | null> {
  const assoc = await hs(
    "GET",
    `/crm/v4/objects/companies/${companyId}/associations/deals`
  ).catch(() => ({ results: [] }));
  const ids = (assoc.results ?? []).map((r: any) => String(r.toObjectId));
  const deals = await batchRead("deals", ids, ["dealname"]).catch(() => []);
  const contract = deals.find((d: any) =>
    /\(NOC360\)\s*$/.test(d.properties?.dealname ?? "")
  );
  if (!contract) return null;
  const items = await getDealLineItems(String(contract.id));
  const price = items[0]?.properties?.price;
  return price ? String(price) : null;
}

export async function updateDealMrr(dealId: string): Promise<void> {
  const items = await getDealLineItems(dealId).catch(() => []);
  let totalMrr = 0;
  for (const item of items) {
    const price = parseFloat(item.properties?.price ?? "0");
    const qty = parseInt(item.properties?.quantity ?? "1", 10);
    // Prefer the line item's own amount (catalog products auto-populate this
    // immediately); fall back to price × qty for manually-priced items.
    const lineAmount = parseFloat(item.properties?.amount ?? "0");
    const contribution = lineAmount > 0 ? lineAmount : price * qty;
    if (contribution <= 0) continue;
    // Monthly-billed items (NOC360 convention) already ARE monthly value;
    // annual items (MSI convention) contribute a twelfth.
    const freq = (item.properties?.recurringbillingfrequency ?? "").toLowerCase();
    totalMrr += freq === "monthly" ? contribution : contribution / 12;
  }
  if (totalMrr > 0) {
    await updateDealProperties(dealId, { amount: totalMrr.toFixed(2) });
  }
}

// The company's M1 order-form note, if any (newest matching note wins).
export async function getCompanyM1Note(
  companyId: string
): Promise<{ id: string; html: string } | null> {
  const assoc = await hs(
    "GET",
    `/crm/v4/objects/companies/${companyId}/associations/notes`
  ).catch(() => ({ results: [] }));
  const ids = Array.from(
    new Set((assoc.results ?? []).map((r: any) => String(r.toObjectId)))
  ) as string[];
  const notes = await batchRead("notes", ids, ["hs_note_body", "hs_timestamp"]).catch(() => []);
  const m1 = notes
    .filter((n: any) => /M1\s*(Order|Term)/i.test(n.properties?.hs_note_body ?? ""))
    .sort(
      (a: any, b: any) =>
        new Date(b.properties?.hs_timestamp ?? 0).getTime() -
        new Date(a.properties?.hs_timestamp ?? 0).getTime()
    )[0];
  return m1 ? { id: String(m1.id), html: m1.properties.hs_note_body } : null;
}

// Associate a note with a deal (e.g. link the M1 Order Form note to the renewal deal).
export async function associateNoteWithDeal(
  noteId: string,
  dealId: string
): Promise<void> {
  await associate("notes", noteId, "deals", dealId);
}
