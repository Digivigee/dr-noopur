import crypto from "crypto";
import { revalidatePath } from "next/cache";
import { getAdminFirestore } from "@/lib/firebase/admin";
import { COLLECTIONS } from "@/config/firebase";
import { revalidateWebsitePages } from "@/lib/services/cmsService";
import {
  invalidateFirestoreCache,
  isFirestoreQuotaExhausted,
  tripFirestoreQuotaBreaker,
} from "@/lib/utils/firestoreCache";
import {
  VisualOverrideItem,
  ResolvedVisualOverride,
  UpsertVisualDraftInput,
  VisualEditorMode,
  VisualHistoryAction,
  VisualHistoryEntry,
  VisualHistoryStatus,
  VisualBaselineSnapshot,
} from "@/types/visualEditor";

const globalForVisual = globalThis as unknown as {
  __DRN_VISUAL_STORE__?: Map<string, VisualOverrideItem>;
  __DRN_VISUAL_HISTORY__?: Map<string, VisualHistoryEntry>;
  __DRN_VISUAL_BASELINE__?: VisualBaselineSnapshot | null;
};

const devVisualStore: Map<string, VisualOverrideItem> =
  globalForVisual.__DRN_VISUAL_STORE__ || new Map<string, VisualOverrideItem>();
const devHistoryStore: Map<string, VisualHistoryEntry> =
  globalForVisual.__DRN_VISUAL_HISTORY__ || new Map<string, VisualHistoryEntry>();

if (!globalForVisual.__DRN_VISUAL_STORE__) {
  globalForVisual.__DRN_VISUAL_STORE__ = devVisualStore;
}
if (!globalForVisual.__DRN_VISUAL_HISTORY__) {
  globalForVisual.__DRN_VISUAL_HISTORY__ = devHistoryStore;
}

/**
 * Normalizes a route path (strips `/edit` prefix if present, trims trailing slash).
 */
export function normalizePagePath(rawPath: string): string {
  const trimmed = (rawPath || "/").trim();
  if (trimmed === "*") return "*";

  let clean = trimmed.split("?")[0].split("#")[0];
  if (!clean.startsWith("/")) {
    clean = `/${clean}`;
  }

  if (clean === "/edit" || clean === "/edit/") {
    return "/";
  }
  if (clean.startsWith("/edit/")) {
    clean = clean.slice("/edit".length);
  }

  if (clean.length > 1 && clean.endsWith("/")) {
    clean = clean.slice(0, -1);
  }

  return clean || "/";
}

/**
 * Generates a deterministic, Firestore-safe document ID for (pagePath, elementKey).
 */
export function buildOverrideDocId(pagePath: string, elementKey: string): string {
  const normalized = normalizePagePath(pagePath);
  const hash = crypto
    .createHash("sha256")
    .update(`${normalized}::${elementKey}`)
    .digest("hex")
    .slice(0, 32);
  return `vo_${hash}`;
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      result[k] = v;
    }
  }
  return result as T;
}

function projectOverride(
  item: VisualOverrideItem,
  mode: VisualEditorMode
): ResolvedVisualOverride | null {
  if (mode === "published") {
    if (!item.isPublished) return null;
    return {
      id: item.id,
      pagePath: item.pagePath,
      elementKey: item.elementKey,
      type: item.type,
      text: item.publishedText,
      href: item.publishedHref,
      image: item.publishedImage,
      style: item.publishedStyle,
      sectionLayout: item.publishedSectionLayout,
      hasDraftChanges: item.hasDraftChanges,
      isPublished: true,
      updatedAt: item.updatedAt,
      publishedAt: item.publishedAt,
    };
  }

  // Draft mode: prefer draft fields, fallback to published fields
  return {
    id: item.id,
    pagePath: item.pagePath,
    elementKey: item.elementKey,
    type: item.type,
    text: item.draftText !== undefined ? item.draftText : item.publishedText,
    href: item.draftHref !== undefined ? item.draftHref : item.publishedHref,
    image: item.draftImage !== undefined ? item.draftImage : item.publishedImage,
    style: item.draftStyle !== undefined ? item.draftStyle : item.publishedStyle,
    sectionLayout:
      item.draftSectionLayout !== undefined
        ? item.draftSectionLayout
        : item.publishedSectionLayout,
    hasDraftChanges: item.hasDraftChanges,
    isPublished: item.isPublished,
    updatedAt: item.updatedAt,
    publishedAt: item.publishedAt,
  };
}

function revalidateTargetPaths(pagePath?: string): void {
  invalidateFirestoreCache();
  try {
    if (!pagePath || pagePath === "*") {
      revalidateWebsitePages();
    } else {
      revalidatePath(normalizePagePath(pagePath), "page");
    }
  } catch {
    // Ignore outside Next.js request context
  }
}

/**
 * Fetches all overrides for a specific pagePath (plus global `*` overrides).
 */
export async function getVisualOverridesForPage(
  rawPagePath: string,
  mode: VisualEditorMode = "published"
): Promise<ResolvedVisualOverride[]> {
  const pagePath = normalizePagePath(rawPagePath);

  const fetchRawItems = async (): Promise<VisualOverrideItem[]> => {
    const db = getAdminFirestore();
    if (!db) {
      return Array.from(devVisualStore.values()).filter(
        (item) => item.pagePath === pagePath || item.pagePath === "*"
      );
    }

    const targetPaths = pagePath === "*" ? ["*"] : [pagePath, "*"];
    const snapshot = await db
      .collection(COLLECTIONS.VISUAL_OVERRIDES)
      .where("pagePath", "in", targetPaths)
      .get();

    const items: VisualOverrideItem[] = [];
    snapshot.forEach((doc) => {
      const data = doc.data() as VisualOverrideItem;
      if (data && data.elementKey) {
        items.push({ ...data, id: doc.id });
        devVisualStore.set(doc.id, { ...data, id: doc.id });
      }
    });
    return items;
  };

  const fallback = (): VisualOverrideItem[] =>
    Array.from(devVisualStore.values()).filter(
      (item) => item.pagePath === pagePath || item.pagePath === "*"
    );

  // Always read directly from Firestore when quota allows so serverless instances
  // on Vercel never serve stale published overrides after a Publish Live action.
  if (isFirestoreQuotaExhausted()) {
    return fallback()
      .map((item) => projectOverride(item, mode))
      .filter((item): item is ResolvedVisualOverride => item !== null);
  }

  try {
    const rawItems = await fetchRawItems();

    return rawItems
      .map((item) => projectOverride(item, mode))
      .filter((item): item is ResolvedVisualOverride => item !== null);
  } catch (error) {
    tripFirestoreQuotaBreaker(error);
    return fallback()
      .map((item) => projectOverride(item, mode))
      .filter((item): item is ResolvedVisualOverride => item !== null);
  }
}

/**
 * Saves or updates a single element's draft override in `visual_overrides`.
 */
export async function upsertVisualDraft(
  input: UpsertVisualDraftInput
): Promise<ResolvedVisualOverride> {
  const pagePath = normalizePagePath(input.pagePath);
  const docId = buildOverrideDocId(pagePath, input.elementKey);
  const now = new Date().toISOString();

  let existing: VisualOverrideItem | undefined = devVisualStore.get(docId);

  const db = getAdminFirestore();
  if (db && !existing) {
    try {
      const snap = await db.collection(COLLECTIONS.VISUAL_OVERRIDES).doc(docId).get();
      if (snap.exists) {
        existing = snap.data() as VisualOverrideItem;
      }
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }

  const nextItem: VisualOverrideItem = stripUndefined({
    id: docId,
    pagePath,
    elementKey: input.elementKey,
    type: input.type,
    draftText: input.text !== undefined ? input.text : existing?.draftText,
    draftHref: input.href !== undefined ? input.href : existing?.draftHref,
    draftImage: input.image !== undefined ? input.image : existing?.draftImage,
    draftStyle: input.style !== undefined ? input.style : existing?.draftStyle,
    draftSectionLayout:
      input.sectionLayout !== undefined ? input.sectionLayout : existing?.draftSectionLayout,
    publishedText: existing?.publishedText,
    publishedHref: existing?.publishedHref,
    publishedImage: existing?.publishedImage,
    publishedStyle: existing?.publishedStyle,
    publishedSectionLayout: existing?.publishedSectionLayout,
    hasDraftChanges: true,
    isPublished: existing?.isPublished ?? false,
    updatedAt: now,
    publishedAt: existing?.publishedAt,
    updatedBy: input.updatedBy || existing?.updatedBy,
  });

  devVisualStore.set(docId, nextItem);

  if (db) {
    try {
      await db
        .collection(COLLECTIONS.VISUAL_OVERRIDES)
        .doc(docId)
        .set(nextItem, { merge: true });
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }

  await recordHistoryEntry({
    pagePath,
    elementKey: input.elementKey,
    action: "draft",
    previousState: existing ? { ...existing } : null,
    nextState: nextItem,
    actor: input.updatedBy || "admin",
  });

  invalidateFirestoreCache();
  return projectOverride(nextItem, "draft")!;
}

/**
 * Promotes pending draft changes to live published state and revalidates pages.
 */
export async function publishVisualChanges(
  rawPagePath?: string,
  elementKeys?: string[],
  actorEmail?: string
): Promise<{ publishedCount: number; pagePath?: string }> {
  const pagePath = rawPagePath ? normalizePagePath(rawPagePath) : undefined;
  const now = new Date().toISOString();
  const db = getAdminFirestore();

  let targets: VisualOverrideItem[] = [];

  if (db) {
    try {
      // Single-field query avoids requiring a Firestore composite index
      const snap = await db
        .collection(COLLECTIONS.VISUAL_OVERRIDES)
        .where("hasDraftChanges", "==", true)
        .get();
      snap.forEach((doc) => {
        targets.push({ ...(doc.data() as VisualOverrideItem), id: doc.id });
      });
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
      targets = Array.from(devVisualStore.values()).filter((item) => item.hasDraftChanges);
    }
  } else {
    targets = Array.from(devVisualStore.values()).filter((item) => item.hasDraftChanges);
  }

  if (pagePath) {
    targets = targets.filter((t) => t.pagePath === pagePath || t.pagePath === "*");
  }
  if (elementKeys && elementKeys.length > 0) {
    const keySet = new Set(elementKeys);
    targets = targets.filter((t) => keySet.has(t.elementKey));
  }

  let publishedCount = 0;
  const batch = db ? db.batch() : null;

  for (const item of targets) {
    const updated: VisualOverrideItem = stripUndefined({
      ...item,
      publishedText: item.draftText !== undefined ? item.draftText : item.publishedText,
      publishedHref: item.draftHref !== undefined ? item.draftHref : item.publishedHref,
      publishedImage: item.draftImage !== undefined ? item.draftImage : item.publishedImage,
      publishedStyle: item.draftStyle !== undefined ? item.draftStyle : item.publishedStyle,
      publishedSectionLayout:
        item.draftSectionLayout !== undefined
          ? item.draftSectionLayout
          : item.publishedSectionLayout,
      hasDraftChanges: false,
      isPublished: true,
      publishedAt: now,
      updatedAt: now,
      updatedBy: actorEmail || item.updatedBy,
    });

    devVisualStore.set(item.id, updated);

    if (db && batch) {
      batch.set(db.collection(COLLECTIONS.VISUAL_OVERRIDES).doc(item.id), updated, {
        merge: true,
      });
    }
    publishedCount++;
  }

  if (batch && publishedCount > 0) {
    try {
      await batch.commit();
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }

  revalidateTargetPaths(pagePath);
  return { publishedCount, pagePath };
}

/**
 * Discards unpublished draft changes, reverting drafts back to published values
 * (or deleting the document if it was never published).
 */
export async function discardVisualDrafts(
  rawPagePath?: string,
  elementKeys?: string[]
): Promise<{ discardedCount: number }> {
  const pagePath = rawPagePath ? normalizePagePath(rawPagePath) : undefined;
  const db = getAdminFirestore();
  let targets: VisualOverrideItem[] = [];

  if (db) {
    try {
      const snap = await db
        .collection(COLLECTIONS.VISUAL_OVERRIDES)
        .where("hasDraftChanges", "==", true)
        .get();
      snap.forEach((doc) => {
        targets.push({ ...(doc.data() as VisualOverrideItem), id: doc.id });
      });
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
      targets = Array.from(devVisualStore.values()).filter((item) => item.hasDraftChanges);
    }
  } else {
    targets = Array.from(devVisualStore.values()).filter((item) => item.hasDraftChanges);
  }

  if (pagePath) {
    targets = targets.filter((t) => t.pagePath === pagePath || t.pagePath === "*");
  }
  if (elementKeys && elementKeys.length > 0) {
    const keySet = new Set(elementKeys);
    targets = targets.filter((t) => keySet.has(t.elementKey));
  }

  let discardedCount = 0;

  for (const item of targets) {
    if (!item.isPublished) {
      devVisualStore.delete(item.id);
      if (db) {
        try {
          await db.collection(COLLECTIONS.VISUAL_OVERRIDES).doc(item.id).delete();
        } catch (err) {
          tripFirestoreQuotaBreaker(err);
        }
      }
    } else {
      const reverted: VisualOverrideItem = stripUndefined({
        ...item,
        draftText: item.publishedText,
        draftHref: item.publishedHref,
        draftImage: item.publishedImage,
        draftStyle: item.publishedStyle,
        hasDraftChanges: false,
        updatedAt: new Date().toISOString(),
      });
      devVisualStore.set(item.id, reverted);
      if (db) {
        try {
          await db
            .collection(COLLECTIONS.VISUAL_OVERRIDES)
            .doc(item.id)
            .set(reverted);
        } catch (err) {
          tripFirestoreQuotaBreaker(err);
        }
      }
    }
    discardedCount++;
  }

  invalidateFirestoreCache();
  return { discardedCount };
}

/**
 * Completely deletes an override (restoring the page element to its hardcoded canonical default).
 */
export async function resetVisualOverride(
  rawPagePath: string,
  elementKey: string,
  actorEmail = "admin"
): Promise<{ deleted: boolean }> {
  const pagePath = normalizePagePath(rawPagePath);
  const docId = buildOverrideDocId(pagePath, elementKey);

  let previousState: VisualOverrideItem | null = devVisualStore.get(docId) || null;
  const db = getAdminFirestore();
  if (db && !previousState) {
    try {
      const snap = await db.collection(COLLECTIONS.VISUAL_OVERRIDES).doc(docId).get();
      if (snap.exists) {
        previousState = { ...(snap.data() as VisualOverrideItem), id: docId };
      }
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }

  devVisualStore.delete(docId);

  if (db) {
    try {
      await db.collection(COLLECTIONS.VISUAL_OVERRIDES).doc(docId).delete();
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }

  if (previousState) {
    await recordHistoryEntry({
      pagePath,
      elementKey,
      action: "reset",
      previousState,
      nextState: null,
      actor: actorEmail,
    });
  }

  revalidateTargetPaths(pagePath);
  return { deleted: true };
}

// ============================================================================
// PERSISTENT HISTORY (UNDO / REDO) & SAFE DEFAULT BASELINE SNAPSHOTS
// ============================================================================

async function recordHistoryEntry(params: {
  pagePath: string;
  elementKey: string;
  action: VisualHistoryAction;
  previousState: VisualOverrideItem | null;
  nextState: VisualOverrideItem | null;
  actor: string;
}): Promise<void> {
  const now = Date.now();
  const entry: VisualHistoryEntry = {
    id: `vh_${now}_${Math.random().toString(36).slice(2, 8)}`,
    seq: now,
    pagePath: normalizePagePath(params.pagePath),
    elementKey: params.elementKey,
    action: params.action,
    previousState: params.previousState,
    nextState: params.nextState,
    undone: false,
    timestamp: new Date(now).toISOString(),
    actor: params.actor,
  };

  devHistoryStore.set(entry.id, entry);

  const db = getAdminFirestore();
  if (db) {
    try {
      await db.collection(COLLECTIONS.VISUAL_OVERRIDE_HISTORY).doc(entry.id).set(entry);
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }
}

async function loadAllHistoryEntries(): Promise<VisualHistoryEntry[]> {
  const db = getAdminFirestore();
  if (db) {
    try {
      const snap = await db.collection(COLLECTIONS.VISUAL_OVERRIDE_HISTORY).get();
      const entries: VisualHistoryEntry[] = [];
      snap.forEach((doc) => {
        const data = doc.data() as VisualHistoryEntry;
        if (data && data.id) {
          entries.push(data);
          devHistoryStore.set(data.id, data);
        }
      });
      return entries.sort((a, b) => a.seq - b.seq);
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }
  return Array.from(devHistoryStore.values()).sort((a, b) => a.seq - b.seq);
}

export async function getVisualHistoryStatus(
  rawPagePath?: string
): Promise<VisualHistoryStatus> {
  const pagePath = rawPagePath ? normalizePagePath(rawPagePath) : undefined;
  const all = await loadAllHistoryEntries();
  const scoped = pagePath
    ? all.filter((e) => e.pagePath === pagePath || e.pagePath === "*")
    : all;

  const canUndo = scoped.some((e) => !e.undone);
  const canRedo = scoped.some((e) => e.undone);
  const totalChanges = scoped.filter((e) => !e.undone).length;

  let baseline = globalForVisual.__DRN_VISUAL_BASELINE__ || null;
  const db = getAdminFirestore();
  if (db && !baseline) {
    try {
      const snap = await db.collection(COLLECTIONS.VISUAL_EDITOR_BASELINES).doc("default").get();
      if (snap.exists) {
        baseline = snap.data() as VisualBaselineSnapshot;
        globalForVisual.__DRN_VISUAL_BASELINE__ = baseline;
      }
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }

  return {
    canUndo,
    canRedo,
    totalChanges,
    hasBaseline: Boolean(baseline),
    baselineSavedAt: baseline?.savedAt,
  };
}

async function applyOverrideSnapshotState(
  pagePath: string,
  elementKey: string,
  state: VisualOverrideItem | null
): Promise<void> {
  const docId = buildOverrideDocId(pagePath, elementKey);
  const db = getAdminFirestore();

  if (state === null) {
    devVisualStore.delete(docId);
    if (db) {
      try {
        await db.collection(COLLECTIONS.VISUAL_OVERRIDES).doc(docId).delete();
      } catch (err) {
        tripFirestoreQuotaBreaker(err);
      }
    }
  } else {
    const clean = stripUndefined({ ...state, id: docId });
    devVisualStore.set(docId, clean);
    if (db) {
      try {
        await db.collection(COLLECTIONS.VISUAL_OVERRIDES).doc(docId).set(clean);
      } catch (err) {
        tripFirestoreQuotaBreaker(err);
      }
    }
  }

  revalidateTargetPaths(pagePath);
}

export async function undoLastVisualChange(
  rawPagePath?: string
): Promise<{ undone: boolean; elementKey?: string }> {
  const pagePath = rawPagePath ? normalizePagePath(rawPagePath) : undefined;
  const all = await loadAllHistoryEntries();
  const candidates = all.filter(
    (e) => !e.undone && (!pagePath || e.pagePath === pagePath || e.pagePath === "*")
  );

  const target = candidates[candidates.length - 1];
  if (!target) {
    return { undone: false };
  }

  await applyOverrideSnapshotState(target.pagePath, target.elementKey, target.previousState);

  const updatedEntry: VisualHistoryEntry = { ...target, undone: true };
  devHistoryStore.set(target.id, updatedEntry);
  const db = getAdminFirestore();
  if (db) {
    try {
      await db
        .collection(COLLECTIONS.VISUAL_OVERRIDE_HISTORY)
        .doc(target.id)
        .set({ undone: true }, { merge: true });
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }

  return { undone: true, elementKey: target.elementKey };
}

export async function redoLastVisualChange(
  rawPagePath?: string
): Promise<{ redone: boolean; elementKey?: string }> {
  const pagePath = rawPagePath ? normalizePagePath(rawPagePath) : undefined;
  const all = await loadAllHistoryEntries();
  const candidates = all.filter(
    (e) => e.undone && (!pagePath || e.pagePath === pagePath || e.pagePath === "*")
  );

  // Redo the earliest undone entry after current active tip
  const target = candidates[0];
  if (!target) {
    return { redone: false };
  }

  await applyOverrideSnapshotState(target.pagePath, target.elementKey, target.nextState);

  const updatedEntry: VisualHistoryEntry = { ...target, undone: false };
  devHistoryStore.set(target.id, updatedEntry);
  const db = getAdminFirestore();
  if (db) {
    try {
      await db
        .collection(COLLECTIONS.VISUAL_OVERRIDE_HISTORY)
        .doc(target.id)
        .set({ undone: false }, { merge: true });
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }

  return { redone: true, elementKey: target.elementKey };
}

/**
 * Locks all current visual overrides as the safe "Default Baseline" snapshot.
 */
export async function saveBaselineSnapshot(
  actorEmail = "admin"
): Promise<{ savedCount: number; savedAt: string }> {
  const db = getAdminFirestore();
  let items: VisualOverrideItem[] = [];

  if (db) {
    try {
      const snap = await db.collection(COLLECTIONS.VISUAL_OVERRIDES).get();
      snap.forEach((doc) => {
        items.push({ ...(doc.data() as VisualOverrideItem), id: doc.id });
      });
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
      items = Array.from(devVisualStore.values());
    }
  } else {
    items = Array.from(devVisualStore.values());
  }

  const savedAt = new Date().toISOString();
  const baseline: VisualBaselineSnapshot = {
    id: "default",
    savedAt,
    savedBy: actorEmail,
    items,
  };

  globalForVisual.__DRN_VISUAL_BASELINE__ = baseline;

  if (db) {
    try {
      await db.collection(COLLECTIONS.VISUAL_EDITOR_BASELINES).doc("default").set(baseline);
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }

  return { savedCount: items.length, savedAt };
}

/**
 * Restores the entire website's visual overrides back to the saved Safe Default Baseline.
 */
export async function restoreBaselineSnapshot(): Promise<{
  restoredCount: number;
  hasBaseline: boolean;
}> {
  let baseline = globalForVisual.__DRN_VISUAL_BASELINE__ || null;
  const db = getAdminFirestore();

  if (db && !baseline) {
    try {
      const snap = await db.collection(COLLECTIONS.VISUAL_EDITOR_BASELINES).doc("default").get();
      if (snap.exists) {
        baseline = snap.data() as VisualBaselineSnapshot;
        globalForVisual.__DRN_VISUAL_BASELINE__ = baseline;
      }
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }

  // Delete all current overrides, then re-apply baseline items (if any)
  const baselineItems = baseline?.items || [];
  devVisualStore.clear();
  for (const item of baselineItems) {
    devVisualStore.set(item.id, item);
  }

  if (db) {
    try {
      const existingSnap = await db.collection(COLLECTIONS.VISUAL_OVERRIDES).get();
      const batch = db.batch();
      existingSnap.forEach((doc) => {
        batch.delete(doc.ref);
      });
      for (const item of baselineItems) {
        batch.set(
          db.collection(COLLECTIONS.VISUAL_OVERRIDES).doc(item.id),
          stripUndefined({ ...item })
        );
      }
      await batch.commit();
    } catch (err) {
      tripFirestoreQuotaBreaker(err);
    }
  }

  revalidateTargetPaths();
  return {
    restoredCount: baselineItems.length,
    hasBaseline: Boolean(baseline),
  };
}
