import { runBuild } from './build.mjs';
import { recordRunEvent, runFetch } from './fetch.mjs';
import { finalizeBackfill, runBrief } from './summarize.mjs';

function parseArgs(argv) {
  const [command = 'all', ...rest] = argv;
  const opts = {
    dryRun: rest.includes('--dry-run'),
    limitAccounts: null,
    dates: null,
  };
  for (const arg of rest) {
    if (arg.startsWith('--limit-accounts=')) {
      opts.limitAccounts = Number(arg.split('=')[1]) || null;
    }
    if (arg.startsWith('--dates=')) {
      opts.dates = arg
        .slice('--dates='.length)
        .split(',')
        .map((date) => date.trim())
        .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date));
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
  } else if (command === 'backfill') {
    if (!opts.dates?.length) {
      throw new Error('Backfill requires --dates=YYYY-MM-DD[,YYYY-MM-DD].');
    }
    await runFetch({ ...opts, fullFetch: true });
    const generated = [];
    for (const targetDate of opts.dates) {
      const brief = await runBrief({ targetDate, deferState: true, dryRun: opts.dryRun });
      if (brief) generated.push(...brief.processedTweetIds);
    }
    if (!opts.dryRun) finalizeBackfill({ processedTweetIds: generated });
    runBuild();
  } else {
    console.error(`Unknown command "${command}". Use: fetch | brief | build | all | backfill`);
    process.exit(1);
  }
}

main().catch((err) => {
  recordRunEvent({
    stage: 'error',
    status: 'failed',
    command: process.argv[2] || 'all',
    error: err.message,
  });
  console.error('[fatal]', err);
  process.exit(1);
});
