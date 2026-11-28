import { runBuild } from './build.mjs';
import { runFetch } from './fetch.mjs';
import { runBrief } from './summarize.mjs';

function parseArgs(argv) {
  const [command = 'all', ...rest] = argv;
  const opts = {
    dryRun: rest.includes('--dry-run'),
    limitAccounts: null,
  };
  for (const arg of rest) {
    if (arg.startsWith('--limit-accounts=')) {
      opts.limitAccounts = Number(arg.split('=')[1]) || null;
    }
  }
  return { command, opts };
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));

  if (command === 'fetch') {
    await runFetch(opts);
  } else if (command === 'brief') {
    await runBrief(opts);
  } else if (command === 'build') {
    runBuild();
  } else if (command === 'all') {
    await runFetch(opts);
    await runBrief(opts);
    runBuild();
  } else {
    console.error(`Unknown command "${command}". Use: fetch | brief | build | all`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
