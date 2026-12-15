/**
 * Types for the Live Visual Editor & Firestore `visual_overrides` collection.
 * Supports safe Draft -> Publish workflow across all public website routes.
 */

export type VisualOverrideType = "text" | "image" | "link" | "style" | "section_layout";

export interface InsertedSectionItem {
  id: string;
  anchorKey: string;
  position: "before" | "after";
  html: string;
  label?: string;
}

export interface SectionLayoutConfig {
  order?: string[];
  removed?: string[];
  inserted?: InsertedSectionItem[];
}

export type VisualEditorMode = "published" | "draft";

export interface VisualImageConfig {
  src: string;
  alt?: string;
  objectFit?: "cover" | "contain" | "fill";
  objectPosition?: string;
  width?: string;
  height?: string;
  scale?: number;
  hidden?: boolean;
}

export interface VisualStyleConfig {
  color?: string;
  backgroundColor?: string;
  fontSize?: string;
  fontWeight?: string;
  textAlign?: "left" | "center" | "right" | "justify";
}

export interface VisualOverrideItem {
  id: string;
  pagePath: string; // e.g., "/", "/about", "/contact", or "*" for global navbar/footer
  elementKey: string; // Deterministic selector or explicit data-edit-key
  type: VisualOverrideType;

  // Draft values (visible only inside /edit)
  draftText?: string;
  draftHref?: string;
  draftImage?: VisualImageConfig;
  draftStyle?: VisualStyleConfig;
  draftSectionLayout?: SectionLayoutConfig;

  // Published values (live for all visitors)
  publishedText?: string;
  publishedHref?: string;
  publishedImage?: VisualImageConfig;
  publishedStyle?: VisualStyleConfig;
  publishedSectionLayout?: SectionLayoutConfig;

  hasDraftChanges: boolean;
  isPublished: boolean;
  updatedAt: string;
  publishedAt?: string;
  updatedBy?: string;
}

/**
 * Projected override returned to the client depending on mode ("published" vs "draft").
 */
export interface ResolvedVisualOverride {
  id: string;
  pagePath: string;
  elementKey: string;
  type: VisualOverrideType;
  text?: string;
  href?: string;
  image?: VisualImageConfig;
  style?: VisualStyleConfig;
  sectionLayout?: SectionLayoutConfig;
  hasDraftChanges: boolean;
  isPublished: boolean;
  updatedAt: string;
  publishedAt?: string;
}

export interface UpsertVisualDraftInput {
  pagePath: string;
  elementKey: string;
  type: VisualOverrideType;
  text?: string;
  href?: string;
  image?: VisualImageConfig;
  style?: VisualStyleConfig;
  sectionLayout?: SectionLayoutConfig;
  updatedBy?: string;
}

export type VisualHistoryAction = "draft" | "publish" | "reset";

export interface VisualHistoryEntry {
  id: string;
  seq: number;
  pagePath: string;
  elementKey: string;
  action: VisualHistoryAction;
  previousState: VisualOverrideItem | null;
  nextState: VisualOverrideItem | null;
  undone: boolean;
  timestamp: string;
  actor: string;
}

export interface VisualHistoryStatus {
  canUndo: boolean;
  canRedo: boolean;
  totalChanges: number;
  hasBaseline: boolean;
  baselineSavedAt?: string;
}

export interface VisualBaselineSnapshot {
  id: string;
  savedAt: string;
  savedBy: string;
  items: VisualOverrideItem[];
}
