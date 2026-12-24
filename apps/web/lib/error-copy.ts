export type ErrorCopy = {
  /** What the user should read: the problem plus the next step. */
  message: string;
  /** The raw API or runtime text, for a details line or a title. */
  detail: string;
};

/*
 * A sentence of the server or of an engine can hold a name of the person, and a
 * name can hold any words. So each pattern is a whole sentence, its fixed start
 * or its fixed end, in lower case. None is a word at any place.
 */

/** The three forms of a too long name: the stat refusal, Node and FFmpeg. */
const NAME_TOO_LONG =
  /^cannot check the export destination: enametoolong$|^enametoolong: name too long, |: file name too long\s*$/m;
/** A sentence without a path and without a quoted name ends this way. */
const NO_FOLDER = /^no folder at |^[^"/]* does not exist\.?$/;
const NO_MEDIA = /^project has no media$|^no media file at |^the project at .+ has no media$/;
const NO_TRANSCRIPT =
  /^no transcript (at |for source |version \d+ for source )|^the project has no transcript\.?$|^[^"/]*transcript[^"/]* not found/;
const ALREADY_EXISTS = /^(a project )?already exists at |^[^"/]* already exists\.?$/;
const MUST_BE_ABSOLUTE = /^[a-z ]*must be (an )?absolute/;
const CANCELLED = /^[a-z ]*cancelled\.?$/;
const DESTINATION_CHANGED = /^the destination changed while the export ran\./;
const PARTIAL_NAME_TAKEN = /^the export was not saved, because something else has the name /;
const TOO_LARGE_TO_SAVE = /^[a-z ]+ is too large to save\./;
const IS_RECORDING = /^this file is a recording of this project\./;
const NO_SPEECH_ENGINE = /^no speech engine is set up|^openai_api_key is not set$/;
const NO_RENDERER = /cannot find (package|module) '@?remotion/;

/**
 * The copy for a refused export request.
 *
 * A 400 is the server's own sentence about this request, such as the output
 * path, so it shows as it is.
 */
export function exportRequestErrorCopy(cause: unknown): ErrorCopy {
  const copy = errorCopyFor(cause);
  if (!(cause instanceof Error) || (cause as { status?: unknown }).status !== 400) {
    return copy;
  }
  // These two have their own copy.
  const text = cause.message.toLowerCase();
  if (text === "project has no media" || NAME_TOO_LONG.test(text)) {
    return copy;
  }
  // The server starts a refusal of the path with the name of its request field.
  // A person reads the label of the field.
  const aboutPath = /^outputPath (?=must )/.test(cause.message);
  const sentence = cause.message
    .replace(/^outputPath (?=must )/, "Output File ")
    .replace(/\.?$/, ".");
  // A second sentence, outside a quoted name, is the server's own next step.
  const step = sentence.replace(/"[^"]*"/g, "").includes(". ")
    ? "Then press Export Video again."
    : aboutPath
      ? "Choose a different path, then press Export Video again."
      : "Change the output file or the settings, then press Export Video again.";
  return {
    message: `The export did not start. ${sentence} ${step}`,
    detail: aboutPath ? sentence : cause.message,
  };
}

/**
 * Maps a failure to a plain message with a next step.
 *
 * Raw API text never stands alone: the known failures become instructions, and
 * the original text stays in `detail` for a tooltip or a details line.
 */
export function errorCopyFor(cause: unknown): ErrorCopy {
  const detail = cause instanceof Error ? cause.message : String(cause);
  const text = detail.toLowerCase();

  if (NAME_TOO_LONG.test(text)) {
    return {
      message: "A file or folder name is too long. Use a shorter name, then try again.",
      detail,
    };
  }

  if (NO_FOLDER.test(text)) {
    return {
      message: "That folder could not be opened. Use Home or Up to keep browsing.",
      detail,
    };
  }

  if (NO_MEDIA.test(text)) {
    return {
      message: "This project has no media yet. Import a take in Ingest.",
      detail,
    };
  }

  if (NO_TRANSCRIPT.test(text)) {
    return {
      message: "This project has no transcript yet. Transcribe it in Ingest.",
      detail,
    };
  }

  if (ALREADY_EXISTS.test(text)) {
    return {
      message: "A project with that name already exists. Choose another name.",
      detail,
    };
  }

  if (MUST_BE_ABSOLUTE.test(text)) {
    return { message: "Choose a folder from the browser.", detail };
  }

  if (CANCELLED.test(text)) {
    return {
      message: "The job was cancelled. Start it again when you are ready.",
      detail,
    };
  }

  // The job record carries only this sentence; the file stayed as it was.
  if (DESTINATION_CHANGED.test(text) || PARTIAL_NAME_TAKEN.test(text)) {
    return { message: `${detail} Press Export Video again.`, detail };
  }

  if (IS_RECORDING.test(text)) {
    return { message: detail.replace(/\.$/, ", then press Export Video again."), detail };
  }

  // The server names the problem and the next step already.
  if (TOO_LARGE_TO_SAVE.test(text)) {
    return { message: detail, detail };
  }

  if (NO_SPEECH_ENGINE.test(text)) {
    return {
      message:
        "No speech engine is set up. Install whisper (see README, Transcription setup) or set OPENAI_API_KEY, then try again.",
      detail,
    };
  }

  if (NO_RENDERER.test(text)) {
    return {
      message:
        "The slide renderer is not installed. Run npm install in tools/remotion, then export again.",
      detail,
    };
  }

  return {
    message: "Something went wrong. Try again, or check the server log.",
    detail,
  };
}
