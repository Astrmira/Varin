# Dictation module

The Host provides streaming speech-to-text for the composer and local text-to-speech. The client sends
mono PCM audio over WebSocket and receives partial and final transcripts. TTS returns WAV audio.

## Ownership

- [runtime.ts](runtime.ts) exposes authenticated status, model and WebSocket routes.
- [service.ts](service.ts) selects the local or OpenAI-compatible transcription provider.
- [stream-manager.ts](stream-manager.ts) manages the audio stream and transcript.
- `local/` owns the speech worker, model catalog and downloads.

Local models are prepared on demand. Settings displays their installation status and language options.
OpenAI-compatible transcription uses the configured endpoint and model.

## WebSocket protocol (JSON text frames)

Client messages are `start {dictationId, format, options}`, `chunk {dictationId, seq, audio}`,
`finish {dictationId, finalSeq}`, `cancel {dictationId}` and `ping`. Server messages are `ready`,
`ack {ackSeq}`, `partial {text}`, `finish_accepted {timeoutMs}`, `final {text}`,
`error {error, retryable, reasonCode?}` and `pong`.

Start options select `local` or `openai-compatible` and may include language, local model, or an
OpenAI-compatible base URL, model and API key. The composer and settings share speech preferences.

## Resource lifetime

The local speech worker starts when needed and can remain warm between requests. Model files live under
the Host's data directory. Closing a dictation session releases its stream.
