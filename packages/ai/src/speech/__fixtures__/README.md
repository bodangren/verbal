# Speech parser fixtures

These files are synthetic test data. They follow the documented MiniMax T2A v2
streaming response shape. They are not captured provider responses.

The MP3 payloads are local sine tones. They contain no real-person audio. The
word times are illustrative and fall inside each synthetic clip. `en.wav` and
`th.wav` are the local PCM 16-bit 44.1 kHz mono decode of the matching MP3.

The JSON files hold the final packet with `data.status` equal to 2. They prove
the parser, the millisecond conversion and the validation rules only. A live
timing check is a separate owner-gated task.
