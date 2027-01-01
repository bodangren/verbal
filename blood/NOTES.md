# Blood for Verbal's outside needs

Verbal today: TypeScript, vinext, React, FFmpeg subprocesses, SQLite
(`project.db`), an ONNX speech model, whisper transcription, Remotion motion
graphics, a browser UI, packaged for macOS. What Blood offers for each, with
evidence, and what is missing. Checked against Blood 0.0.30
(2027-01-01, `blood 0.0.30 (#b47e811c)`).

## Native window (was: browser UI)

Blood has a native UI (`pkg/ui`) with windows, layout, text, controls and
animation on macOS, Linux and Windows. Evidence: this spike's window renders
the sample transcript words, headless PNG in `build/shot.png` (Linux,
wgpu-native Vulkan). Browser hosting exists as `pkg/ui.web` (WASM); the drum
machine on blood-lang.org runs the same app code on web, macOS and Linux.

Missing for Verbal: a browser is not needed after the port; the native UI is
the target. Video playback surfaces inside the UI are unproven here (external
texture slots exist: `ui.CAP_EXTERNAL_TEX`).

## SQLite (the existing project.db)

Covered. `bsqlite` is a SQLite implementation in Blood; `sql.sqlite` adds a
query layer (`sql.query_as<T>`, `sql.exec`, transactions). Evidence: this
spike reads a real Verbal `project.db` (tables from
`packages/core/src/project-db.ts`) and lists the newest transcript words;
tests cover it. Reading the full Verbal schema and migrating existing project
files is port work, not a missing capability.

## FFmpeg as a subprocess

Spawning processes is covered: `std.sys.Process.run` runs a command and
returns its output (`std.sys.command`, exit status, stdout/stderr). Evidence:
`blood guide std` signature card. There is no first-party FFmpeg binding
(`blood pkg search ffmpeg` finds none), so the port keeps driving the
`ffmpeg`/`ffprobe` binaries as subprocesses, as Verbal does now. The argv-array
safety rule from Verbal (no shell strings) maps directly to `std.sys.command`
argument lists.

## ONNX speech model and whisper

Partial. Blood's FFI can link prebuilt native libraries (`Ffi.archives` with
pinned URL + SHA-256, `Ffi.links` per target, `extern service` for C symbols).
Evidence: `blood guide ffi`. There is no first-party `onnx` or `whisper`
package (`blood pkg search` finds neither). The port would link `onnxruntime`
or `whisper.cpp` through `Ffi.archives`, or keep the model in a subprocess.
This is the least proven need: no model call has been compiled yet.

## Motion graphics (was: Remotion)

Partial. `pkg/motion` covers springs, easing curves and sequences, and
`pkg/ui` has animation (`ui.Cmds.animate`, transitions, canvas). There is no
Remotion-style "render React to video" system, and no timeline/composition
engine. The Verbal preview pipeline (Remotion compositions rendered to frames,
composited by FFmpeg) needs a Blood replacement built on `pkg/ui` canvas or
an offscreen renderer. The headless PNG render in this spike
(`--headless-render`) is the seed of frame export.

## macOS packaging

Mostly covered. `blood build` emits a single native executable for
`macos-arm64` (docs/targets.md, tested in CI), plus `dylib`/`cdylib`/
`staticlib`. A `.app` bundle is then a folder with `Info.plist` and the exe;
no built-in `.app` bundler was found. Code signing and notarization use the
standard macOS tools outside Blood. This directly answers the install
complaint: one binary, no npm, no compiler for the user.

## Root-free Linux setup

A Linux box without root can still build the window. Put Clang 19, the
`wgpu-native` v29 release, and the X11/Wayland/font development headers into
one private prefix, with a small `BLOOD_CC` wrapper script in `prefix/bin`
that adds `-DUI_LINUX_HAS_WGPU=1 -DUI_LINUX_HAS_TEXT=1`, the prefix
`include/`, and the prefix `lib/` (with symlinks for the system libraries).
Blood accepts `prefix/include` as a toolchain header root because the wrapper
sits in `prefix/bin`; Clang's resource headers must live inside that same
prefix (`-resource-dir prefix`). Runtime Vulkan can be any driver, including
the llvmpipe software rasterizer.

## CI schedule note

The daily cron in `.github/workflows/blood.yml` does not run while the
workflow lives only on the orphan branch `blood-spike-ci`: GitHub Actions
runs scheduled workflows from the default branch only. The schedule stays in
the file for when the workflow reaches the default branch; until then, Blood
updates are caught by the push-triggered runs and by `scripts/install_blood.sh`
always installing the latest release and recording the version.

## Versioning note

Per owner decision (2027-01-01): the project follows the most recent Blood
release. No pin. `scripts/install_blood.sh` and the CI workflow install the
latest release each time and print and record the version that ran
(`blood-version.txt` locally, step summary in CI), so a failure can be traced
to a Blood update. Tests (`words_tests.blood`) cover the database read, the
JSON word decoding, time formatting and a real draw pass, so a breaking Blood
update fails loudly.
