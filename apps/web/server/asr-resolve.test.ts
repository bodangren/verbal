import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveAsr, takeLanguage, type AsrResolveInput } from "./asr-resolve";

const DATA = path.join(path.sep, "data", "verbal");
const BINARY = path.join(DATA, "bin", "whisper-cli");
const MODELS = path.join(DATA, "models");
const MODEL = path.join(MODELS, "ggml-small.bin");
const TYPHOON_DIR = path.join(MODELS, "typhoon-asr-realtime");
const TYPHOON_FILES = ["encoder.onnx", "decoder.onnx", "vocab.json"].map((name) =>
  path.join(TYPHOON_DIR, name),
);

function input(overrides: Partial<AsrResolveInput> = {}): AsrResolveInput {
  return {
    dataDir: DATA,
    env: {},
    exists: (candidate) => candidate === BINARY || candidate === MODEL,
    list: (dir) => (dir === MODELS ? ["ggml-small.bin"] : []),
    onPath: () => false,
    ...overrides,
  };
}

function typhoonInput(overrides: Partial<AsrResolveInput> = {}): AsrResolveInput {
  return input({
    exists: (candidate) =>
      candidate === BINARY || candidate === MODEL || TYPHOON_FILES.includes(candidate),
    ...overrides,
  });
}

describe("resolveAsr", () => {
  it("finds a local install with no environment variables", () => {
    expect(resolveAsr(input())).toEqual({
      mode: "local",
      binary: BINARY,
      modelPath: MODEL,
      modelName: "small",
      language: "auto",
    });
  });

  it("honours VERBAL_ASR_LANGUAGE", () => {
    expect(resolveAsr(input({ env: { VERBAL_ASR_LANGUAGE: "th" } }))).toMatchObject({
      mode: "local",
      language: "th",
    });
  });

  it("uses a whisper binary found on PATH when no local binary exists", () => {
    const resolved = resolveAsr(
      input({
        exists: (candidate) => candidate === MODEL,
        onPath: (name) => name === "whisper-cli",
      }),
    );

    expect(resolved).toMatchObject({ mode: "local", binary: "whisper-cli" });
  });

  it("prefers env overrides when the paths exist", () => {
    const resolved = resolveAsr(
      input({
        env: {
          VERBAL_WHISPER_BIN: "/custom/whisper-cli",
          VERBAL_WHISPER_MODEL: "/custom/ggml-medium.en.bin",
          VERBAL_ASR_LANGUAGE: "th",
        },
        exists: (candidate) =>
          candidate === "/custom/whisper-cli" || candidate === "/custom/ggml-medium.en.bin",
      }),
    );

    expect(resolved).toEqual({
      mode: "local",
      binary: "/custom/whisper-cli",
      modelPath: "/custom/ggml-medium.en.bin",
      modelName: "medium",
      language: "th",
    });
  });

  it("falls back when an env override does not exist", () => {
    expect(
      resolveAsr(
        input({ env: { VERBAL_WHISPER_BIN: "/missing/bin", VERBAL_WHISPER_MODEL: "/missing/model" } }),
      ),
    ).toMatchObject({ mode: "local", binary: BINARY, modelPath: MODEL });
  });

  it("chooses the best model by tier, then by name", () => {
    const cases: Array<[string[], string]> = [
      [
        ["ggml-base.bin", "ggml-small.bin", "ggml-medium.bin", "ggml-large-v3.bin"],
        "ggml-large-v3.bin",
      ],
      [["ggml-base.bin", "ggml-small.bin", "ggml-medium.bin"], "ggml-medium.bin"],
      [["ggml-base.bin", "ggml-small.en.bin"], "ggml-small.en.bin"],
      [["ggml-base.bin"], "ggml-base.bin"],
      [["ggml-instruct.bin"], "ggml-instruct.bin"],
    ];

    for (const [names, expected] of cases) {
      const resolved = resolveAsr(input({ list: (dir) => (dir === MODELS ? names : []) }));
      expect(resolved).toMatchObject({ mode: "local", modelPath: path.join(MODELS, expected) });
    }
  });

  it("ignores files that are not ggml models", () => {
    const resolved = resolveAsr(
      input({ list: (dir) => (dir === MODELS ? ["README.txt", "ggml-small.bin"] : []) }),
    );

    expect(resolved).toMatchObject({ mode: "local", modelName: "small" });
  });

  it("uses whisper with detection for the auto policy when both engines are installed", () => {
    const resolved = resolveAsr(typhoonInput());

    expect(resolved).toEqual({
      mode: "local",
      binary: BINARY,
      modelPath: MODEL,
      modelName: "small",
      language: "auto",
    });
  });

  it("falls back to whisper when the Typhoon model is incomplete", () => {
    const resolved = resolveAsr(
      input({
        exists: (candidate) =>
          candidate === BINARY ||
          candidate === MODEL ||
          candidate === path.join(TYPHOON_DIR, "encoder.onnx"),
      }),
    );

    expect(resolved).toMatchObject({ mode: "local", modelName: "small" });
  });

  it("honours VERBAL_TYPHOON_MODEL", () => {
    const custom = path.join(path.sep, "custom", "typhoon");
    const resolved = resolveAsr(
      input({
        env: { VERBAL_TYPHOON_MODEL: custom },
        exists: (candidate) =>
          ["encoder.onnx", "decoder.onnx", "vocab.json"].some(
            (name) => candidate === path.join(custom, name),
          ),
      }),
    );

    expect(resolved).toEqual({ mode: "typhoon", modelDir: custom, language: "th" });
  });

  it("still lets VERBAL_ASR=cloud override a local Typhoon model", () => {
    const resolved = resolveAsr(
      input({
        env: { VERBAL_ASR: "cloud", OPENAI_API_KEY: "key" },
        exists: () => true,
      }),
    );

    expect(resolved).toEqual({ mode: "cloud" });
  });

  it("uses the cloud provider when VERBAL_ASR is cloud, even with a local install", () => {
    expect(resolveAsr(input({ env: { VERBAL_ASR: "cloud", OPENAI_API_KEY: "key" } }))).toEqual({
      mode: "cloud",
    });
  });

  it("uses the cloud provider when unset and no local install exists but a key is set", () => {
    const resolved = resolveAsr(
      input({
        env: { OPENAI_API_KEY: "key" },
        exists: () => false,
        list: () => [],
      }),
    );

    expect(resolved).toEqual({ mode: "cloud" });
  });

  it("reports both missing parts when unset and no key is set", () => {
    const resolved = resolveAsr(input({ exists: () => false, list: () => [] }));

    expect(resolved).toEqual({ mode: "none", missing: "both" });
  });

  it("reports a missing binary in explicit local mode", () => {
    const resolved = resolveAsr(
      input({ env: { VERBAL_ASR: "local" }, exists: (candidate) => candidate === MODEL }),
    );

    expect(resolved).toEqual({ mode: "none", missing: "binary" });
  });

  it("reports a missing model in explicit local mode, even with a key", () => {
    const resolved = resolveAsr(
      input({
        env: { VERBAL_ASR: "local", OPENAI_API_KEY: "key" },
        exists: (candidate) => candidate === BINARY,
        list: () => [],
      }),
    );

    expect(resolved).toEqual({ mode: "none", missing: "model" });
  });

  it("does not fall back to cloud in explicit local mode", () => {
    const resolved = resolveAsr(
      input({
        env: { VERBAL_ASR: "local", OPENAI_API_KEY: "key" },
        exists: () => false,
        list: () => [],
      }),
    );

    expect(resolved).toEqual({ mode: "none", missing: "both" });
  });

  it("uses whisper for an explicit non-Thai language with Typhoon installed", () => {
    const resolved = resolveAsr(typhoonInput({ env: { VERBAL_ASR_LANGUAGE: "en" } }));

    expect(resolved).toEqual({
      mode: "local",
      binary: BINARY,
      modelPath: MODEL,
      modelName: "small",
      language: "en",
    });
  });

  it("chooses Typhoon with Thai when whisper is missing in the auto policy", () => {
    expect(
      resolveAsr(
        typhoonInput({
          exists: (candidate) => TYPHOON_FILES.includes(candidate),
          list: () => [],
        }),
      ),
    ).toEqual({
      mode: "typhoon",
      modelDir: TYPHOON_DIR,
      language: "th",
    });
  });

  it("chooses Typhoon for Thai", () => {
    expect(resolveAsr(typhoonInput({ env: { VERBAL_ASR_LANGUAGE: "th" } }))).toEqual({
      mode: "typhoon",
      modelDir: TYPHOON_DIR,
      language: "th",
    });
  });

  it("reports none for a non-Thai language without whisper", () => {
    const resolved = resolveAsr(
      typhoonInput({
        env: { VERBAL_ASR_LANGUAGE: "en" },
        exists: (candidate) => TYPHOON_FILES.includes(candidate),
        list: () => [],
      }),
    );

    expect(resolved).toEqual({ mode: "none", missing: "both" });
  });

  it("carries the requested language on an explicit cloud resolution", () => {
    const resolved = resolveAsr(
      input({
        env: { VERBAL_ASR: "cloud", VERBAL_ASR_LANGUAGE: "en", OPENAI_API_KEY: "key" },
      }),
    );

    expect(resolved).toEqual({ mode: "cloud", language: "en" });
  });

  it("carries the lower-cased language on a cloud fallback", () => {
    const resolved = resolveAsr(
      input({
        env: { VERBAL_ASR_LANGUAGE: "EN", OPENAI_API_KEY: "key" },
        exists: () => false,
        list: () => [],
      }),
    );

    expect(resolved).toEqual({ mode: "cloud", language: "en" });
  });

  it("carries no language on a cloud resolution when the language is auto", () => {
    const resolved = resolveAsr(
      input({
        env: { VERBAL_ASR: "cloud", VERBAL_ASR_LANGUAGE: "auto", OPENAI_API_KEY: "key" },
      }),
    );

    expect(resolved).toEqual({ mode: "cloud" });
  });
});

describe("resolveAsr project language policy", () => {
  it("uses Typhoon for an explicit Thai project when it is installed", () => {
    expect(resolveAsr(typhoonInput({ projectLanguage: "th" }))).toEqual({
      mode: "typhoon",
      modelDir: TYPHOON_DIR,
      language: "th",
    });
  });

  it("uses local whisper with Thai when Typhoon is not installed", () => {
    expect(resolveAsr(input({ projectLanguage: "th" }))).toEqual({
      mode: "local",
      binary: BINARY,
      modelPath: MODEL,
      modelName: "small",
      language: "th",
    });
  });

  it("uses local whisper with English for an English project, never Typhoon", () => {
    expect(resolveAsr(typhoonInput({ projectLanguage: "en" }))).toEqual({
      mode: "local",
      binary: BINARY,
      modelPath: MODEL,
      modelName: "small",
      language: "en",
    });
  });

  it("returns none for an English project with only Typhoon installed and no cloud key", () => {
    expect(
      resolveAsr(
        typhoonInput({
          projectLanguage: "en",
          exists: (candidate) => TYPHOON_FILES.includes(candidate),
          list: () => [],
        }),
      ),
    ).toEqual({ mode: "none", missing: "both" });
  });

  it("uses local whisper with detection for an auto project, ignoring VERBAL_ASR_LANGUAGE", () => {
    expect(
      resolveAsr(typhoonInput({ projectLanguage: "auto", env: { VERBAL_ASR_LANGUAGE: "th" } })),
    ).toEqual({
      mode: "local",
      binary: BINARY,
      modelPath: MODEL,
      modelName: "small",
      language: "auto",
    });
  });

  it("uses Typhoon with Thai for an auto project when whisper is missing", () => {
    expect(
      resolveAsr(
        typhoonInput({
          projectLanguage: "auto",
          exists: (candidate) => TYPHOON_FILES.includes(candidate),
          list: () => [],
        }),
      ),
    ).toEqual({ mode: "typhoon", modelDir: TYPHOON_DIR, language: "th" });
  });

  it("ignores VERBAL_ASR_LANGUAGE for an explicit Thai project", () => {
    expect(
      resolveAsr(typhoonInput({ projectLanguage: "th", env: { VERBAL_ASR_LANGUAGE: "en" } })),
    ).toEqual({ mode: "typhoon", modelDir: TYPHOON_DIR, language: "th" });
  });

  it("ignores VERBAL_ASR_LANGUAGE for an explicit English project", () => {
    expect(
      resolveAsr(typhoonInput({ projectLanguage: "en", env: { VERBAL_ASR_LANGUAGE: "th" } })),
    ).toMatchObject({ mode: "local", language: "en" });
  });

  it("uses a migrated project's VERBAL_ASR_LANGUAGE when it is set", () => {
    expect(
      resolveAsr(
        typhoonInput({ projectLanguage: null, env: { VERBAL_ASR_LANGUAGE: "th" } }),
      ),
    ).toEqual({ mode: "typhoon", modelDir: TYPHOON_DIR, language: "th" });
  });

  it("uses the auto policy for a migrated project when the environment is unset", () => {
    expect(resolveAsr(typhoonInput({ projectLanguage: null }))).toEqual({
      mode: "local",
      binary: BINARY,
      modelPath: MODEL,
      modelName: "small",
      language: "auto",
    });
  });

  it("uses the auto policy for a migrated project with VERBAL_ASR_LANGUAGE auto", () => {
    expect(
      resolveAsr(
        typhoonInput({
          projectLanguage: null,
          env: { VERBAL_ASR_LANGUAGE: "auto" },
          exists: (candidate) => TYPHOON_FILES.includes(candidate),
          list: () => [],
        }),
      ),
    ).toEqual({ mode: "typhoon", modelDir: TYPHOON_DIR, language: "th" });
  });

  it("never returns cloud under localOnly when only a cloud key is installed", () => {
    const resolved = resolveAsr(
      input({
        projectLanguage: "en",
        localOnly: true,
        env: { OPENAI_API_KEY: "key" },
        exists: () => false,
        list: () => [],
      }),
    );

    expect(resolved).toEqual({ mode: "none", missing: "both" });
  });

  it("returns none under localOnly when nothing is installed", () => {
    const resolved = resolveAsr(
      input({
        projectLanguage: "th",
        localOnly: true,
        exists: () => false,
        list: () => [],
      }),
    );

    expect(resolved).toEqual({ mode: "none", missing: "both" });
  });

  it("ignores VERBAL_ASR=cloud under localOnly and uses the local engine", () => {
    const resolved = resolveAsr(
      input({
        projectLanguage: "auto",
        localOnly: true,
        env: { VERBAL_ASR: "cloud", OPENAI_API_KEY: "key" },
      }),
    );

    expect(resolved).toEqual({
      mode: "local",
      binary: BINARY,
      modelPath: MODEL,
      modelName: "small",
      language: "auto",
    });
  });

  it("keeps the cloud fallback without localOnly when no local engine fits", () => {
    const resolved = resolveAsr(
      input({
        projectLanguage: "auto",
        env: { OPENAI_API_KEY: "key" },
        exists: () => false,
        list: () => [],
      }),
    );

    expect(resolved).toEqual({ mode: "cloud" });
  });

  it("carries an explicit Thai project language on a cloud fallback", () => {
    const resolved = resolveAsr(
      input({
        projectLanguage: "th",
        env: { OPENAI_API_KEY: "key" },
        exists: () => false,
        list: () => [],
      }),
    );

    expect(resolved).toEqual({ mode: "cloud", language: "th" });
  });
});

describe("resolveAsr operator cloud mode", () => {
  const cloud = { VERBAL_ASR: "cloud", OPENAI_API_KEY: "key" };

  it("selects cloud with Thai for an explicit Thai project", () => {
    expect(resolveAsr(typhoonInput({ projectLanguage: "th", env: cloud }))).toEqual({
      mode: "cloud",
      language: "th",
    });
  });

  it("selects cloud with English for an explicit English project", () => {
    expect(resolveAsr(typhoonInput({ projectLanguage: "en", env: cloud }))).toEqual({
      mode: "cloud",
      language: "en",
    });
  });

  it("selects cloud with detection for an explicit auto project", () => {
    expect(resolveAsr(typhoonInput({ projectLanguage: "auto", env: cloud }))).toEqual({
      mode: "cloud",
    });
  });

  it("selects cloud with the environment language for a migrated project", () => {
    expect(
      resolveAsr(
        typhoonInput({
          projectLanguage: null,
          env: { ...cloud, VERBAL_ASR_LANGUAGE: "th" },
        }),
      ),
    ).toEqual({ mode: "cloud", language: "th" });
  });

  it("selects cloud with detection for a migrated project without a language", () => {
    expect(resolveAsr(typhoonInput({ projectLanguage: null, env: cloud }))).toEqual({
      mode: "cloud",
    });
  });

  it("passes nothing when the operator mode meets an unsupported language", () => {
    expect(
      resolveAsr(
        typhoonInput({
          projectLanguage: null,
          env: { ...cloud, VERBAL_ASR_LANGUAGE: "fr" },
        }),
      ),
    ).toEqual({ mode: "cloud" });
  });

  it("uses the local Thai engine under localOnly and ignores cloud", () => {
    expect(
      resolveAsr(typhoonInput({ projectLanguage: "th", localOnly: true, env: cloud })),
    ).toEqual({ mode: "typhoon", modelDir: TYPHOON_DIR, language: "th" });
  });

  it("uses local English whisper under localOnly and ignores cloud", () => {
    expect(
      resolveAsr(typhoonInput({ projectLanguage: "en", localOnly: true, env: cloud })),
    ).toEqual({
      mode: "local",
      binary: BINARY,
      modelPath: MODEL,
      modelName: "small",
      language: "en",
    });
  });

  it("uses local whisper with detection for an auto project under localOnly", () => {
    expect(
      resolveAsr(typhoonInput({ projectLanguage: "auto", localOnly: true, env: cloud })),
    ).toEqual({
      mode: "local",
      binary: BINARY,
      modelPath: MODEL,
      modelName: "small",
      language: "auto",
    });
  });

  it("uses local whisper with detection for a migrated project under localOnly", () => {
    expect(
      resolveAsr(typhoonInput({ projectLanguage: null, localOnly: true, env: cloud })),
    ).toEqual({
      mode: "local",
      binary: BINARY,
      modelPath: MODEL,
      modelName: "small",
      language: "auto",
    });
  });

  it("returns none under localOnly when no local engine fits, even with a key", () => {
    expect(
      resolveAsr(
        input({
          projectLanguage: "th",
          localOnly: true,
          env: cloud,
          exists: () => false,
          list: () => [],
        }),
      ),
    ).toEqual({ mode: "none", missing: "both" });
  });
});

describe("takeLanguage", () => {
  it("stores auto for a migrated project with no environment language", () => {
    expect(takeLanguage(null, undefined)).toBe("auto");
    expect(takeLanguage(null, "  ")).toBe("auto");
  });

  it("ignores the environment for an explicit auto project", () => {
    expect(takeLanguage("auto", "th")).toBe("auto");
  });

  it("keeps an explicit project language", () => {
    expect(takeLanguage("th", "en")).toBe("th");
    expect(takeLanguage("en", undefined)).toBe("en");
  });

  it("uses a supported environment language for a migrated project", () => {
    expect(takeLanguage(null, "th")).toBe("th");
    expect(takeLanguage(null, " EN ")).toBe("en");
  });

  it("falls back to auto for an unsupported environment language", () => {
    expect(takeLanguage(null, "fr")).toBe("auto");
  });
});
