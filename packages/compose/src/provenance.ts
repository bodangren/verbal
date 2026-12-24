import { createHash } from "node:crypto";
import { canonicalJson } from "@verbal/storyboard/hash";
import type { BrandKit } from "./brand";

export const PROVENANCE_SCHEMA_VERSION = 1;

export type ProvenanceScene = {
  sceneId: string;
  template?: string;
  assetId?: string;
  /** Slide content hash, when the scene was rendered from a template. */
  hash?: string;
};

export type ProvenanceMusic = {
  assetPath: string;
  hash: string;
};

export type ProvenancePreviewContext = {
  sourceId: string;
  scriptRevision: string;
  pointerIdentity: string;
  storyboardVersion?: string;
};

export type ProvenanceDroppedCue = {
  sceneId: string;
  path: string;
  reason: string;
};

export type ProvenanceManifest = {
  schemaVersion: number;
  createdAt: string;
  outputPath: string;
  brandKitHash: string;
  scenes: ProvenanceScene[];
  music?: ProvenanceMusic;
  /** Present only for a synthetic-voice preview export. */
  preview?: true;
  previewLabel?: string;
  previewContext?: ProvenancePreviewContext;
  /** Added by the storyboard export: the word cues that did not resolve. */
  droppedCues?: ProvenanceDroppedCue[];
  /** Added by the storyboard export: the scene pictures that it could not use. */
  coverWarnings?: string[];
};

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export type BuildProvenanceInput = {
  createdAt: string;
  outputPath: string;
  brandKit: BrandKit;
  scenes: readonly ProvenanceScene[];
  preview?: { label: string } & ProvenancePreviewContext;
};

/**
 * Records what went into an export.
 *
 * The manifest names every template, asset, and music bed, and pins them by
 * hash so a later "same" export can be told apart from one with swapped
 * inputs.
 */
export function buildProvenanceManifest(input: BuildProvenanceInput): ProvenanceManifest {
  const manifest: ProvenanceManifest = {
    schemaVersion: PROVENANCE_SCHEMA_VERSION,
    createdAt: input.createdAt,
    outputPath: input.outputPath,
    brandKitHash: sha256(input.brandKit),
    scenes: input.scenes.map((scene) => ({
      sceneId: scene.sceneId,
      ...(scene.template === undefined ? {} : { template: scene.template }),
      ...(scene.assetId === undefined ? {} : { assetId: scene.assetId }),
      ...(scene.hash === undefined ? {} : { hash: scene.hash }),
    })),
  };

  if (input.brandKit.music !== undefined) {
    manifest.music = {
      assetPath: input.brandKit.music.assetPath,
      hash: sha256(input.brandKit.music.assetPath),
    };
  }

  if (input.preview !== undefined) {
    manifest.preview = true;
    manifest.previewLabel = input.preview.label;
    manifest.previewContext = {
      sourceId: input.preview.sourceId,
      scriptRevision: input.preview.scriptRevision,
      pointerIdentity: input.preview.pointerIdentity,
      ...(input.preview.storyboardVersion === undefined
        ? {}
        : { storyboardVersion: input.preview.storyboardVersion }),
    };
  }

  return manifest;
}

/** Serialises a provenance manifest with a stable layout. */
export function serializeProvenance(manifest: ProvenanceManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

type Check = (value: unknown) => boolean;

/** One check for each field of `T`: a new field of the type does not compile without one. */
type Fields<T> = { [Key in keyof Required<T>]: Check };

const text: Check = (value) => typeof value === "string";
const optional = (check: Check): Check => (value) => value === undefined || check(value);
const listOf = (check: Check): Check => (value) => Array.isArray(value) && value.every(check);

const oneOrMore = (check: Check): Check => (value) =>
  Array.isArray(value) && value.length > 0 && value.every(check);

/** An object with these fields and no other one. */
function objectOf<T>(fields: Fields<T>): Check {
  return (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => Object.hasOwn(fields, key)) &&
    Object.entries<Check>(fields).every(([key, check]) =>
      check((value as Record<string, unknown>)[key]),
    );
}

/** Each field that a writer of any version put into a manifest. */
const isManifest = objectOf<ProvenanceManifest>({
  schemaVersion: (value) => value === PROVENANCE_SCHEMA_VERSION,
  createdAt: text,
  outputPath: text,
  brandKitHash: text,
  // An export has one scene or more. An empty storyboard can have the other fields.
  scenes: oneOrMore(
    objectOf<ProvenanceScene>({
      sceneId: text,
      template: optional(text),
      assetId: optional(text),
      hash: optional(text),
    }),
  ),
  music: optional(objectOf<ProvenanceMusic>({ assetPath: text, hash: text })),
  preview: optional((value) => value === true),
  previewLabel: optional(text),
  previewContext: optional(
    objectOf<ProvenancePreviewContext>({
      sourceId: text,
      scriptRevision: text,
      pointerIdentity: text,
      storyboardVersion: optional(text),
    }),
  ),
  droppedCues: optional(
    listOf(objectOf<ProvenanceDroppedCue>({ sceneId: text, path: text, reason: text })),
  ),
  coverWarnings: optional(listOf(text)),
});

/**
 * True when `content` is a provenance file of Verbal: only the known fields, each
 * with its type, in the layout of `serializeProvenance`. The order of the fields
 * does not count. A changed value inside a known field also passes.
 */
export function isVerbalProvenance(content: string): boolean {
  let found: unknown;
  try {
    found = JSON.parse(content);
  } catch {
    return false;
  }
  return isManifest(found) && serializeProvenance(found as ProvenanceManifest) === content;
}
