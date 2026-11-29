import path from "node:path";

/** The stored language of a project. Null marks a migrated project. */
export type AsrProjectLanguage = "th" | "en" | "auto" | null;

export type AsrResolution =
  | { mode: "cloud"; language?: string }
  | { mode: "none"; missing: "binary" | "model" | "both" }
  | {
      mode: "local";
      binary: string;
      modelPath: string;
      modelName: string;
      language: string;
    }
  | {
      mode: "typhoon";
      modelDir: string;
      language: string;
    };

/** Every environment and file-system read is supplied by the caller. */
export type AsrResolveInput = {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  exists: (filePath: string) => boolean;
  list: (dir: string) => readonly string[];
  onPath: (name: string) => boolean;
  /** The project's stored language. Null marks a migrated project. */
  projectLanguage?: AsrProjectLanguage;
  /** True when the caller never allows a paid cloud service. */
  localOnly?: boolean;
};

const MODEL_TIERS = ["large", "medium", "small", "base"];
const TYPHOON_FILES = ["encoder.onnx", "decoder.onnx", "vocab.json"] as const;

/** A complete Typhoon model directory, or undefined when any file is absent. */
function completeTyphoonModel(
  dataDir: string,
  env: Readonly<Record<string, string | undefined>>,
  exists: (filePath: string) => boolean,
): string | undefined {
  const configured = set(env.VERBAL_TYPHOON_MODEL);
  const dir = configured ?? path.join(dataDir, "models", "typhoon-asr-realtime");
  return TYPHOON_FILES.every((name) => exists(path.join(dir, name))) ? dir : undefined;
}

function set(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") {
    return undefined;
  }
  return value.trim();
}

function modelNameOf(fileName: string): string {
  const stem = fileName.replace(/^ggml-/i, "").replace(/\.bin$/i, "");
  return stem.split(".")[0] ?? fileName;
}

function bestModel(files: readonly string[]): string | undefined {
  const candidates = files
    .filter((name) => /^ggml-.*\.bin$/i.test(name))
    .slice()
    .sort();

  for (const tier of MODEL_TIERS) {
    const match = candidates.find((name) => name.toLowerCase().includes(tier));
    if (match !== undefined) {
      return match;
    }
  }

  return candidates[0];
}

function missingOf(binary: string | undefined, model: string | undefined) {
  if (binary === undefined && model === undefined) {
    return "both" as const;
  }
  return binary === undefined ? ("binary" as const) : ("model" as const);
}

/** The language the local engine should use for this project. */
function requestedLanguage(
  projectLanguage: AsrProjectLanguage,
  envLanguage: string | undefined,
): string {
  return takeLanguage(projectLanguage, envLanguage);
}

/**
 * The language a project stores and requests (spec D4).
 *
 * An explicit project language wins, including `auto`, which ignores the
 * environment. A migrated project follows `VERBAL_ASR_LANGUAGE` when it names
 * Thai or English; any other value uses the automatic policy.
 */
export function takeLanguage(
  projectLanguage: AsrProjectLanguage,
  envLanguage: string | undefined,
): "th" | "en" | "auto" {
  if (projectLanguage !== null) {
    return projectLanguage;
  }
  const requested = set(envLanguage)?.toLowerCase();
  return requested === "th" || requested === "en" ? requested : "auto";
}

/** The language a cloud provider receives, or undefined for detection. */
function cloudLanguageOf(
  projectLanguage: AsrProjectLanguage,
  envLanguage: string | undefined,
): string | undefined {
  if (projectLanguage === "th" || projectLanguage === "en") {
    return projectLanguage;
  }
  if (projectLanguage === "auto") {
    return undefined;
  }
  const lowered = envLanguage?.toLowerCase();
  return lowered === undefined || lowered === "auto" ? undefined : lowered;
}

/**
 * The language the operator's cloud mode passes.
 *
 * The cloud engine handles Thai and English only. An automatic or unknown
 * language asks it to detect the language instead.
 */
function operatorCloudLanguage(
  projectLanguage: AsrProjectLanguage,
  envLanguage: string | undefined,
): string | undefined {
  if (projectLanguage === "th" || projectLanguage === "en") {
    return projectLanguage;
  }
  if (projectLanguage === "auto") {
    return undefined;
  }
  const lowered = envLanguage?.toLowerCase();
  return lowered === "th" || lowered === "en" ? lowered : undefined;
}

/**
 * Chooses the speech engine before any audio is read.
 *
 * Local first keeps audio on the machine. An operator cloud choice wins for
 * manual transcription and passes the project language. Otherwise a cloud key
 * is used only when no local engine fits, the user did not ask for local mode,
 * and the caller did not ask for local-only. An explicit project language
 * overrides the environment.
 */
export function resolveAsr(input: AsrResolveInput): AsrResolution {
  const { dataDir, env, exists, list, onPath } = input;
  const projectLanguage = input.projectLanguage ?? null;
  const localOnly = input.localOnly === true;

  const envLanguage = set(env.VERBAL_ASR_LANGUAGE);
  const language = requestedLanguage(projectLanguage, envLanguage);
  const cloudLanguage = cloudLanguageOf(projectLanguage, envLanguage);
  const cloud = (): AsrResolution => ({
    mode: "cloud",
    ...(cloudLanguage === undefined ? {} : { language: cloudLanguage }),
  });
  const operatorLanguage = operatorCloudLanguage(projectLanguage, envLanguage);
  const operatorCloud = (): AsrResolution => ({
    mode: "cloud",
    ...(operatorLanguage === undefined ? {} : { language: operatorLanguage }),
  });

  // The operator mode wins for manual transcription. It never applies to a
  // draft, which resolves with localOnly and keeps audio on the machine.
  if (!localOnly && set(env.VERBAL_ASR) === "cloud") {
    return operatorCloud();
  }

  const explicitLocal = set(env.VERBAL_ASR) === "local";
  const models = path.join(dataDir, "models");

  const configuredBinary = set(env.VERBAL_WHISPER_BIN);
  const installedBinary = path.join(dataDir, "bin", "whisper-cli");
  const binary =
    configuredBinary !== undefined && exists(configuredBinary)
      ? configuredBinary
      : exists(installedBinary)
        ? installedBinary
        : onPath("whisper-cli")
          ? "whisper-cli"
          : undefined;

  const configuredModel = set(env.VERBAL_WHISPER_MODEL);
  let modelPath: string | undefined;
  if (configuredModel !== undefined && exists(configuredModel)) {
    modelPath = configuredModel;
  } else {
    const chosen = bestModel(list(models));
    if (chosen !== undefined) {
      modelPath = path.join(models, chosen);
    }
  }

  const localResolution = (binaryPath: string, chosenModel: string): AsrResolution => {
    const fileName =
      configuredModel !== undefined && chosenModel === configuredModel
        ? path.basename(configuredModel)
        : path.basename(chosenModel);
    return {
      mode: "local",
      binary: binaryPath,
      modelPath: chosenModel,
      modelName: modelNameOf(fileName),
      language,
    };
  };

  const typhoonDir = completeTyphoonModel(dataDir, env, exists);
  const typhoonResolution = (modelDir: string): AsrResolution => ({
    mode: "typhoon",
    modelDir,
    language: "th",
  });

  if (language === "th") {
    if (typhoonDir !== undefined) {
      return typhoonResolution(typhoonDir);
    }
    if (binary !== undefined && modelPath !== undefined) {
      return localResolution(binary, modelPath);
    }
  } else if (language === "auto") {
    // Detection first keeps the environment setting out of the engine choice.
    if (binary !== undefined && modelPath !== undefined) {
      return localResolution(binary, modelPath);
    }
    if (typhoonDir !== undefined) {
      return typhoonResolution(typhoonDir);
    }
  } else if (binary !== undefined && modelPath !== undefined) {
    // An explicit English or other language never runs on Typhoon.
    return localResolution(binary, modelPath);
  }

  if (!localOnly && !explicitLocal && set(env.OPENAI_API_KEY) !== undefined) {
    return cloud();
  }

  return { mode: "none", missing: missingOf(binary, modelPath) };
}
