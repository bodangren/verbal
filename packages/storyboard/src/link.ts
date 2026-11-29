import { StoryboardError } from "./types";

export const LINK_SCHEME = "verbal:";

/** Pixel rectangle inside the output frame: x, y, width, height. */
export type LinkGeometry = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type LinkTarget =
  | { kind: "time"; seconds: number }
  | { kind: "scene"; sceneId: string }
  | { kind: "word"; wordId: string };

/** A parsed `verbal:` pointing link. */
export type VerbalLink = {
  root: string;
  target: LinkTarget;
  geometry?: LinkGeometry;
};

const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/;
const NON_NEGATIVE_NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
const SELECTOR_KEYS = new Set(["t", "scene", "word", "xywh"]);

function fail(message: string): never {
  throw new StoryboardError("invalid-link", `invalid link: ${message}`);
}

function decode(value: string, field: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return fail(`${field} has a malformed percent escape`);
  }
}

function encode(value: string, field: string): string {
  try {
    return encodeURIComponent(value);
  } catch {
    return fail(`${field} cannot be percent-encoded`);
  }
}

function isAbsoluteRoot(value: string): boolean {
  return value.startsWith("/") || WINDOWS_DRIVE.test(value);
}

function validateRoot(value: string): string {
  if (typeof value !== "string" || value === "") {
    fail("the project root is empty");
  }
  if (value.includes("\0")) {
    fail("the project root contains a null byte");
  }
  if (!isAbsoluteRoot(value)) {
    fail("the project root must be an absolute path");
  }
  return value;
}

function isZeroText(text: string): boolean {
  return text.replace(".", "").replace(/0/g, "") === "";
}

function parseNumberText(text: string, field: string): number {
  if (text === "") {
    fail(`${field} is empty`);
  }
  if (!NON_NEGATIVE_NUMBER.test(text)) {
    fail(`${field} must be a non-negative decimal number`);
  }
  const value = Number(text);
  if (!Number.isFinite(value)) {
    fail(`${field} must be finite`);
  }
  if (value === 0 && !isZeroText(text)) {
    fail(`${field} underflows to zero`);
  }
  return value;
}

function parseNumber(encoded: string, field: string): number {
  return parseNumberText(decode(encoded, field), field);
}

function parseId(encoded: string, field: string): string {
  const value = decode(encoded, field);
  if (value.trim() === "") {
    fail(`${field} is empty`);
  }
  return value;
}

function parseTarget(key: string, value: string): LinkTarget {
  switch (key) {
    case "t":
      return { kind: "time", seconds: parseNumber(value, "time") };
    case "scene":
      return { kind: "scene", sceneId: parseId(value, "scene id") };
    case "word":
      return { kind: "word", wordId: parseId(value, "word id") };
    default:
      return fail(`unknown selector "${key}"`);
  }
}

function parseGeometry(encoded: string): LinkGeometry {
  const parts = decode(encoded, "xywh").split(",");
  if (parts.length !== 4) {
    fail("xywh must have exactly four values");
  }

  const [x, y, width, height] = parts.map((part) => parseNumberText(part, "xywh value"));
  if (width === undefined || height === undefined) {
    return fail("xywh must have exactly four values");
  }
  if (width <= 0 || height <= 0) {
    fail("xywh width and height must be positive");
  }
  if (x === undefined || y === undefined) {
    return fail("xywh must have exactly four values");
  }

  return { x, y, width, height };
}

/** Parses a `verbal:` link. Pure: it never reads the file system. */
export function parseLink(raw: string): VerbalLink {
  if (typeof raw !== "string" || !raw.startsWith(LINK_SCHEME)) {
    fail(`the link must start with ${LINK_SCHEME}`);
  }

  const rest = raw.slice(LINK_SCHEME.length);
  const hash = rest.indexOf("#");
  if (hash < 0) {
    fail("the link has no #selector fragment");
  }

  const rootEncoded = rest.slice(0, hash);
  const fragment = rest.slice(hash + 1);

  if (rootEncoded === "") {
    fail("the project root is empty");
  }
  if (fragment === "") {
    fail("the link has an empty selector fragment");
  }
  if (fragment.includes("#")) {
    fail("the selector fragment must percent-encode #");
  }

  const root = validateRoot(decode(rootEncoded, "the project root"));

  let target: LinkTarget | undefined;
  let geometry: LinkGeometry | undefined;

  for (const part of fragment.split("&")) {
    if (part === "") {
      fail("the link has an empty selector");
    }

    const equals = part.indexOf("=");
    if (equals < 0) {
      fail(`selector "${part}" has no value`);
    }

    const key = part.slice(0, equals);
    const value = part.slice(equals + 1);

    if (!SELECTOR_KEYS.has(key)) {
      fail(`unknown selector "${key}"`);
    }

    if (key === "xywh") {
      if (geometry !== undefined) {
        fail("ambiguous geometry: more than one xywh");
      }
      geometry = parseGeometry(value);
      continue;
    }

    if (target !== undefined) {
      fail("ambiguous target: more than one of t, scene, word");
    }
    target = parseTarget(key, value);
  }

  if (target === undefined) {
    fail("the link has no t, scene, or word selector");
  }

  return geometry === undefined ? { root, target } : { root, target, geometry };
}

function expandExponential(text: string, field: string): string {
  const match = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
  if (match === null) {
    fail(`${field} cannot be formatted as a plain decimal`);
  }

  const integer = match[1] ?? "";
  const fraction = match[2] ?? "";
  const exponent = Number(match[3] ?? "");
  if (!Number.isSafeInteger(exponent)) {
    fail(`${field} cannot be formatted as a plain decimal`);
  }

  const digits = integer + fraction;
  const position = integer.length + exponent;

  if (position <= 0) {
    return `0.${"0".repeat(-position)}${digits}`;
  }
  if (position >= digits.length) {
    return `${digits}${"0".repeat(position - digits.length)}`;
  }

  const whole = digits.slice(0, position);
  const tail = digits.slice(position).replace(/0+$/, "");
  return tail === "" ? whole : `${whole}.${tail}`;
}

function formatNumber(value: number, field: string): string {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(`${field} must be finite`);
  }
  if (value < 0) {
    fail(`${field} must be non-negative`);
  }
  const text = String(value);
  const plain = text.includes("e") || text.includes("E") ? expandExponential(text, field) : text;
  if (!NON_NEGATIVE_NUMBER.test(plain)) {
    fail(`${field} cannot be formatted as a plain decimal`);
  }
  return plain;
}

function formatPositive(value: number, field: string): string {
  const text = formatNumber(value, field);
  if (Number(text) <= 0) {
    fail(`${field} must be positive`);
  }
  return text;
}

function formatId(value: string, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail(`${field} is empty`);
  }
  return encode(value, field);
}

function formatTarget(target: LinkTarget): string {
  switch (target.kind) {
    case "time":
      return `t=${formatNumber(target.seconds, "time")}`;
    case "scene":
      return `scene=${formatId(target.sceneId, "scene id")}`;
    case "word":
      return `word=${formatId(target.wordId, "word id")}`;
    default:
      return fail("the link target kind is unknown");
  }
}

function formatGeometry(geometry: LinkGeometry): string {
  if (typeof geometry !== "object" || geometry === null) {
    fail("geometry must be an object");
  }
  return [
    formatNumber(geometry.x, "xywh x"),
    formatNumber(geometry.y, "xywh y"),
    formatPositive(geometry.width, "xywh width"),
    formatPositive(geometry.height, "xywh height"),
  ].join(",");
}

/** Formats a canonical `verbal:` link. Pure: it never reads the file system. */
export function formatLink(link: VerbalLink): string {
  const root = validateRoot(link.root);
  let fragment = formatTarget(link.target);
  if (link.geometry !== undefined) {
    fragment += `&xywh=${formatGeometry(link.geometry)}`;
  }
  return `${LINK_SCHEME}${encode(root, "the project root")}#${fragment}`;
}
