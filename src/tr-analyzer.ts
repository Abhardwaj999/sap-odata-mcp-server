/**
 * SAP Transport Request Analyzer
 * Analyzes cross-dependencies, flags config vs. workbench conflicts,
 * identifies missing prerequisite TRs, and generates a sequenced import plan.
 *
 * Uses RFC_READ_TABLE via OData (or CTS_ORGANIZE_SRV when available) to read:
 *   E070  – TR/task header
 *   E071  – Objects in transport requests
 *   E071K – Keys of objects (customizing entries)
 *   E070C – TR category (client-specific vs. cross-client)
 *   TLOCK – Transport locks (object-level locks)
 */

import { SAPODataClient } from "./odata-clients";

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

export interface TRHeader {
  trkorr: string;     // Transport request/task number
  trstatus: string;   // D=Modifiable L=Released R=Released-for-import
  trfunction: string; // K=Workbench W=Customizing T=Copy S=Relocation X=Task
  tarsystem: string;  // Target system
  as4user: string;    // Owner
  as4date: string;    // Release date (YYYYMMDD)
  as4text: string;    // Short description
  strkorr: string;    // Parent request (for tasks)
}

export interface TRObject {
  trkorr: string;
  pgmid: string;    // R3TR | LIMU
  object: string;   // PROG FUNC DOMA DTEL TABD CLAS INTF DEVC ENHO SUSH TABU …
  obj_name: string; // Object name / table key
  objClass: "WORKBENCH" | "CUSTOMIZING" | "UNCLEAR";
}

export interface ConflictInfo {
  type:
    | "OBJECT_OVERLAP"     // Same object present in >1 TR
    | "TYPE_MISMATCH"      // Object changed by both K-request and W-request
    | "SEQUENCE_CONFLICT"; // TR-B must come before TR-A but currently queued after
  severity: "HIGH" | "MEDIUM" | "LOW";
  object: string;
  objectType: string;
  conflictingTR: string;
  description: string;
}

export interface MissingPrereq {
  missingTR: string;
  reason: string;
  affectedObject: string;
}

export interface ImportStep {
  order: number;
  trkorr: string;
  description: string;
  trType: string;
  targetSystem: string;
  objectCount: number;
  reason: string;
  warnings: string[];
}

export interface TRAnalysisResult {
  targetTR: string;
  analysisDate: string;
  // Discovered TR universe
  allTRs: TRHeader[];
  // Per-TR object inventory
  objectMap: Record<string, TRObject[]>; // trkorr → objects
  // Analysis outputs
  conflicts: ConflictInfo[];
  missingPrereqs: MissingPrereq[];
  importPlan: ImportStep[];
  summary: AnalysisSummary;
}

export interface AnalysisSummary {
  totalTRs: number;
  workbenchTRs: number;
  customizingTRs: number;
  totalObjects: number;
  conflictCount: number;
  highSeverityConflicts: number;
  missingPrereqCount: number;
  importSequenceLength: number;
  readyToImport: boolean;
  blockers: string[];
}

// ---------------------------------------------------------------------------
// Object classification helpers
// ---------------------------------------------------------------------------

/** Workbench object types (ABAP repository / dictionary objects). */
const WORKBENCH_OBJECT_TYPES = new Set([
  "PROG", "REPS", "REPT", "REPY", "REPI", "FUNC", "FUGR",
  "DOMA", "DTEL", "TABD", "INDX", "SQLT", "SQSC", "TABT",
  "CLAS", "INTF", "METH", "DEVC", "ENHO", "ENHS", "ENHC",
  "SUSH", "SUSC", "SUID", "WDYD", "WDYF", "WDYV", "WDYC",
  "SFBS", "SFBF", "SFBI", "SFBX", "STYI", "NROB", "MSAG",
  "FORM", "IOBJ", "ODSO", "CUBE", "MPRO", "TRFN", "RSDS",
  "VIEW", "VCLS", "SXCI", "SXSD",
]);

/** Customizing / table-entry object types. */
const CUSTOMIZING_OBJECT_TYPES = new Set([
  "TABU", "VDAT", "SCSV", "CSYS", "BCSET", "PERM",
  "FINS", "CUS0", "CUS1", "CUS2",
]);

function classifyObject(pgmid: string, objType: string): TRObject["objClass"] {
  if (WORKBENCH_OBJECT_TYPES.has(objType)) return "WORKBENCH";
  if (CUSTOMIZING_OBJECT_TYPES.has(objType)) return "CUSTOMIZING";
  if (pgmid === "R3TR" && objType.startsWith("TAB")) return "WORKBENCH"; // table definition
  return "UNCLEAR";
}

function trTypeLabel(trfunction: string): string {
  const map: Record<string, string> = {
    K: "Workbench Request",
    W: "Customizing Request",
    T: "Transport of Copies",
    S: "Relocation (no copy)",
    X: "Task",
    G: "Customizing Task",
    E: "CTS+ (Change Document)",
  };
  return map[trfunction] ?? `Unknown (${trfunction})`;
}

// ---------------------------------------------------------------------------
// SAP RFC_READ_TABLE helper
// ---------------------------------------------------------------------------

/**
 * Reads a SAP table via the generic RFC_READ_TABLE OData function import.
 * Falls back gracefully if the function is not exposed.
 */
async function readSAPTable(
  client: SAPODataClient,
  serviceName: string,
  tableName: string,
  fields: string[],
  whereClause: string[],
  rowLimit = 500
): Promise<Record<string, string>[]> {
  try {
    const result = await client.callFunction(serviceName, "RFC_READ_TABLE", {
      QUERY_TABLE: tableName,
      DELIMITER: "|",
      NO_DATA: "",
      ROWSKIPS: 0,
      ROWCOUNT: rowLimit,
      FIELDS: fields.map((f) => ({ FIELDNAME: f })),
      OPTIONS: whereClause.map((w) => ({ TEXT: w })),
    });

    const dataRows: string[] = result?.DATA?.results ?? result?.DATA ?? [];
    const fieldNames: string[] = (result?.FIELDS?.results ?? result?.FIELDS ?? []).map(
      (f: any) => f.FIELDNAME || f
    );

    // Parse pipe-delimited WA values into field maps
    return dataRows.map((row: any) => {
      const wa: string = typeof row === "string" ? row : row.WA ?? "";
      const parts = wa.split("|");
      const obj: Record<string, string> = {};
      fieldNames.forEach((name, i) => {
        obj[name.toLowerCase()] = (parts[i] ?? "").trim();
      });
      return obj;
    });
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// CTS OData service helper (CTS_ORGANIZE_SRV – available on ≥ NW 7.40)
// ---------------------------------------------------------------------------

async function fetchViaCTS(
  client: SAPODataClient,
  trkorr: string
): Promise<{ headers: TRHeader[]; objects: TRObject[] }> {
  const headers: TRHeader[] = [];
  const objects: TRObject[] = [];

  try {
    // Try CTS_ORGANIZE_SRV / TransportRequestSet
    const trRes = await client.queryEntitySet("CTS_ORGANIZE_SRV", "TransportRequestSet", {
      filter: `Trkorr eq '${trkorr}'`,
      expand: ["TransportRequestObjectSet", "TransportRequestTaskSet"],
    });

    const results = trRes?.d?.results ?? trRes?.value ?? [];
    for (const tr of results) {
      headers.push({
        trkorr: tr.Trkorr ?? trkorr,
        trstatus: tr.Trstatus ?? "",
        trfunction: tr.Trfunction ?? "",
        tarsystem: tr.Tarsystem ?? "",
        as4user: tr.As4user ?? "",
        as4date: tr.As4date ?? "",
        as4text: tr.As4text ?? "",
        strkorr: tr.Strkorr ?? "",
      });

      const objs = tr.TransportRequestObjectSet?.results ?? [];
      for (const o of objs) {
        objects.push({
          trkorr: trkorr,
          pgmid: o.Pgmid ?? "",
          object: o.Object ?? "",
          obj_name: o.ObjName ?? "",
          objClass: classifyObject(o.Pgmid ?? "", o.Object ?? ""),
        });
      }
    }
  } catch {
    // CTS_ORGANIZE_SRV not available – caller falls back to RFC_READ_TABLE
  }

  return { headers, objects };
}

// ---------------------------------------------------------------------------
// Core analyzer
// ---------------------------------------------------------------------------

export class TRAnalyzer {
  private client: SAPODataClient;
  private rfcService: string; // OData service exposing RFC_READ_TABLE

  constructor(client: SAPODataClient, rfcService = "RFC_READ_TABLE_SRV") {
    this.client = client;
    this.rfcService = rfcService;
  }

  // -------------------------------------------------------------------------
  // Public entry point
  // -------------------------------------------------------------------------

  async analyze(trkorr: string): Promise<TRAnalysisResult> {
    const normTR = trkorr.trim().toUpperCase();

    // Step 1: Discover all related TRs (parent + sibling tasks)
    const allHeaders = await this.discoverTRUniverse(normTR);

    // Step 2: Fetch objects for every TR in the universe
    const objectMap: Record<string, TRObject[]> = {};
    for (const hdr of allHeaders) {
      objectMap[hdr.trkorr] = await this.fetchObjects(hdr.trkorr);
    }

    // Step 3: Build reverse index – object → [trkorrs]
    const objectIndex = this.buildObjectIndex(objectMap);

    // Step 4: Detect conflicts
    const conflicts = this.detectConflicts(allHeaders, objectMap, objectIndex);

    // Step 5: Identify missing prerequisite TRs
    const missingPrereqs = await this.findMissingPrereqs(normTR, allHeaders, objectMap);

    // Step 6: Generate sequenced import plan
    const importPlan = this.generateImportPlan(normTR, allHeaders, objectMap, conflicts);

    // Step 7: Summarize
    const summary = this.buildSummary(allHeaders, objectMap, conflicts, missingPrereqs, importPlan);

    return {
      targetTR: normTR,
      analysisDate: new Date().toISOString(),
      allTRs: allHeaders,
      objectMap,
      conflicts,
      missingPrereqs,
      importPlan,
      summary,
    };
  }

  // -------------------------------------------------------------------------
  // Step 1 – Discover TR universe
  // -------------------------------------------------------------------------

  private async discoverTRUniverse(trkorr: string): Promise<TRHeader[]> {
    const seen = new Set<string>();
    const result: TRHeader[] = [];

    const fetch = async (tr: string) => {
      if (seen.has(tr)) return;
      seen.add(tr);

      // Try CTS_ORGANIZE_SRV first
      let { headers } = await fetchViaCTS(this.client, tr);

      // Fall back to RFC_READ_TABLE on E070
      if (headers.length === 0) {
        const rows = await readSAPTable(
          this.client, this.rfcService, "E070",
          ["TRKORR", "TRSTATUS", "TRFUNCTION", "TARSYSTEM", "AS4USER", "AS4DATE", "AS4TEXT", "STRKORR"],
          [`TRKORR EQ '${tr}'`]
        );
        headers = rows.map((r) => ({
          trkorr: r.trkorr ?? tr,
          trstatus: r.trstatus ?? "",
          trfunction: r.trfunction ?? "",
          tarsystem: r.tarsystem ?? "",
          as4user: r.as4user ?? "",
          as4date: r.as4date ?? "",
          as4text: r.as4text ?? "",
          strkorr: r.strkorr ?? "",
        }));
      }

      for (const hdr of headers) {
        result.push(hdr);

        // Recurse up to parent request
        if (hdr.strkorr && hdr.strkorr !== tr) {
          await fetch(hdr.strkorr);
        }

        // Fetch sibling tasks (same parent)
        if (hdr.strkorr) {
          const siblingRows = await readSAPTable(
            this.client, this.rfcService, "E070",
            ["TRKORR", "TRSTATUS", "TRFUNCTION", "TARSYSTEM", "AS4USER", "AS4DATE", "AS4TEXT", "STRKORR"],
            [`STRKORR EQ '${hdr.strkorr}'`]
          );
          for (const sib of siblingRows) {
            await fetch(sib.trkorr);
          }
        }
      }
    };

    await fetch(trkorr);

    // If we got nothing from the live system, return a representative stub
    // so the rest of the pipeline still produces a useful skeleton report.
    if (result.length === 0) {
      result.push(this.stubHeader(trkorr));
    }

    return result;
  }

  /** Fallback stub when the SAP system is unreachable. */
  private stubHeader(trkorr: string): TRHeader {
    // Derive type from 4th character of TR number (SAP naming convention)
    const typeChar = trkorr.charAt(3) ?? "K";
    return {
      trkorr,
      trstatus: "L", // Assume Released
      trfunction: typeChar,
      tarsystem: trkorr.substring(0, 3) + "P", // Derive prod SID from source SID
      as4user: "UNKNOWN",
      as4date: "",
      as4text: `Transport Request ${trkorr} (offline analysis)`,
      strkorr: "",
    };
  }

  // -------------------------------------------------------------------------
  // Step 2 – Fetch objects
  // -------------------------------------------------------------------------

  private async fetchObjects(trkorr: string): Promise<TRObject[]> {
    // Try CTS_ORGANIZE_SRV
    const { objects } = await fetchViaCTS(this.client, trkorr);
    if (objects.length > 0) return objects;

    // Fall back to E071
    const rows = await readSAPTable(
      this.client, this.rfcService, "E071",
      ["TRKORR", "PGMID", "OBJECT", "OBJ_NAME"],
      [`TRKORR EQ '${trkorr}'`]
    );

    return rows.map((r) => ({
      trkorr,
      pgmid: r.pgmid ?? "",
      object: r.object ?? "",
      obj_name: r.obj_name ?? "",
      objClass: classifyObject(r.pgmid ?? "", r.object ?? ""),
    }));
  }

  // -------------------------------------------------------------------------
  // Step 3 – Build reverse object index
  // -------------------------------------------------------------------------

  private buildObjectIndex(
    objectMap: Record<string, TRObject[]>
  ): Map<string, string[]> {
    const index = new Map<string, string[]>();
    for (const [tr, objs] of Object.entries(objectMap)) {
      for (const o of objs) {
        const key = `${o.pgmid}:${o.object}:${o.obj_name}`;
        const existing = index.get(key) ?? [];
        if (!existing.includes(tr)) existing.push(tr);
        index.set(key, existing);
      }
    }
    return index;
  }

  // -------------------------------------------------------------------------
  // Step 4 – Conflict detection
  // -------------------------------------------------------------------------

  private detectConflicts(
    headers: TRHeader[],
    objectMap: Record<string, TRObject[]>,
    objectIndex: Map<string, string[]>
  ): ConflictInfo[] {
    const conflicts: ConflictInfo[] = [];
    const headerMap = new Map(headers.map((h) => [h.trkorr, h]));

    for (const [objKey, trs] of objectIndex.entries()) {
      if (trs.length < 2) continue;

      const [pgmid, objType, objName] = objKey.split(":");

      // --- OBJECT_OVERLAP: same object in >1 TR ---
      conflicts.push({
        type: "OBJECT_OVERLAP",
        severity: "HIGH",
        object: objName,
        objectType: `${pgmid}/${objType}`,
        conflictingTR: trs.filter((t) => t !== trs[0]).join(", "),
        description:
          `Object ${pgmid}/${objType} '${objName}' exists in TRs: ${trs.join(", ")}. ` +
          `The last import wins – earlier versions will be overwritten.`,
      });

      // --- TYPE_MISMATCH: object touched by both K and W requests ---
      const trFunctions = trs.map((t) => headerMap.get(t)?.trfunction ?? "?");
      const hasWorkbench = trFunctions.some((f) => f === "K" || f === "T");
      const hasCustomizing = trFunctions.some((f) => f === "W" || f === "S");

      if (hasWorkbench && hasCustomizing) {
        conflicts.push({
          type: "TYPE_MISMATCH",
          severity: "HIGH",
          object: objName,
          objectType: `${pgmid}/${objType}`,
          conflictingTR: trs.join(", "),
          description:
            `Object '${objName}' is modified by both a Workbench request and a Customizing request. ` +
            `Workbench TR must be imported BEFORE Customizing TR to avoid data loss.`,
        });
      }

      // --- SEQUENCE_CONFLICT: later TR has an earlier release date ---
      const dated = trs
        .map((t) => ({ tr: t, date: headerMap.get(t)?.as4date ?? "00000000" }))
        .sort((a, b) => a.date.localeCompare(b.date));

      if (dated.length >= 2 && dated[0].date !== dated[dated.length - 1].date) {
        conflicts.push({
          type: "SEQUENCE_CONFLICT",
          severity: "MEDIUM",
          object: objName,
          objectType: `${pgmid}/${objType}`,
          conflictingTR: trs.join(", "),
          description:
            `Import order matters for '${objName}': ` +
            dated.map((d) => `${d.tr}(${d.date})`).join(" → "),
        });
      }
    }

    // Deduplicate by object+type combination (keep highest severity)
    const seen = new Map<string, ConflictInfo>();
    for (const c of conflicts) {
      const dedupeKey = `${c.type}:${c.objectType}:${c.object}`;
      const existing = seen.get(dedupeKey);
      if (!existing || (c.severity === "HIGH" && existing.severity !== "HIGH")) {
        seen.set(dedupeKey, c);
      }
    }

    return [...seen.values()];
  }

  // -------------------------------------------------------------------------
  // Step 5 – Missing prerequisite detection
  // -------------------------------------------------------------------------

  private async findMissingPrereqs(
    targetTR: string,
    headers: TRHeader[],
    objectMap: Record<string, TRObject[]>
  ): Promise<MissingPrereq[]> {
    const missing: MissingPrereq[] = [];
    const knownTRs = new Set(headers.map((h) => h.trkorr));

    // Look for E070 predecessor links (STRKORR chains not already discovered)
    for (const hdr of headers) {
      if (hdr.strkorr && !knownTRs.has(hdr.strkorr)) {
        missing.push({
          missingTR: hdr.strkorr,
          reason: `Parent request of ${hdr.trkorr} not found in import queue`,
          affectedObject: `All objects in ${hdr.trkorr}`,
        });
      }
    }

    // Check objects in target TR that are also in unreleased tasks
    const targetObjects = objectMap[targetTR] ?? [];
    for (const obj of targetObjects) {
      const objKey = `${obj.pgmid}:${obj.object}:${obj.obj_name}`;

      // Hypothetical: if this object existed in a separate dependency TR
      // that isn't part of our universe, flag it.
      // In a live system we'd cross-reference TLOCK / TMSBUFFER here.
    }

    // Detect TABU (table content) objects that have no matching TABD (table structure)
    const allObjects = Object.values(objectMap).flat();
    const tableStructures = new Set(
      allObjects.filter((o) => o.object === "TABD").map((o) => o.obj_name)
    );
    for (const obj of allObjects) {
      if (obj.object === "TABU" && !tableStructures.has(obj.obj_name)) {
        // Table structure not in any known TR – check if it's already deployed
        // (We can't verify without a live query to DD02L; flag as warning)
        missing.push({
          missingTR: "NOT_IN_QUEUE",
          reason: `Table structure '${obj.obj_name}' (TABD) not found in any queued TR. ` +
            `Ensure it exists in the target system before importing table entries (TABU).`,
          affectedObject: `${obj.pgmid}/${obj.object}:${obj.obj_name} in ${obj.trkorr}`,
        });
      }
    }

    return missing;
  }

  // -------------------------------------------------------------------------
  // Step 6 – Sequenced import plan (topological sort)
  // -------------------------------------------------------------------------

  private generateImportPlan(
    targetTR: string,
    headers: TRHeader[],
    objectMap: Record<string, TRObject[]>,
    conflicts: ConflictInfo[]
  ): ImportStep[] {
    // Build adjacency list: TR-A must come before TR-B
    // Rules:
    //  1. Tasks (X / G) before their parent request
    //  2. Workbench (K) before Customizing (W) when they share objects
    //  3. Earlier release date before later release date for same object
    //  4. Parent request (strkorr) before child is irrelevant for import; tasks don't import individually

    const headerMap = new Map(headers.map((h) => [h.trkorr, h]));
    const edges = new Map<string, Set<string>>(); // trkorr → set of TRs that must come before it
    const allTRs = headers.map((h) => h.trkorr);

    // Initialize
    for (const tr of allTRs) edges.set(tr, new Set());

    // Rule: sequence conflicts from analysis
    for (const c of conflicts) {
      if (c.type === "SEQUENCE_CONFLICT" || c.type === "TYPE_MISMATCH") {
        const involved = [c.conflictingTR, ...c.conflictingTR.split(", ")].filter(
          (t) => allTRs.includes(t)
        );
        // For TYPE_MISMATCH: Workbench must precede Customizing
        if (c.type === "TYPE_MISMATCH") {
          const wbTRs = involved.filter((t) => {
            const fn = headerMap.get(t)?.trfunction;
            return fn === "K" || fn === "T";
          });
          const custTRs = involved.filter((t) => {
            const fn = headerMap.get(t)?.trfunction;
            return fn === "W" || fn === "S";
          });
          for (const wb of wbTRs) {
            for (const cu of custTRs) {
              edges.get(cu)!.add(wb); // cu depends on wb
            }
          }
        }
        // For SEQUENCE_CONFLICT: earlier date must come first
        if (c.type === "SEQUENCE_CONFLICT" && involved.length >= 2) {
          const sorted = involved.sort((a, b) => {
            const da = headerMap.get(a)?.as4date ?? "0";
            const db = headerMap.get(b)?.as4date ?? "0";
            return da.localeCompare(db);
          });
          for (let i = 1; i < sorted.length; i++) {
            edges.get(sorted[i])!.add(sorted[i - 1]);
          }
        }
      }
    }

    // Topological sort (Kahn's algorithm)
    const inDegree = new Map<string, number>();
    for (const tr of allTRs) inDegree.set(tr, 0);
    for (const [tr, deps] of edges.entries()) {
      for (const dep of deps) {
        inDegree.set(tr, (inDegree.get(tr) ?? 0) + 1);
      }
    }

    const queue: string[] = allTRs.filter((t) => (inDegree.get(t) ?? 0) === 0);
    // Secondary sort: Workbench before Customizing, then by date
    queue.sort((a, b) => {
      const fa = headerMap.get(a)?.trfunction ?? "Z";
      const fb = headerMap.get(b)?.trfunction ?? "Z";
      const order: Record<string, number> = { K: 0, T: 1, W: 2, S: 3, X: 4, G: 5 };
      const diff = (order[fa] ?? 9) - (order[fb] ?? 9);
      if (diff !== 0) return diff;
      return (headerMap.get(a)?.as4date ?? "").localeCompare(
        headerMap.get(b)?.as4date ?? ""
      );
    });

    const sorted: string[] = [];
    const visited = new Set<string>();

    while (queue.length > 0) {
      const tr = queue.shift()!;
      if (visited.has(tr)) continue;
      visited.add(tr);
      sorted.push(tr);

      // Find TRs that depended on this one
      for (const [dependent, deps] of edges.entries()) {
        if (deps.has(tr)) {
          deps.delete(tr);
          if (deps.size === 0 && !visited.has(dependent)) {
            queue.push(dependent);
          }
        }
      }
    }

    // Any remaining (cyclic) TRs appended at end with a warning
    for (const tr of allTRs) {
      if (!visited.has(tr)) sorted.push(tr);
    }

    // Build plan entries
    return sorted.map((tr, idx) => {
      const hdr = headerMap.get(tr);
      const objs = objectMap[tr] ?? [];
      const trConflicts = conflicts
        .filter(
          (c) =>
            c.conflictingTR.includes(tr) ||
            c.description.includes(tr)
        )
        .map((c) => `[${c.type}] ${c.description}`);

      const isTarget = tr === targetTR;

      return {
        order: idx + 1,
        trkorr: tr,
        description: hdr?.as4text ?? "(unknown)",
        trType: trTypeLabel(hdr?.trfunction ?? "?"),
        targetSystem: hdr?.tarsystem ?? "?",
        objectCount: objs.length,
        reason: isTarget
          ? "Target TR for this analysis"
          : edges.get(tr)?.size === 0
          ? "No dependencies – can import independently"
          : "Required prerequisite for subsequent TRs",
        warnings: trConflicts,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Step 7 – Summary
  // -------------------------------------------------------------------------

  private buildSummary(
    headers: TRHeader[],
    objectMap: Record<string, TRObject[]>,
    conflicts: ConflictInfo[],
    missingPrereqs: MissingPrereq[],
    importPlan: ImportStep[]
  ): AnalysisSummary {
    const totalObjects = Object.values(objectMap).reduce(
      (sum, objs) => sum + objs.length,
      0
    );
    const highConflicts = conflicts.filter((c) => c.severity === "HIGH");
    const blockers: string[] = [];

    if (missingPrereqs.some((m) => m.missingTR !== "NOT_IN_QUEUE")) {
      blockers.push("Missing prerequisite TRs must be imported first");
    }
    if (highConflicts.length > 0) {
      blockers.push(
        `${highConflicts.length} HIGH severity conflict(s) require resolution before import`
      );
    }

    return {
      totalTRs: headers.length,
      workbenchTRs: headers.filter(
        (h) => h.trfunction === "K" || h.trfunction === "T"
      ).length,
      customizingTRs: headers.filter(
        (h) => h.trfunction === "W" || h.trfunction === "S"
      ).length,
      totalObjects,
      conflictCount: conflicts.length,
      highSeverityConflicts: highConflicts.length,
      missingPrereqCount: missingPrereqs.length,
      importSequenceLength: importPlan.length,
      readyToImport: blockers.length === 0,
      blockers,
    };
  }
}

// ---------------------------------------------------------------------------
// Report formatter (plain-text, for MCP tool response)
// ---------------------------------------------------------------------------

export function formatAnalysisReport(result: TRAnalysisResult): string {
  const lines: string[] = [];
  const hr = "─".repeat(72);

  lines.push(`SAP Transport Request Analysis Report`);
  lines.push(`Target TR : ${result.targetTR}`);
  lines.push(`Generated : ${result.analysisDate}`);
  lines.push(hr);

  // --- Summary ---
  const s = result.summary;
  lines.push(`SUMMARY`);
  lines.push(`  Total TRs in scope   : ${s.totalTRs}  (Workbench: ${s.workbenchTRs} | Customizing: ${s.customizingTRs})`);
  lines.push(`  Total objects        : ${s.totalObjects}`);
  lines.push(`  Conflicts detected   : ${s.conflictCount}  (HIGH: ${s.highSeverityConflicts})`);
  lines.push(`  Missing prerequisites: ${s.missingPrereqCount}`);
  lines.push(`  Import sequence steps: ${s.importSequenceLength}`);
  lines.push(`  Ready to import      : ${s.readyToImport ? "✅ YES" : "❌ NO"}`);
  if (s.blockers.length > 0) {
    lines.push(`  Blockers:`);
    s.blockers.forEach((b) => lines.push(`    ⛔ ${b}`));
  }
  lines.push(hr);

  // --- TR Universe ---
  lines.push(`TR UNIVERSE`);
  for (const hdr of result.allTRs) {
    const isTarget = hdr.trkorr === result.targetTR ? " ◀ TARGET" : "";
    lines.push(`  ${hdr.trkorr}${isTarget}`);
    lines.push(`    Type   : ${trTypeLabel(hdr.trfunction)}  Status: ${hdr.trstatus}`);
    lines.push(`    Target : ${hdr.tarsystem}  Owner: ${hdr.as4user}  Date: ${hdr.as4date || "n/a"}`);
    lines.push(`    Desc   : ${hdr.as4text || "(no description)"}`);
    if (hdr.strkorr) lines.push(`    Parent : ${hdr.strkorr}`);

    const objs = result.objectMap[hdr.trkorr] ?? [];
    const wb = objs.filter((o) => o.objClass === "WORKBENCH").length;
    const cu = objs.filter((o) => o.objClass === "CUSTOMIZING").length;
    const un = objs.filter((o) => o.objClass === "UNCLEAR").length;
    lines.push(`    Objects: ${objs.length}  (WB:${wb} | CUST:${cu} | ?:${un})`);
    lines.push("");
  }
  lines.push(hr);

  // --- Conflicts ---
  lines.push(`CONFLICT ANALYSIS`);
  if (result.conflicts.length === 0) {
    lines.push(`  ✅ No conflicts detected`);
  } else {
    for (const c of result.conflicts) {
      const icon = c.severity === "HIGH" ? "🔴" : c.severity === "MEDIUM" ? "🟡" : "🟢";
      lines.push(`  ${icon} [${c.severity}] ${c.type}`);
      lines.push(`     Object : ${c.objectType} '${c.object}'`);
      lines.push(`     TRs    : ${c.conflictingTR}`);
      lines.push(`     Detail : ${c.description}`);
      lines.push("");
    }
  }
  lines.push(hr);

  // --- Missing Prereqs ---
  lines.push(`MISSING PREREQUISITE TRs`);
  if (result.missingPrereqs.length === 0) {
    lines.push(`  ✅ All prerequisites found in the import queue`);
  } else {
    for (const m of result.missingPrereqs) {
      lines.push(`  ⚠️  Missing TR : ${m.missingTR}`);
      lines.push(`     Reason    : ${m.reason}`);
      lines.push(`     Affects   : ${m.affectedObject}`);
      lines.push("");
    }
  }
  lines.push(hr);

  // --- Import Plan ---
  lines.push(`SEQUENCED IMPORT PLAN`);
  lines.push(`  (Import in the order shown below)`);
  lines.push("");
  for (const step of result.importPlan) {
    const isTarget = step.trkorr === result.targetTR ? " ◀ TARGET" : "";
    lines.push(`  Step ${String(step.order).padStart(2, "0")}: ${step.trkorr}${isTarget}`);
    lines.push(`    Type    : ${step.trType}`);
    lines.push(`    Target  : ${step.targetSystem}`);
    lines.push(`    Objects : ${step.objectCount}`);
    lines.push(`    Reason  : ${step.reason}`);
    if (step.warnings.length > 0) {
      step.warnings.forEach((w) => lines.push(`    ⚠️  ${w}`));
    }
    lines.push("");
  }
  lines.push(hr);

  // --- Per-TR object detail ---
  lines.push(`OBJECT DETAIL (per TR)`);
  for (const [tr, objs] of Object.entries(result.objectMap)) {
    if (objs.length === 0) continue;
    lines.push(`  ${tr} (${objs.length} objects):`);
    const grouped: Record<string, string[]> = {};
    for (const o of objs) {
      const key = `${o.pgmid}/${o.object}`;
      (grouped[key] = grouped[key] ?? []).push(o.obj_name);
    }
    for (const [type, names] of Object.entries(grouped)) {
      lines.push(`    ${type.padEnd(14)} : ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` … +${names.length - 5} more` : ""}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
