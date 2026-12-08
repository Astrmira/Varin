# TTS Module Documentation

The Host provides speech generation and OpenAI-compatible transcription routes. Local speech and
streaming dictation have their own [dictation owner](../dictation/DOCUMENTATION.md).

## Entrypoints and structure

- [service.ts](service.ts) provides `TTSService`, `ttsService` and supported voices.
- [routes.ts](routes.ts) registers voice, TTS and STT routes.
- [stt.ts](stt.ts) handles OpenAI-compatible transcription.
- [capability-runtime.ts](capability-runtime.ts) inspects macOS `say` availability.
- [summarization.ts](../text/summarization.ts) provides local text sanitization and fallback summaries.

## Public exports

`TTSService.isAvailable()` reports the Host environment's default credential availability.
`generateSpeechStream(options)` returns MP3 bytes and content type; `generateSpeechBuffer(options)`
returns MP3 bytes. Both accept speech text and supported voice/model options. Callers can provide a
speech credential and configured endpoint. Voice identifiers and defaults are defined in [service.ts](service.ts).

`summarizeText`, `sanitizeForTTS` and `sanitizeForNote` use the shared text owner. Text sanitization
removes non-speakable formatting before speech generation.

## API key resolution

An explicit speech credential or custom endpoint applies to that request; otherwise the service uses
the Host's `OPENAI_API_KEY`. A custom endpoint can be used without a key. [base-url.ts](base-url.ts)
