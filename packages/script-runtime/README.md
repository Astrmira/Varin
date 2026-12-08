# Script runtime

`@varin/script-runtime` provides a Node REPL evaluator and worker transport for script environments.
The Application Host selects an environment, queues cells and dispatches nested tools. The kernel
process owner starts and stops its Node process. A REPL context is not an OS sandbox.

## Shared evaluator

```ts
import { createNodeReplSession } from '@varin/script-runtime';

const session = createNodeReplSession({
  environmentId,
  invoke: (cellId, input) => invokeOriginalTool(cellId, input),
  output: (cellId, text) => publishOutput(cellId, { kind: 'text', text }),
  outputPart: (cellId, part) => publishOutput(cellId, part),
});
const result = await session.evaluate({ cellId, script });
// { valueText?: string, error?: { message: string, code?: string } }
```

Each environment keeps its own REPL context across cells, including top-level bindings and promises.
`script_run` evaluates JavaScript in that context. Redeclaring a top-level `let` or `const` fails;
assign to an existing mutable binding, use a local block, or use `var` for a redeclarable temporary.
The environment provides `tools.invoke`, `print`, `console` and `emitImage`; emitted output belongs
to the calling cell. Nested tools use the admitted Run's permissions. The Host queues cells, and a
branch can hold up to six script environments.

A trusted embedding can customize the installed SDK through `install` and project errors with
`serializeError`. Node requires `--experimental-repl-await`; supported versions are specified in
[package.json](package.json). [Runtime tools](../../docs/runtime.md#tools-disclosure-capacity--execution-receipts)

### Known upstream REPL edge case

Node's public REPL callback cannot distinguish `await Promise.reject(null)` from a successful
undefined result on the tested Node version. Other errors retain their error information.

## Frozen worker entry point

The Host launches `@varin/script-runtime/worker` in the managed process. Its private transport uses
UTF-8 JSON lines with `environmentId`. Frame types and the encoder/decoder are exported by the package:

- Host sends `initialize`, `eval`, `receipt` and `rejected`.
- Worker sends `ready`, `invoke`, `output` and `completed`.

Nested tool completion and typed media use the generated protocol types. Stdout carries protocol frames;
process diagnostics use stderr. [Worker](src/worker.ts) · [Protocol](../protocol/README.md)

## Verification

Package scripts for tests, type checking and lint are listed in [package.json](package.json).
