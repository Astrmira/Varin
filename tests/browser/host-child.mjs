import { pathToFileURL } from 'node:url';

const { startWebUiServer } = await import(pathToFileURL(process.argv[2]).href);
const started = startWebUiServer({ host: '127.0.0.1', port: 0 });
const stop = () => {
  void started.then(host => host.stop({ exitProcess: true })).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
};
if (process.connected) process.once('disconnect', stop);
else stop();
await started;
