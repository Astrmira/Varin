import { parseArgs } from 'node:util';
import { createRelayTunnelClient } from '../../../ui/src/lib/relay/tunnel-client.ts';
import { checkRelayProtocol } from './protocol-check.js';

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    full: { type: 'boolean' }, capacity: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node varin-relay-check.cjs [--full] [--capacity] <relay URL>');
    console.log('Set VARIN_RELAY_TEST_ACCESS_CODE for a node that requires an access code.');
    return;
  }
  const [url] = positionals;
  if (!url || positionals.length !== 1 || !/^wss?:\/\//.test(url)) throw new Error('Pass one relay URL (wss:// or ws://)');
  const accessCode = process.env.VARIN_RELAY_TEST_ACCESS_CODE;
  await checkRelayProtocol({ url, createDeviceTunnel: createRelayTunnelClient, ...(accessCode && { accessCode }),
    full: values.full === true, capacity: values.capacity === true, onCheck: name => console.log('PASS ' + name),
  });
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
