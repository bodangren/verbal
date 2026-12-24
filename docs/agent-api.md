# Agent API

This is the reference for an agent that controls Verbal from outside the browser. It lists each HTTP route and each `verbal` command.

## Start

1. Install the dependencies with `npm install`.
2. Build the app with `npm run build`.
3. Start the server with `npm run start`. The server listens on `127.0.0.1` only.
4. Run a command with `node tools/cli/verbal.mjs <command>`.

You can also run `npm run --silent verbal -- <command>`. Keep `--silent`, because `npm` prints its own lines without it.

## Command line contract

### Server address

The CLI reads the server address from `--url`, then from `VERBAL_URL`. Without both, it uses `http://127.0.0.1:3000`. `VERBAL_PORT` changes the port of that default.

The address must use `http` or `https`. The host must be `127.0.0.1`, `localhost` or `[::1]`. The address has no user name and no password. The CLI follows no redirect, and it uses no proxy.

The start commands listen on `127.0.0.1`. Thus `[::1]` works only for a server that listens on `::1`.

### Output

Each run prints one JSON line on stdout.

```json
{"ok":true,"data":{}}
{"ok":false,"error":{"code":"http-error","message":"job not found","status":404,"details":{}}}
```

For a success, `data` is the body of the server answer.

For an HTTP answer with status 400 or more, the CLI sets these fields:

| Field | Value |
| --- | --- |
| `code` | The `code` of the body, or `http-error`. |
| `message` | The `message` of the body, or its `error`, or the HTTP status text. |
| `status` | The HTTP status. |
| `details` | Each other field of the body. |

Each other failure has `status: null`, except an answer that is not JSON.

| Code | Cause | Exit |
| --- | --- | --- |
| `invalid-arguments` | A wrong command, argument or option. The CLI sends no request. | 1 |
| `non-local-url` | The server address is not permitted. | 1 |
| `redirect-refused` | The server answered with a redirect. | 1 |
| `output-exists` | The path of `--out` exists. The file keeps its bytes. | 1 |
| `job-failed` | The job failed. `details.job` is the final job. | 2 |
| `job-cancelled` | The job was cancelled. `details.job` is the final job. | 2 |
| `timeout` | A request or a job passed its time limit. For a job, `details.jobId` names it. | 2 |
| `response-too-large` | The answer passed the size limit. `details.limitBytes` holds the limit. | 2 |
| `http-error` | A success status came with a body that is not JSON, or the answer changed the protocol (101). `status` holds that status. | 2 |
| `internal-error` | A fault that the CLI did not expect. | 2 |
| `unreachable` | No server answered, or the connection failed before the answer ended. | 3 |
| `interrupted` | SIGINT or SIGTERM stopped the run. | 130 or 143 |

### Exit codes

| Exit | Meaning |
| --- | --- |
| 0 | Success. |
| 1 | A wrong argument, a refused address or redirect, or an HTTP 4xx answer. |
| 2 | An HTTP 5xx answer, a failed or cancelled job, a limit, or an unreadable answer. |
| 3 | No server answered, or the connection failed. |
| 130, 143 | SIGINT, SIGTERM. |
| 141 | The reader closed stdout before the line was written. No line can reach that reader. |

### Limits

- A request has 60 seconds, from the connection to the last byte.
- `import` has 3600 seconds, because the server reads the whole file before it answers.
- A wait for a job has 3600 seconds. `--timeout <s>` changes it, to at most 604800 seconds (7 days).
- An answer holds at most 64 MiB.

After a `timeout` of a request that changes something, the server can still complete it. Read the state before you send it again.

### Signals

SIGINT (Ctrl-C) and SIGTERM stop the run, not the server. After the first signal, the CLI has 2 seconds to write its one line, and a reader that reads gets the whole line. A signal during the output keeps the exit code of the result. When the line is not written after 2 seconds, the run ends with 130 or 143, and the line is cut or missing. A second signal ends the run at once with the code of the first signal. A job goes on. When the CLI knows the job id, `details.jobId` holds it. Stop the job with `verbal cancel <id>`.

### Jobs

A command that starts a job waits for it. The CLI reads the job once a second.

| Option | Effect |
| --- | --- |
| `--no-wait` | Print the answer of the start request. |
| `--timeout <s>` | Set the time limit of the wait, above 0 and at most 604800 seconds. |
| `--progress` | Write one line to stderr for each change of the job. |

### Paths

Give each project root and each file as an absolute path. Spaces and Thai names are permitted. Put a path with spaces in quotes.

## Commands

### verbal status

`verbal status` calls `GET /api/system`.

### verbal project

- `verbal project create <root> --name <name>` calls `POST /api/projects`.
- `verbal project show <root>` calls `GET /api/projects`.
- `verbal project language <root> th|en|auto` calls `PATCH /api/projects`.

`--name` belongs to `create` only.

### verbal import

`verbal import <root> <file>` calls `POST /api/media/import` with `mode: "copy"`. With `--link`, it sends `mode: "reference"`, and the project points to the file. The file becomes the active media.

### verbal transcribe

`verbal transcribe <root>` calls `POST /api/transcribe` and waits for the job. It accepts `--no-wait` and `--timeout <s>`.

### verbal wait

`verbal wait <jobId>` waits for one job. It accepts `--timeout <s>`. On `done`, `data` is the final job.

### verbal cancel

`verbal cancel <jobId>` calls `DELETE /api/jobs/[id]`.

### verbal jobs

`verbal jobs` calls `GET /api/jobs`.

### Words and keys

A word has a key, `<wordId>@<itemId>`. A repeated word has one key for each place.

A key or a cleanup proposal id belongs to one snapshot: `sequenceId`, `revision` and `transcriptVersion`. A new transcript can give the same key to another word. `verbal words`, `verbal find`, `verbal history`, `verbal cleanup list` and each edit answer print the three values in `data`. An edit changes the items, so take the next keys from its answer (`data.projection`) or from a new read.

### verbal words

`verbal words <root> [--state kept|removed|all] [--out <file>]` calls `GET /api/sequence/words`.

With `--out`, it writes `data` to a new file. The output is then `{"ok":true,"data":{"path":<absolute path>}}`. It never replaces a file. Another `--state` value exits 1 `invalid-arguments` without a request.

### verbal find

`verbal find <root> <phrase>` calls `GET /api/search`. Put a phrase with spaces in quotes.

### verbal history

`verbal history <root>` calls `GET /api/sequence`. `data` is `{sequenceId, revision, transcriptVersion, history}`.

### Edit commands

Each edit command changes the sequence and calls `POST /api/sequence/edit`. `verbal undo` reverses it.

`cut`, `restore`, `move`, `gap`, `paragraph` and `cleanup apply --ids` name an earlier selection. They need `--sequence-id`, `--revision` and `--transcript-version` of the read that gave the keys or ids. Without all three they exit 1 `invalid-arguments` without a request.

`undo`, `redo` and `cleanup apply --categories` (without `--ids`) name no selection. Without the options, the CLI reads `GET /api/sequence` once. When the project has no active source, it then stops with `no-source` (exit 1) and sends no edit.

The CLI sends your values without a change, and it never reads again after a 409.

`--reason <text>` stores why you made the edit. The server trims it. It then has 1 to 200 characters, none below U+0020 and no U+007F.

### verbal cut

Side effects: it cuts words. `verbal cut <root> <from> <to> <snapshot>` cuts the kept words from one key to the other.

### verbal restore

Side effects: it restores words. `verbal restore <root> <from> <to> <snapshot>` restores the removed words from one key to the other.

### verbal move

Side effects: it moves words. `verbal move <root> <from> <to> --before <key> <snapshot>`, or `--end` in place of `--before`.

### verbal gap

Side effects: it inserts silence. `verbal gap <root> <after> <seconds> <snapshot>`, with more than 0 and at most 60 seconds.

### verbal paragraph

Side effects: it changes a paragraph break. `verbal paragraph <root> <at> --on <snapshot>`, or `--off`.

### verbal undo

Side effects: it reverses the last edit. `verbal undo <root>` accepts `--sequence-id` with `--revision`, or neither. It takes no reason.

### verbal redo

Side effects: it applies the last undone edit again. `verbal redo <root>` accepts the options of `verbal undo`.

### verbal cleanup

- `verbal cleanup list <root>` calls `GET /api/cleanup` and changes nothing.
- Side effects of `apply`: it cuts words.
- `verbal cleanup apply <root> --ids <a,b>` or `--categories <a,b>` makes one cut. With both, it takes the intersection.
- With `--ids`, give the three snapshot values that `verbal cleanup list` printed.

## Server rules

### Requests and answers

- Send a JSON body with `Content-Type: application/json`.
- A path field is an absolute path. A `root` or `projectRoot` field names the project folder.
- A body holds at most 1 MiB (1048576 bytes). `PUT /api/storyboard` holds at most 10 MiB. `POST /api/sequence/ops` and `POST /api/sequence/edit` hold at most 256 KiB. `POST /api/takes` holds a larger body for its recording.
- A larger body gives 413. A body that is not JSON gives 400.
- `PUT /api/storyboard` and `POST /api/takes` answer both with `{error}` in JSON. Each other route answers both with text, when the body is sent with `Content-Type: application/json`.
- `PUT /api/storyboard` and `POST /api/takes` read a body only with `Content-Type: application/json`. Another content type gets 400.
- After a 413, send the next request on a new connection.
- A method that a route does not have gives 405 with an `Allow` header and no body.
- Each route answers requests of this computer only. Another request gets 403 with `{error}`, and the server closes the connection.
  - The `Host` header names `127.0.0.1`, `localhost` or `[::1]`, on any port.
  - An `Origin` header, when present, names the same host and port as `Host`.
  - A request with `Sec-Fetch-Site: cross-site` is refused.
  - A request with no `Host` header, or with `Origin: null`, is refused.
  - A later `-H` or `--hostname` option of `start` (`--host` of `dev`) with a network address, or a start of `dist/standalone/server.js` without the npm script, opens Verbal to the network. This check then stops browsers only.

### Error shapes

An error body of a route has one of these shapes: `{error}`, `{code, error}`, `{code, message}` or `{code, revision}`. Some codes add fields. The entry of the route names them.

### Project errors

| Status | Body | Cause |
| --- | --- | --- |
| 400 | `{error}` | A missing or wrong field, a path that is not absolute, an unreadable project, or an unsupported version of the project database. |
| 404 | `{error}` | No project, or no such item. |
| 409 | `{error}` | The item exists already, a conflict, or a storyboard or comments file of a newer version. |
| 410 | `{code: "old-project", error}` | The folder holds a project of an old version. |
| 500 | `{error}` | An unexpected fault. |

### Job record

A job has these fields: `id`, `kind`, `status`, `createdAt`, `updatedAt`, `progress`, `message`, `result`, `error`.

- `status` is `queued`, `running`, `done`, `failed` or `cancelled`.
- `progress` is a number from 0 to 1.
- `kind` is `probe`, `import`, `export`, `transcribe`, `capture`, `generate-video`, `look`, `speech`, `preview`, `animatic` or `playback`.

### Byte ranges

The media routes accept one `Range` header.

- One range in the file gives 206. A range outside the file gives 416.
- A `Range` header that is malformed, or that asks for more than one range, gives 200 with the whole file.

### Media context

Some routes accept a `context` object. A `GET` route takes it as a JSON string. It has these fields:

- `kind`: `recording` or `preview`.
- `sourceId`, `sequenceId`, `scriptRevision`: texts that are not empty.
- `revision`, `transcriptVersion`: whole numbers from 0.
- `storyboardVersion`: storyboard preview, export and animatic need it in a `context` that you send. The other routes can omit it.

Without `context`, a route uses the active recording.

Context errors:

- 404 `no-preview`, `no-transcript` or `no-preview-transcript`.
- 409 `stale-context`, `preview-source-missing` or `preview-sequence-missing`.
- 409 `stale-version` with `document` and `version`: the storyboard changed.
- 422 `unknown-revision`.

### Geometry and brand

`geometry` is `{fps, width, height}`. The default is 30, 1920 and 1080.

A `brand` object has these fields:

- `title`: `{text, subtitle?}`. `text` is required.
- `outro`: an object with `text?` and `subtitle?`. The object is required.
- `contact`: an object with `name?`, `handle?` and `url?`. The object is required.
- `lowerThird`: an object with `name?` and `role?`. The object is required.
- `loudnessLufs`: a number from -40 to 0. It is required.
- `music`: optional or `null`, `{assetPath, volume}`. `assetPath` is relative to the project. `volume` is from 0 to 1.

## System and files

### GET /api/system

- Fields: none.
- Answer: `{node, tools, transcription}`.
  - `tools` is `{ffmpeg, ffprobe}`. Each is `{available, version?, error?}`.
  - `transcription` is `{mode, label, cloud, hint?}`. `mode` is `local`, `cloud` or `none`.
- Errors: 500.
- CLI: `verbal status`.

### GET /api/fs/list

- Query: `path` (a folder; blank or absent means the home folder), `includeFiles` (`1` or `true` adds media files).
- Answer: `{path, parent, entries}`. `parent` is `null` at the root of the file system.
  - An entry is `{name, path, isProject, kind, isMedia?, summary?}`. Hidden entries and files of other types are absent.
  - `summary` is `{name, transcriptWords, hasMedia, createdAt, durationSeconds, oldVersion?, damaged?, error?}`.
- Errors: 400 for a path that is not absolute, 404 for no folder.
- CLI: no CLI command.

## Projects

### POST /api/projects

- Body: `root`, `name` (not blank).
- Answer: 201 `{schemaVersion, id, name, createdAt, language}`. A new project has the language `auto`.
- Errors: 400, 409 when a project exists at `root`.
- CLI: `verbal project create`.

### GET /api/projects

- Query: `root`.
- Answer: `{schemaVersion, id, name, createdAt, media?, language}`.
  - `media` is `{assetPath}` for a copy, or `{externalPath}` for a reference.
  - `language` is `th`, `en`, `auto` or `null`.
- Errors: 400, 404, 410.
- CLI: `verbal project show`.

### PATCH /api/projects

- Body: `root`, `language` (`th`, `en` or `auto`).
- Answer: `{language}`.
- Errors: 400, 404, 410.
- CLI: `verbal project language`.

### GET /api/projects/voice

- Query: `root`.
- Answer: `{voiceId, consentAt}`. Each can be `null`.
- Errors: 400, 404, 410.
- CLI: no CLI command.

### PUT /api/projects/voice

- Body: `root`, `voiceId`, `consent`.
  - `voiceId: null` clears the voice, without `consent`.
  - Another `voiceId` is not blank, has at most 200 characters and no control character. It needs `consent: true`.
- Answer: `{voiceId, consentAt}`.
- Errors: 400, 404, 410, 422 `invalid-voice-id` (also for an absent `voiceId`), 422 `voice-consent-required`.
- CLI: no CLI command.

## Media

### POST /api/media/import

- Side effects: the file becomes the active media of the project. A copy of bytes that the project holds adds no file.
- Body: `projectRoot`, `sourcePath`, `mode` (`reference`; any other value, or none, means `copy`).
- Answer: `{project, import}`.
  - For a copy, `import` is `{mode: "copy", assetPath, absolutePath, hash}`.
  - For a reference, `import` is `{mode: "reference", externalPath}`.
- Errors: 400 (a path fault, a file that is not media, or media without a duration), 404, 410, 500 when the source file does not exist.
- CLI: `verbal import`.

### POST /api/media/probe

- Body: `path`.
- Answer: `{durationSeconds, formatName, sizeBytes, streams}`. The first three can be `null`.
  - A stream has `index`, `kind` and `codec` (can be `null`).
  - It can have `durationSeconds`, `width`, `height`, `sampleAspectRatio`, `displayWidth`, `displayHeight`, `frameRate`, `channels`, `sampleRate`, `rotation`.
- Errors: 400.
- CLI: no CLI command.

### GET /api/media/file

- Query: `root`.
- Answer: the bytes of the active media, with byte ranges.
- Errors: 400, 404 (no project or no media), 410, 416.
- CLI: no CLI command.

### HEAD /api/media/file

- Query: as `GET /api/media/file`.
- Answer: the headers only.
- Errors: as `GET /api/media/file`.
- CLI: no CLI command.

### POST /api/media/playback

- Body: `root`, `sequenceId`, `revision` (a whole number from 0). The source must be a video with a size and a frame rate.
- Answer: 200 `{ready: true, playbackId}` for a cached render, or 202 `{jobId, playbackId}`.
  - The job result is `{outputPath, preset, sequenceId, revision, warnings?}`.
- Errors: 400, 404, 410, 409 `source-changed`, 409 `asset-missing` with `itemId`, 409 `playback-cache-invalid`, 422 `unknown-revision`, 503 without the slide renderer.
- CLI: no CLI command.

### GET /api/media/playback

- Query: `root`, `id` (the `playbackId`).
- Answer: the video bytes, with byte ranges.
- Errors: 400, 404 `unknown-playback`, 410, 416.
- CLI: no CLI command.

### HEAD /api/media/playback

- Query: as `GET /api/media/playback`.
- Answer: the headers only.
- Errors: as `GET /api/media/playback`.
- CLI: no CLI command.

### GET /api/media/animatic

- Query: `root`, `id` (the `animaticId`).
- Answer: the video bytes, with byte ranges.
- Errors: 400, 404 `unknown-animatic`, 410, 416.
- CLI: no CLI command.

### HEAD /api/media/animatic

- Query: as `GET /api/media/animatic`.
- Answer: the headers only.
- Errors: as `GET /api/media/animatic`.
- CLI: no CLI command.

### GET /api/media/speech/[assetId]

- Path: the asset id, 64 hexadecimal characters. Query: `root`.
- Answer: the WAV bytes, with byte ranges.
- Errors: 400, 404 `unknown-asset`, 410, 416.
- CLI: no CLI command.

### HEAD /api/media/speech/[assetId]

- Path: as `GET /api/media/speech/[assetId]`.
- Answer: the headers only.
- Errors: as `GET /api/media/speech/[assetId]`.
- CLI: no CLI command.

### GET /api/media/waveform

- Query: `root`, `width` (default 1200, from 64 to 4096), `height` (default 120, from 16 to 512). A value outside the range moves to its limit.
- Answer: a PNG image.
- Errors: 400, 404, 410.
- CLI: no CLI command.

### POST /api/capture

- Side effects: the capture writes a new file in the `assets` folder of the project and makes it the active media.
- Body: `projectRoot`, `durationSeconds` (above 0, at most 3600), `videoDevice?`, `audioDevice?`.
- Answer: 202 with a `capture` job. The job result is `{outputPath}`.
- Errors: 400, 404, 410.
- CLI: no CLI command.

## Jobs

### GET /api/jobs

- Fields: none.
- Answer: `{jobs}`, a list of job records.
- Errors: 500.
- CLI: `verbal jobs`.

### POST /api/jobs

- Body: `kind` (a job kind).
- Answer: 201 with a `queued` job record. No work starts for this record.
- Errors: 400.
- CLI: no CLI command.

### GET /api/jobs/[id]

- Path: the job id.
- Answer: the job record.
- Errors: 404 `{error: "job not found"}`.
- CLI: `verbal wait`.

### DELETE /api/jobs/[id]

- Path: the job id.
- Answer: the cancelled job record.
- Errors: 404, 409 when the job has ended or publishes its result.
- CLI: `verbal cancel`.

## Transcription

### POST /api/transcribe

- Body: `projectRoot`.
- Answer: 202 with a `transcribe` job record as the body. The job result is `{words}`, the number of words.
- Errors: 400 for a project with no media, 404, 410, 503 with no speech engine.
- CLI: `verbal transcribe`.

### POST /api/transcribe/batch

- Body: `roots` (a list of project folders; it can be empty; a folder counts once), `force?` (`true` transcribes a project again that has a transcript).
- Answer: 202 `{plan, job}`.
  - `plan` is `{items, skipped}`. An item is `{root, action, reason?}`. `action` is `transcribe` or `skip`.
  - `reason` is `transcribed`, `no-media`, `old-project` or `not-a-project`.
  - The job result is `{outcomes}`. An outcome is `{root, status, detail?}`. `status` is `transcribed`, `failed` or `skipped`.
- Errors: 400.
- CLI: no CLI command.

## Sequence and cleanup

### GET /api/sequence

- Query: `root`.
- Answer: `{sequenceId, sourceId, revision, items, paragraphBreaks, projection, transcriptVersion, undo, redo, history, sourceWarning}`.
  - `sequenceId`, `sourceId`, `transcriptVersion`, `sourceWarning` can be `null`.
  - An item has `kind`: `clip`, `removed`, `gap` or `generated`.
  - A `projection` word is `{key, wordId, text, start, end, state, itemId, paragraphStart, origin}`. `key` is `<wordId>@<itemId>`.
  - A `history` entry is `{seq, label, atSeconds, state, reason?}`. `atSeconds` can be `null`.
  - `undo` and `redo` are `{label}` or `null`.
- Errors: 400, 404, 410.
- CLI: `verbal history`.

### GET /api/sequence/words

- Query: `root`, `state?` (`kept`, `removed` or `all`; the default is `all`).
- Answer: `{sequenceId, revision, transcriptVersion, words}`.
  - A word is `{key, wordId, text, start, end, state, paragraphStart, origin, outputSeconds}`.
  - `start` and `end` are source seconds. For `origin: "generated"`, they are seconds in the generated asset.
  - `outputSeconds` is the time in the sequence, before brand cards.
  - A removed word has `outputSeconds: null`.
- Errors: 400 (also `invalid-query` for another `state`), 404, 410.
- CLI: `verbal words`.

### GET /api/search

- Query: `root`, `q` (a phrase that is not blank).
- Answer: `{sequenceId, revision, transcriptVersion, matches}`.
  - A match is `{fromKey, toKey, startSeconds, endSeconds}`, in sequence seconds before brand cards.
  - The search compares lowercase text in the Unicode NFC form and ignores punctuation. It does no other case folding: `Straße` does not match `STRASSE`.
  - A Thai phrase without spaces matches.
  - No match runs across a removed word.
- Errors: 400 (also `invalid-query`), 404, 410.
- CLI: `verbal find`.

### POST /api/sequence/edit

- Side effects: it changes the sequence, as `POST /api/sequence/ops` does. An undo reverses it.
- Body: `root`, `opId` (a UUID), `sequenceId`, `expectedRevision`, `transcriptVersion`, `reason?`, `intent`. The body holds at most 256 KiB.
  - `transcriptVersion` is required. `undo` and `redo` can leave it out. The server checks each value that it gets.
  - The server trims `reason`. It then has 1 to 200 characters, none below U+0020 and no U+007F. `undo` and `redo` take no reason.
- `intent` is one of these. Each key comes from `GET /api/sequence/words`.
  - `{kind: "cut", from, to}`: the kept words of the range.
  - `{kind: "restore", from, to}`: the removed words of the range.
  - `{kind: "move", from, to, before}`: the kept words of the range. `before` is a key, or `null` for the end.
  - `{kind: "gap", after, seconds}`: silence after a kept word, more than 0 and at most 60 seconds.
  - `{kind: "paragraph", at, on}`: a paragraph break at a kept recorded word.
  - `{kind: "cleanup", proposalIds?, categories?}`: one cut of cleanup proposals. Give one list or both.
  - `{kind: "undo"}` and `{kind: "redo"}`.
- An edit keeps to the named words. The route refuses it with 422 `inexact-edit` when it would do more, or act at another place:
  - A generated clip moves only as a whole. A gap or moved words cannot go between two of its words.
  - Words with overlapping times can go only together.
  - A whole generated clip can be moved and cut.
- The checks run in this order:
  1. The body, the fields of the intent and the reason (400). A known `opId` with a wrong body gets 400 too.
  2. A known `opId` applies nothing and answers with `replayed: true`.
  3. The three snapshot values (409).
  4. The keys and the edit (404, 400 `invalid-range`, 422).
  5. The write, which checks the three values again.
- Answer: as `POST /api/sequence/ops`.
- Errors:
  - 400 `invalid-request`, `invalid-intent`, `invalid-range` (`from` after `to`) or `invalid-reason`.
  - 404 `unknown-word` with `key`.
  - 409 `stale-sequence` with `sequenceId`, `stale-revision` with `revision`, or `stale-transcript` with `transcriptVersion`. Each is the value that the server read.
  - 422 `empty-edit` (the edit changes nothing), `inexact-edit`, `invalid-intent` (the words cannot take the edit) or `invalid-operation`.
  - 422 `no-source` when the project has no active source.
  - 404 with no project, 410.
- CLI: `verbal cut`, `restore`, `move`, `gap`, `paragraph`, `undo`, `redo`, `cleanup apply`.

### POST /api/sequence/ops

- Body: `root`, `opId` (a UUID), `sequenceId`, `expectedRevision` (a whole number from 0), `op`, `reason?`, `transcriptVersion?`.
  - `reason` follows the rule of `POST /api/sequence/edit`. A bad reason gives 400 `invalid-reason`. `undo`, `redo` and `jump` take no reason.
  - With `transcriptVersion`, another transcript version gives 409 `stale-transcript`. This applies to each `op`, also `undo`, `redo` and `jump`.
- `op` is one of these:

| `kind` | Other fields of `op` |
| --- | --- |
| `cut` | `targets`, `card?`, `cleanup?` |
| `restore` | `targets` |
| `swap` | `restore`, `cut`, `card?` (the two lists can be empty) |
| `move` | `targets`, `to` |
| `insertGap` | `at`, `seconds` (above 0, at most 60) |
| `setParagraphBreak` | `atSeconds` (from 0), `on` (a boolean) |
| `punchIn` | `targets`, `assetId`, `heardId`, `transcriptVersion`, `heardSettingsHash`, `text`, `cover` (`auto` or `keep-picture`), `card?` |
| `undo` | none |
| `redo` | none |
| `jump` | `targetSeq` (the `seq` of a history entry, from 1) |

- `targets` is a list with one target or more. A target is `{itemId}` or `{itemId, inSeconds, outSeconds}`, with `inSeconds` below `outSeconds`.
- A point (`to`, `at`) is `{itemId}`, `{itemId, atSeconds}` or `null` for the end.
- A `card` is `{takeId, scriptRevision, beatId, attemptIndex?}`.
- `cleanup` is `{transcriptVersion, proposalIds}`, with one distinct id or more. Do not send it with a `card`.
- Answer: the view of `GET /api/sequence`. A repeated `opId` applies nothing and adds `replayed: true`.
- Errors:
  - 409 `{code: "stale-revision", revision}`.
  - 409 `{code, message}`: `heard-not-ready`, `heard-expired`, `heard-mismatch`, `stale-transcript`, `asset-missing`, `card-changed`. `stale-transcript` for the `transcriptVersion` of the request or of `cleanup` adds `transcriptVersion`.
  - 422 `{code, message}`: `invalid-operation`, `nothing-to-undo`, `nothing-to-redo`, `no-source`, `limit-duration` (heard audio over 10 seconds, or more than 30 seconds of material replaced).
  - 400, 404, 410.
- CLI: no CLI command.

### GET /api/cleanup

- Query: `root`.
- Answer: `{sequenceId, revision, transcriptVersion, proposals, audioFixes}`.
  - A proposal is `{id, category, fromIndex, toIndex, confidence, reason, cover}`. The indexes are inclusive word positions in the recorded transcript.
  - `category` is `stutter`, `filler`, `dead-air`, `false-start` or `repetition`.
  - `audioFixes` is an empty list in this version.
- Errors: 400, 404 with no transcript, 410.
- CLI: `verbal cleanup list`.

### POST /api/cleanup/freeze

- Body: `root`.
- Answer: `{master, revision}`. `master` holds `removedWordIds`, `cutList`, `anchorWords`, `masterDurationSeconds`, `fingerprint` and `legacyEligible`.
- Errors: 400, 404, 410.
- CLI: no CLI command.

## Storyboard, look and export

### GET /api/storyboard

- Query: `root`.
- Answer: `{document, version}`. `version` is a SHA-256 of the document. A project without a storyboard gives an empty document.
- Errors: 400, 409 for a storyboard of a newer version.
- CLI: no CLI command.

### PUT /api/storyboard

- Body: `root`, `expectedVersion` (the `version` that you read: 64 lowercase hexadecimal characters), `document`. The body holds at most 10 MiB.
  - `document` is `{schemaVersion, scenes}`. The present `schemaVersion` is 2.
  - A scene is `{id, anchor, visual, layer, assetId?, template?, props?, transition?, locked?, disabled?}`.
  - `visual` is `talk`, `slide`, `static`, `generated-image` or `generated-video`. `layer` is `full-frame`, `speaker-inset` or `side-by-side`.
  - A `static` scene needs `assetId`. A `slide` scene needs `template` or `assetId`.
  - A word anchor is `{kind: "words", sourceId, transcriptVersion, startWordId, endWordId}`. An empty `sourceId` with version 0 is not bound yet.
  - A beat anchor is `{kind: "beats", scriptRevision, startBeatId, endBeatId, startTokenIndex?, endTokenIndex?}`.
- Answer: `{document, version}`.
- Errors: 400 `invalid-version`, 400 for a wrong document (also reversed tokens in one beat), 404, 410, 409 for a newer version, 409 `stale-version` with `document` and `version`, 422 `invalid-anchor` (beats in reversed order).
- CLI: no CLI command.

### POST /api/storyboard/preview

- Body: `root`, `tier?` (`full`; else `fast`), `version?` (a whole number, default 1), `includeBrand?` (default `true`), `geometry?`, `brand?`, `context?` (with `storyboardVersion`).
  - A `geometry` value that is not valid takes its default. Without `brand`, the title is the project name.
- Answer: `{tier, version, storyboardHash, scenes, output?, droppedCues}`.
  - A scene is `{sceneId, visual, startSeconds, endSeconds, source}`. `source` is `cached`, `render`, `placeholder`, `asset` or `talk`. A scene can have `playSeconds`, `hash`, `directory`, `assetId`, `request`, `placeholderText` and `previewLayout`.
  - `output` is present for a preview context. It is `{steps, totalFrames, fps}`. A step is `{kind, id, role?, label?, startSeconds, endSeconds, startFrame, endFrame}`. `kind` is `preview-card`, `brand` or `scene`.
  - A `droppedCues` entry is `{sceneId, path, reason}`.
- Errors: 400, 404, 410, 409 for a newer version, the context errors, 422 `storyboard-version-required` or `unresolved-anchor` (with `sceneIds`, `reasons`).
- CLI: no CLI command.

### Replace a file at the output path

`POST /api/storyboard/export` and `POST /api/export` ask before they replace a file.

1. Send the export request.
2. When a file is at the output path, the server answers 409 `{code: "destination-exists", error, token, outputPath}`. No job starts.
3. To replace that file, send the same body again, with `replaceToken` set to `token`.

- `outputPath` in the answer is the path that the export writes. The preset sets the extension, and a preview export changes the file name.
- A `token` names the file as it is now. When the file changes, the old token gets 409 with a new token.
- When no file is at the output path, send no token: the server answers 202. It ignores a `replaceToken` there.
- A `replaceToken` that is not a string gets 400 `replaceToken must be a string`. `null` is not a string.
- The job checks the output path again before it publishes. When a file appeared, changed or disappeared, the job fails, and the export does not replace the file.
- Only one job at a time publishes to one output path. A second job waits, then makes the same check. No render waits.
- The server sends this 409 after each other check of the request.

### Output paths that an export refuses

Both export routes answer 400 with `{error}`, and no job starts. The checks of the path run also without a token. The "sent path" is the `outputPath` of your request. The "written path" is the file that the export writes: the preset sets the extension, and a preview export changes the file name. The column "Reads" says which of the two a check reads.

| The output path | Reads | `error` |
|---|---|---|
| is a project document, also through a link | sent and written | `outputPath must not be a project document` |
| is in the folder `takes` or `assets` of the project, also through a link | sent and written | `Verbal keeps your recordings in this folder. Choose another folder.` |
| is a file that a source of the project names, also through a symbolic or a hard link | sent and written | `This file is a recording of this project. Choose another name.` |
| has a provenance file that a source of the project names (storyboard export only) | written only | `This file is a recording of this project. Choose another name.` |
| is a folder | written only | `Verbal cannot save the export as "<name>", because that name is a folder.` |
| is a special file, such as a named pipe | written only | `Verbal cannot save the export as "<name>", because that name is not an ordinary file.` |
| cannot be read | each path that a check reads | `cannot check the export destination: <code>` |
| has more than 4096 characters | sent | `outputPath must be at most 4096 characters` |

So a folder at the sent path is not refused when the export writes another path. Example: with the preset `web-h264`, the sent path `out.mov` names a folder, and the export writes `out.mp4`.

- The project documents are `project.json`, `project.db`, `project.db-wal`, `project.db-shm` and `storyboard.json` of the project in the request.
- A file with the same name in another folder is allowed. Each other folder is allowed, also the project folder and `exports`.
- `<name>` is the file name, without its folder.
- A written path that is an input file of the export gets 400 with the text of that check.
- Each source of the project counts, also a source that is not the active one. A `replaceToken` does not change this answer.
- A source whose file is missing does not stop an export to another file. Its own path stays refused.
- The job reads the sources again before it publishes. When the output file or its provenance file is then a recording, the job fails and replaces no file.
- A provenance file is `<written path>.provenance.json`.
- Each path field of a request has the same limit of 4096 characters.

### The check of a joined video

A storyboard export, and a plain export with generated clips, check the joined video before it replaces a file. ffprobe reads the packets and decodes nothing. The length is the end of the last packet, not the length in the header.

- The job fails and keeps the old files in these cases: the file cannot be read, it holds no picture, it holds no length, or the length is more than 1 s from the plan.
- The job also fails and keeps the old files when the file holds damaged data: a packet has the corrupt mark, or ffprobe reports a read error. The `error` is `The check of the export found damaged data, so Verbal did not replace any file. Try again.`
- When the frame count differs from the plan by more than 0.1 s of picture, the job ends `done` with a warning: `The picture has <n> fewer frames than planned. Look at the cuts before you publish.` The text says `more` for too many frames.
- A plain export with generated clips also fails when the header length is more than one frame from the plan.

### POST /api/storyboard/export

- Side effects: a successful export writes the output file and its provenance file, `<output>.provenance.json`. It replaces an output file only with `replaceToken`. It replaces the file at the provenance path only when its text is exactly what Verbal writes: the known fields, each with its right type, no other field, in the layout of Verbal. The order of the fields does not count. It then asks no question. Each other entry at that path stays: a link, a folder, another file, a provenance file with an added field or a changed layout, or a file that Verbal cannot read. One exception: when Verbal cannot resolve the entry (for example a link to itself), it cannot tell if it is a recording. The export then answers 400 `cannot check the export destination: <code>` before a job starts, and changes nothing. A preview export changes the file name to `preview-<short source id>` in the same folder. The preset sets the extension. Read the path from the job result.
- Body: `root`, `outputPath`, `preset?`, `sequenceId`, `revision` (a whole number from 0), `brand`, `includeBrand?`, `geometry?`, `context?` (with `storyboardVersion`, and the same sequence and revision), `replaceToken?`.
  - `preset` is `web-h264` (default), `webm-vp9` or `archive-h264`. An unknown name means `web-h264`.
- Answer: 202 with an `export` job. The job result is `{outputPath, manifestPath?, files, sequenceId, revision, warnings?}`. `files` is a number. `warnings` is a list of sentences.
- Before the job replaces anything, it checks the joined video. See [The check of a joined video](#the-check-of-a-joined-video). Read `warnings` in the job result before you publish the video.
- When the video is saved and the provenance file cannot be saved, the job ends `done`. It has a warning and no `manifestPath`.
- When the entry at the provenance path stays, the job also ends `done` with no `manifestPath`. The warning is `The export was saved. Verbal did not write the provenance file <name>, because something else has that name, or Verbal could not check it. Move it, or export with another name.`
- Errors:
  - 400 for a wrong brand, an audio preset, no media, a scene that cannot be exported, no renderable scene, or [an output path that an export refuses](#output-paths-that-an-export-refuses).
  - 404, 410, 409 for a newer version.
  - 409 `source-changed` or `asset-missing`, and the context errors.
  - 409 `destination-exists` with `token` and `outputPath`.
  - 422 `unresolved-anchor` or `storyboard-version-required`.
  - 503 without the slide renderer.
- CLI: no CLI command.

### POST /api/export

- Side effects: a successful export writes the output file. It replaces a file only with `replaceToken`. The preset sets the extension, so read the path from the job result.
- Body: `projectRoot`, `outputPath`, `preset?`, `sequenceId`, `revision` (a whole number from 0), `replaceToken?`.
  - `preset` is `web-h264` (default), `webm-vp9`, `archive-h264` or `podcast-audio`. An unknown name means `web-h264`.
- Answer: 202 with an `export` job. The job result is `{outputPath, preset, sequenceId, revision, warnings?}`.
- Errors: 400 (also for [an output path that an export refuses](#output-paths-that-an-export-refuses)), 404, 410, 409 `source-changed` or `asset-missing`, 409 `destination-exists` with `token` and `outputPath`, 422 `unknown-revision`, 503 without the slide renderer.
- CLI: no CLI command.

### POST /api/storyboard/animatic

- Body: `root`, `context` (`kind: "preview"` with `storyboardVersion`), `brand?`, `includeBrand?` (a boolean, default `true`), `geometry?`. Without `brand`, the title is the project name.
- Answer: 200 `{ready: true, animaticId}`, or 202 `{jobId, animaticId}`. The preset is `web-h264`.
  - The job result is `{outputPath, manifestPath, files, sequenceId, revision}`.
- Errors: 400, 404, 410, 409 `animatic-cache-invalid`, the context errors, 422 `animatic-preview-required` or `storyboard-version-required`, and the export errors.
- CLI: no CLI command.

### POST /api/storyboard/generate-image

- Side effects: without `dryRun`, this request can spend money. It stores the image, and sets it on the scene when the scene still exists.
- Body: `root`, `sceneId` (a `generated-image` scene), `prompt`, `width?`, `height?` (from 1 to 2048, default 1024), `dryRun?`.
- Answer: with `dryRun: true`, `{estimate, provider}`. Else `{assetId, cost, document}`. A 200 does not prove that a scene has the image. Check the scene in `document` before you use it.
- Errors: 400, 404, 410, 409, 502 when the provider fails or a size is outside its range, 503 without `OPENAI_API_KEY`.
- CLI: no CLI command.

### POST /api/storyboard/generate-video

- Side effects: without `dryRun`, this request can spend money. The server stores the video, and sets it on the scene when the scene still exists.
- Body: `root`, `sceneId` (a `generated-video` scene), `prompt`, `durationSeconds` (from 1 to 60), `width?`, `height?` (default 1280 and 720), `dryRun?`.
- Answer: with `dryRun: true`, `{estimate, provider}`. Else 202 with a `generate-video` job. The job result is `{assetId}`. A provider fault fails the job.
  - `done` means that the video is stored. The scene gets it after that. Before an export, read the storyboard and check that the scene has this `assetId`.
- Errors: 400, 404, 410, 409, 503 without `OPENAI_API_KEY`.
- CLI: no CLI command.

### POST /api/storyboard/prune

- Side effects: with `apply: true`, the server deletes each asset in `plan.prune`, file and record. You cannot undo this. Without `apply`, it deletes nothing.
- Body: `root`, `apply?`.
- Answer: `{plan, deleted}`. `plan` is `{keep, retained, prune}`, lists of asset ids. `deleted` is empty without `apply`.
  - `prune` holds generated assets that nothing uses and that are older than 24 hours.
- Errors: 400, 404 (also without a storyboard), 410, 409 for a newer version.
- CLI: no CLI command.

### POST /api/look

- Body: `root`, `sceneId` (a slide scene with a template), `geometry?`, `context?`, and at most one of these:
  - `cueWordId` (a source word id).
  - `cueBeatId` with `cueScriptRevision` and `cueTokenIndex?` (from 0).
  - `seconds` (from the start of the scene, from 0). Without a selector, the server uses 0.
  - `geometry` needs a positive `fps`, and whole numbers from 2 for `width` and `height`.
- Answer: 202 with a `look` job. The job result is `{sceneId, frame, seconds, cueWordId, fps, width, height, path, cached, firstPictureMs, hash}`. `path` is a PNG file.
- Errors:
  - 400, 410.
  - 404 `unknown-scene`, or no transcript.
  - 409 for a newer version, and the context errors.
  - 422 `unsupported-scene`, `unresolved-anchor` (with `sceneIds`, `reasons`), `no-scene-slice`, `unknown-cue-word`, `cue-not-in-scene` or `out-of-range`.
  - 501 or 503 without a renderer for single frames.
- CLI: no CLI command.

### GET /api/resolve

- Query: `root`, and exactly one of `t` (output seconds), `scene` or `word`. Optional:
  - `xywh`: four numbers with commas. The width and the height are above 0.
  - `fps` (default 30), `includeBrand` (`true` by default), `brand` (JSON), `context` (JSON).
- Answer: one of these:
  - `{t, sceneId, sceneIndex, sceneStart, sceneEnd, wordIds, sequenceItemId, cueWordIds, unresolvedScenes?, link}`.
  - `{brand, t, start, end, link}`.
  - `{preview, t, start, end, link}`.
- Errors: 400, 404 `out-of-range`, `unknown-scene`, `unknown-word` or `no-scenes`, 410, 409 for a newer version, the context errors, 422 `unresolved-anchor` (with `sceneIds`, `reasons`).
- CLI: no CLI command.

### GET /api/comments

- Query: `root`, and `brand?`, `fps?`, `includeBrand?`, `context?` as for `GET /api/resolve`.
- Answer: `{schemaVersion, comments}`. A comment is `{id, text, anchor, createdAt, resolved?, link, status, resolution, errorCode, error}`.
  - `status` is `resolved` or `unresolved`. An anchor fault of one comment is in its `errorCode` and `error`.
- Errors: 400, 404, 410, 409 for a newer version, the context errors, 422 `preview-read-only` for a preview context.
- CLI: no CLI command.

## Script, takes and preview

### GET /api/script

- Query: `root`.
- Answer: `{script}`.
- Errors: 400, 404, 410.
- CLI: no CLI command.

### PUT /api/script

- Body: `root`, `script` (at most 200000 characters), `settings?` (an object; without it, the saved settings stay).
- Answer: `{script, scriptRevision, settingsHash}`.
- Errors: 400, 404, 410.
- CLI: no CLI command.

### POST /api/script

- Body: as `PUT /api/script`.
- Answer: as `PUT /api/script`.
- Errors: as `PUT /api/script`.
- CLI: no CLI command.

### GET /api/takes

- Query: `root`.
- Answer: `{takes}`. A take is `{id, fileName, createdAt, durationSeconds, draft?}`. `draft` is `{step, error, code, sourceId, firstRevision, lastRevision, running}`.
- Errors: 400, 404, 410.
- CLI: no CLI command.

### POST /api/takes

- Side effects: the server stores the recording and can replace an earlier upload with the same `takeId`, even when it returns 422 for invalid markers.
- Body: `root`, `takeId`, `durationSeconds`, `recordedSeconds`, `script`, `markers`, `language?`, `dataBase64`.
  - `takeId`: from 1 to 64 lowercase letters, digits and `-`. It starts with a letter or a digit.
  - `durationSeconds`, `recordedSeconds`: above 0, at most 3600.
  - `script`: at most 100000 characters, from 1 to 2000 beats.
  - `markers`: at most 10000. A marker is `{kind, beatId, attempt, recordedSeconds}`. `kind` is `start`, `next` or `retry`.
  - `language`: `th`, `en`, `auto` or `null`. `dataBase64`: the recording in base64.
  - The whole body holds at most 536870888 bytes. That is about 384 MiB of recording. A larger body gives 413.
- Answer: 202 with the job of the draft. A `done` job can hold `result.status: "failed"`, so read it.
  - `result.status` is `drafted`, `skipped`, `superseded` or `failed`.
- Errors: 400, 404, 410, 413 `{error}`, 422 `{error}` for wrong markers.
- CLI: no CLI command.

### GET /api/takes/cards

- Query: `root`, `takeId`.
- Answer: `{takeId, sourceId, sequenceId, revision, language, transcriptVersion, cards}`. `sourceId`, `sequenceId`, `language` and `transcriptVersion` can be `null`.
- Errors: 400, 404, 410, 422 `invalid-script` or `invalid-markers`.
- CLI: no CLI command.

### POST /api/takes/cards

- Body: `root`, `takeId`, `scriptRevision`, `beatId`, `sequenceId`, `expectedRevision` (a whole number from 0). It keeps one card.
- Answer: as `GET /api/takes/cards`.
- Errors: 400, 404, 410, 409 `stale-revision` with `revision`, 422 `{code, message}`: `invalid-operation`, `invalid-script` or `invalid-markers`.
- CLI: no CLI command.

### POST /api/takes/retry

- Body: `root`, `takeId`, `action` (`retry` or `open`), `expectedActiveSourceId?`.
  - `open` makes the draft of the take the active recording. With `expectedActiveSourceId` (a text or `null`), it first compares the active source.
- Answer: for `open`, `{sourceId}`. For `retry`, 202 with the job of the draft. A draft job that runs already is that job.
  - A `done` job can hold `result.status: "failed"`.
- Errors: 400, 404, 409 when the active source changed, 410.
- CLI: no CLI command.

### GET /api/preview/pointer

- Query: `root`.
- Answer: `{sourceId, sequenceId, revision, transcriptVersion, scriptRevision, previewIdentity, createdAt}`.
- Errors: 400, 404 (no project), 404 `no-preview`, 409 `preview-sequence-missing`, 410.
- CLI: no CLI command.

### POST /api/preview/quote

- Body: `root`, `language` (`th` or `en`), `scriptRevision?`, `beats?` (`{beatId, text, settings?}`), `settings?`.
  - The server quotes the saved script. A `scriptRevision` or `beats` that you send must match it.
- Answer: a speech quote, as `POST /api/speech/quote`, with the `scriptRevision` and `beats` of the saved script.
- Errors: the speech errors, also 422 `empty-script` and 409 `stale-preview-script`.
- CLI: no CLI command.

### POST /api/preview/build

- Side effects: the job publishes a new preview.
- Body: `root`, `language` (`th` or `en`), `scriptRevision`, `beats` (`{beatId, text, settings?}`), `settings?`, `quoteId?` (a quote id, or `all-cached`).
  - The script, settings and beats must match the saved script. The audio of each beat must exist already.
- Answer: 202 `{jobId}`. The job result is `{sourceId, sequenceId, transcriptVersion, model, loudnessLufs, loudnessCapped, loudnessKind}`.
- Errors: the speech errors, also 409 `stale-preview-script`, `quote-stale` or `speech-not-ready`, and 503 `preview-build-unavailable`.
- CLI: no CLI command.

## Speech

`settings` holds `model?`, `speed?` (from 0.5 to 2, default 1), `volume?` (above 0, at most 10, default 1), `pitch?` (from -12 to 12, default 0) and `emotion?` (only for a model that has it). The `settings` of one beat holds only `speed` and `emotion`. One beat is one sentence of at most 25 words.

Speech-specific errors use `{code, error}`. Project and provider failures use the common error shapes. The speech errors are:

- 400, 404, 410 project errors.
- 422: `language-required`, `invalid-request`, `invalid-target`, `empty-script`, `empty-text`, `voice-missing`, `quote-mismatch`, `limit-words`, `limit-sentences`, `limit-duration`, `card-unvalidated`.
- 409: `live-disabled`, `pricing-missing`, `voice-consent-missing`, `language-not-approved`, `text-not-approved`, `stale-preview-script`, `quote-stale`, `quote-used`, `quote-expired`, `request-in-progress`, `speech-not-ready`, `stale-revision`, `stale-transcript`, `context-mismatch`.
- 503 `{error}` without a speech API key.

### POST /api/speech/quote

- Body: `root`, `purpose` (`preview` or `punch-in`), `language` (`th` or `en`), `settings?`.
  - For `preview`: `scriptRevision`, `beats` (`{beatId, text, settings?}`). They must match the saved script.
  - For `punch-in`: `text` (one sentence, at most 25 words), `sequenceId`, `expectedRevision`, `transcriptVersion`, `targets` (at most 30 seconds, with a recorded word). A request with `card` gives 422 `card-unvalidated`.
- Answer: `{quoteId, state, parts, characters, priceCents, priceUsd, currency, pricingRevision, model, voiceId, voiceConsentAt, expiresAt, cached, liveEnabled, scriptRevision, beats, liveNotice, breakdown}`.
  - `state` is `quoted` or `all-cached`. A quoted quote ends after 15 minutes.
  - For `all-cached`, `quoteId` and `expiresAt` are `null`. Do not confirm it.
  - `scriptRevision` and `beats` are `null` on this route.
  - A part is `{ordinal, requestKey, characters, priceCents, cached, assetId, durationSeconds}`.
- Errors: the speech errors.
- CLI: no CLI command.

### POST /api/speech/confirm

- Side effects: this request can spend money.
- Body: `root`, `quoteId`, `confirmationId`.
  - The same `confirmationId` for a quote gives the same answer again. Another one gives 409 `quote-used`.
- Answer: 200 `{ready: true, parts}`, or 202 `{jobId, requestKeys, confirmedPriceCents}`. The job result is `{requestKeys, assets, charged}`.
- Errors: the speech errors.
- CLI: no CLI command.

### POST /api/speech/hear

- Body: `root`, `language`, `text`, `sequenceId`, `expectedRevision`, `transcriptVersion`, `targets`, `card?`, `settings?`.
  - `text` is one sentence of at most 25 words. `targets` cover at most 30 seconds, with a recorded word.
  - The cached audio must be ready and last at most 10 seconds. This request does not synthesize speech.
- Answer: 202 `{jobId, heardId, heardSettingsHash}`. The job result is `{heardId, assetId, providerAssetId, durationSeconds, words, roomTone}`.
- Errors: the speech errors, 503 `preview-build-unavailable`.
- CLI: no CLI command.

### GET /api/speech/recorded

- Query: `root`, `jobId`.
- Answer: `{recordedPriceCents}`, a number or `null`.
- Errors: 400, 404, 410.
- CLI: no CLI command.
