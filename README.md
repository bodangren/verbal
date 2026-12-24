# Verbal

Local-first transcript-driven video editing. See `DESIGN.md` for the product and `AGENTS.md` for development rules.

## Use Verbal from another computer

You can run Verbal on a main computer and use it in the browser of another computer. A browser gives camera and microphone only on `localhost` or HTTPS. A plain HTTP address of the local network thus does not work for recording. Use an SSH tunnel.

1. On the main computer, build the app with `npm run build`.
2. On the main computer, start the server:

   ```sh
   npm run start
   ```

   The server listens on `127.0.0.1` only. Verbal answers requests of this computer only, directly or through an SSH tunnel. A later `-H` or `--hostname` option of `start` (`--host` of `dev`) with a network address, or a start of `dist/standalone/server.js` without the npm script, opens Verbal to the network, and this local check then stops browsers only.

3. On the other computer, open the tunnel, and keep it open:

   ```sh
   ssh -N -L 3000:127.0.0.1:3000 <user>@<main computer>
   ```

4. On the other computer, open <http://localhost:3000>.

The camera and the microphone are those of the other computer. The recording goes through the tunnel to the main computer. The files and the paths in the app are those of the main computer.

If port 3000 is in use on the other computer, use another local port, for example 3100. Change only the first number of the tunnel:

```sh
ssh -N -L 3100:127.0.0.1:3000 <user>@<main computer>
```

Then open <http://localhost:3100>.

## Transcription setup

Verbal transcribes on this machine. Audio never leaves it in local mode.

### Thai (recommended): Typhoon ASR Realtime

1. Run `npm run fetch:typhoon`. It downloads the 114M-parameter ONNX model
   (about 461 MB) to `~/.local/share/verbal/models/typhoon-asr-realtime/` and
   verifies its size and SHA-256.
2. Restart the app. Ingest reports `Local (Typhoon ASR, Thai)`.

If `huggingface.co` is unreachable, set
`VERBAL_HF_MIRROR=https://hf-mirror.com` for the fetch. `VERBAL_TYPHOON_MODEL`
points at a different model directory (it must contain `encoder.onnx`,
`decoder.onnx`, and `vocab.json`).

If `~/.local/share` is not writable (containers, CI, sandboxes), set
`XDG_DATA_HOME` to a writable directory for both the fetch and the app:

```sh
XDG_DATA_HOME=/path/to/share npm run fetch:typhoon
XDG_DATA_HOME=/path/to/share npm run dev
```

The model is CC-BY-4.0 by SCB 10X (Typhoon). See
`packages/ai/THIRD_PARTY_NOTICES.md`.

### Other languages / fallback: whisper.cpp

1. Build whisper.cpp: `git clone https://github.com/ggml-org/whisper.cpp`, then `cmake -B build`, then `cmake --build build --target whisper-cli`.
2. Download a ggml model, for example `ggml-small.bin`, from the whisper.cpp release page.
3. Put or symlink `whisper-cli` into `~/.local/share/verbal/bin/`.
4. Put or symlink the model into `~/.local/share/verbal/models/`.

Cloud mode sends audio off the machine. Set it only when you choose that.

- `VERBAL_ASR=cloud` selects the cloud provider. `VERBAL_ASR=local` forces local.
- A complete Typhoon model is preferred; whisper is used when it is absent.
- `VERBAL_WHISPER_BIN` and `VERBAL_WHISPER_MODEL` override the discovered paths.
- `VERBAL_ASR_LANGUAGE` sets the whisper language. The default is `auto`.
- `OPENAI_API_KEY` is used only when no local engine is found.
