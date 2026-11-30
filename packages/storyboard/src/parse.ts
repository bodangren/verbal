import {
  STORYBOARD_SCHEMA_VERSION,
  StoryboardError,
  isLayerMode,
  isVisualKind,
  type BeatAnchor,
  type Scene,
  type SceneAnchor,
  type StoryboardDocument,
  type WordAnchor,
} from "./types";

/** A stored asset id is the SHA-256 hex digest of the asset bytes. */
const ASSET_ID_PATTERN = /^[0-9a-f]{64}$/;

/** Scene ids with this prefix belong to the export. A document cannot use them. */
export const RESERVED_SCENE_ID_PREFIX = "__";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new StoryboardError("invalid-document", `${field} must be a non-empty string`);
  }
  return value;
}

/** Reads a string that may be empty, unlike a scene id or a word id. */
function optionalScopeString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new StoryboardError("invalid-document", `${field} must be a string`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new StoryboardError("invalid-document", `${field} must be a non-negative integer`);
  }
  return value;
}

function parseTokenIndex(value: unknown, field: string): number | undefined {
  return value === undefined ? undefined : nonNegativeInteger(value, field);
}

function parseAnchor(value: Record<string, unknown>, id: string, schemaVersion: number): SceneAnchor {
  if (schemaVersion === 1) {
    if (value.kind === "beats") {
      throw new StoryboardError(
        "invalid-document",
        `scene ${id}: a schema 1 scene cannot hold a beat anchor`,
      );
    }
    return {
      kind: "words",
      sourceId: "",
      transcriptVersion: 0,
      startWordId: nonEmptyString(value.startWordId, "anchor.startWordId"),
      endWordId: nonEmptyString(value.endWordId, "anchor.endWordId"),
    };
  }

  if (value.kind === "words") {
    const anchor: WordAnchor = {
      kind: "words",
      sourceId: optionalScopeString(value.sourceId, "anchor.sourceId"),
      transcriptVersion: nonNegativeInteger(value.transcriptVersion, "anchor.transcriptVersion"),
      startWordId: nonEmptyString(value.startWordId, "anchor.startWordId"),
      endWordId: nonEmptyString(value.endWordId, "anchor.endWordId"),
    };
    return anchor;
  }

  if (value.kind === "beats") {
    const anchor: BeatAnchor = {
      kind: "beats",
      scriptRevision: nonEmptyString(value.scriptRevision, "anchor.scriptRevision"),
      startBeatId: nonEmptyString(value.startBeatId, "anchor.startBeatId"),
      endBeatId: nonEmptyString(value.endBeatId, "anchor.endBeatId"),
    };
    const startTokenIndex = parseTokenIndex(value.startTokenIndex, "anchor.startTokenIndex");
    const endTokenIndex = parseTokenIndex(value.endTokenIndex, "anchor.endTokenIndex");
    if (startTokenIndex !== undefined) {
      anchor.startTokenIndex = startTokenIndex;
    }
    if (endTokenIndex !== undefined) {
      anchor.endTokenIndex = endTokenIndex;
    }

    // Reversed bounds are decidable only inside one beat. Cross-beat order
    // needs the script snapshot, so the resolver (V2-3) decides that case.
    if (
      anchor.startBeatId === anchor.endBeatId &&
      startTokenIndex !== undefined &&
      endTokenIndex !== undefined &&
      startTokenIndex > endTokenIndex
    ) {
      throw new StoryboardError(
        "invalid-anchor",
        `scene ${id}: reversed token bounds in beat ${anchor.startBeatId}`,
      );
    }
    return anchor;
  }

  throw new StoryboardError("invalid-document", `scene ${id}: unknown anchor kind`);
}

function parseScene(value: unknown, seenIds: Set<string>, schemaVersion: number): Scene {
  if (!isRecord(value)) {
    throw new StoryboardError("invalid-document", "scene must be an object");
  }

  const id = nonEmptyString(value.id, "scene id");
  if (id.startsWith(RESERVED_SCENE_ID_PREFIX)) {
    throw new StoryboardError(
      "invalid-document",
      `scene ${id}: ids that start with "${RESERVED_SCENE_ID_PREFIX}" are reserved`,
    );
  }
  if (seenIds.has(id)) {
    throw new StoryboardError("invalid-document", `duplicate scene id: ${id}`);
  }
  seenIds.add(id);

  if (!isRecord(value.anchor)) {
    throw new StoryboardError("invalid-document", `scene ${id}: anchor must be an object`);
  }

  const anchor = parseAnchor(value.anchor, id, schemaVersion);

  if (!isVisualKind(value.visual)) {
    throw new StoryboardError("invalid-document", `scene ${id}: unknown visual kind`);
  }
  if (!isLayerMode(value.layer)) {
    throw new StoryboardError("invalid-document", `scene ${id}: unknown layer mode`);
  }

  const scene: Scene = {
    id,
    anchor,
    visual: value.visual,
    layer: value.layer,
  };

  if (value.assetId !== undefined && value.assetId !== null) {
    const assetId = nonEmptyString(value.assetId, "assetId");
    if (!ASSET_ID_PATTERN.test(assetId)) {
      throw new StoryboardError(
        "invalid-document",
        `scene ${id}: assetId must be 64 lowercase hex characters`,
      );
    }
    scene.assetId = assetId;
  }
  if (value.template !== undefined && value.template !== null) {
    scene.template = nonEmptyString(value.template, "template");
  }
  if (value.transition !== undefined && value.transition !== null) {
    scene.transition = nonEmptyString(value.transition, "transition");
  }
  if (value.props !== undefined && value.props !== null) {
    if (!isRecord(value.props)) {
      throw new StoryboardError("invalid-document", `scene ${id}: props must be an object`);
    }
    scene.props = { ...value.props };
  }
  if (value.locked !== undefined) {
    if (typeof value.locked !== "boolean") {
      throw new StoryboardError("invalid-document", `scene ${id}: locked must be a boolean`);
    }
    scene.locked = value.locked;
  }
  if (value.disabled !== undefined) {
    if (typeof value.disabled !== "boolean") {
      throw new StoryboardError("invalid-document", `scene ${id}: disabled must be a boolean`);
    }
    scene.disabled = value.disabled;
  }

  const needsAsset = scene.visual === "static";

  if (needsAsset && scene.assetId === undefined) {
    throw new StoryboardError(
      "invalid-document",
      `scene ${id}: ${scene.visual} requires an assetId`,
    );
  }

  if (scene.visual === "slide" && scene.assetId === undefined && scene.template === undefined) {
    throw new StoryboardError(
      "invalid-document",
      `scene ${id}: slide requires a template or an assetId`,
    );
  }

  return scene;
}

/** Validates one untrusted scene value against the current schema. */
export function validateScene(value: unknown): Scene {
  return parseScene(value, new Set(), STORYBOARD_SCHEMA_VERSION);
}

/** Validates an untrusted value and returns a typed storyboard document. */
export function validateStoryboard(value: unknown): StoryboardDocument {
  if (!isRecord(value)) {
    throw new StoryboardError("invalid-document", "storyboard must be an object");
  }

  const { schemaVersion, scenes } = value;

  if (typeof schemaVersion !== "number" || !Number.isInteger(schemaVersion)) {
    throw new StoryboardError("invalid-document", "schemaVersion must be an integer");
  }
  if (schemaVersion > STORYBOARD_SCHEMA_VERSION) {
    throw new StoryboardError(
      "unsupported-version",
      `storyboard schemaVersion ${schemaVersion} is newer than supported version ${STORYBOARD_SCHEMA_VERSION}`,
    );
  }
  if (schemaVersion < 1) {
    throw new StoryboardError("invalid-document", "schemaVersion must be at least 1");
  }
  if (!Array.isArray(scenes)) {
    throw new StoryboardError("invalid-document", "scenes must be an array");
  }

  const seenIds = new Set<string>();

  return {
    schemaVersion,
    scenes: scenes.map((scene) => parseScene(scene, seenIds, schemaVersion)),
  };
}

/** Parses and validates a storyboard document. */
export function parseStoryboard(raw: string): StoryboardDocument {
  let value: unknown;

  try {
    value = JSON.parse(raw);
  } catch {
    throw new StoryboardError("invalid-json", "storyboard is not valid JSON");
  }

  return validateStoryboard(value);
}

/** Returns the document a save writes: schema 2 with the same scenes and flags. */
export function upgradeStoryboard(document: StoryboardDocument): StoryboardDocument {
  return { schemaVersion: STORYBOARD_SCHEMA_VERSION, scenes: document.scenes };
}

/** Serialises a storyboard for storage with a stable, diff-friendly layout. */
export function serializeStoryboard(document: StoryboardDocument): string {
  return `${JSON.stringify(upgradeStoryboard(document), null, 2)}\n`;
}

/**
 * Serialises the canonical bytes a document was read from.
 *
 * A schema 1 scene is written back as its flat word span, so an in-memory
 * binding never changes the version of the stored document.
 */
export function serializeStoryboardAsRead(document: StoryboardDocument): string {
  if (document.schemaVersion !== 1) {
    return `${JSON.stringify(document, null, 2)}\n`;
  }
  const scenes = document.scenes.map((scene) => {
    const anchor = scene.anchor;
    return {
      ...scene,
      anchor:
        anchor.kind === "words"
          ? { startWordId: anchor.startWordId, endWordId: anchor.endWordId }
          : anchor,
    };
  });
  return `${JSON.stringify({ schemaVersion: 1, scenes }, null, 2)}\n`;
}
