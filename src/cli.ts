import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib/config.ts';
import { log } from './lib/util.ts';
import { approvedEpisodes, produce, rewriteEpisode, runDaily } from './pipeline.ts';
import { localStore } from './store/local.ts';
import { mirrorToWix } from './store/wix.ts';
import type { Episode } from './types.ts';

const [cmd, ...args] = process.argv.slice(2);

function loadDemo(): Episode {
  const raw = readFileSync(path.join(ROOT, 'test/fixtures/demo-episode.json'), 'utf8').replaceAll('{{ROOT}}', ROOT);
  return JSON.parse(raw) as Episode;
}
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main() {
  switch (cmd) {
    case 'daily': {
      const ep = opt('rewrite') ? await rewriteEpisode(opt('rewrite')!) : await runDaily();
      if (ep && flag('produce') && ep.status === 'approved') await produce(ep, { upload: !flag('no-upload') });
      break;
    }
    case 'produce': {
      if (opt('id') === 'demo' && !localStore.get('demo')) {
        // Pipeline smoke test with the sample episode (invented tool, never uploaded).
        localStore.save(loadDemo());
        args.push('--no-upload');
      }
      const eps = await approvedEpisodes(opt('id'));
      if (!eps.length) {
        log('Nothing approved to produce.');
        break;
      }
      const ep = eps[0];
      if (ep.status === 'published' && !flag('force') && !flag('preview')) {
        log(`Episode ${ep.id} is already published; pass --force to produce it again.`);
        break;
      }
      // One episode per run keeps CI jobs short; the next run picks up the rest.
      await produce(ep, { upload: !flag('no-upload'), preview: flag('preview') });
      break;
    }
    case 'set-release': {
      // Called by the workflow after it attaches the video files to a GitHub release.
      const ep = localStore.get(opt('id') ?? '');
      if (!ep) throw new Error(`Episode ${opt('id')} not found`);
      ep.outputs = { ...ep.outputs, releaseUrl: opt('url') };
      localStore.save(ep);
      await mirrorToWix(ep);
      log(`release for ${ep.id}: ${opt('url')}`);
      break;
    }
    case 'approve': {
      const id = opt('id') ?? args[0];
      const ep = id ? localStore.get(id) : undefined;
      if (!ep) throw new Error(`Episode ${id} not found`);
      ep.status = 'approved';
      localStore.save(ep);
      await mirrorToWix(ep);
      log(`approved ${id}`);
      break;
    }
    case 'demo': {
      // Template preview with a sample tool and a local sample page; needs no LLM.
      const ep = loadDemo();
      ep.id = 'demo-local';
      localStore.save(ep);
      await produce(ep, { upload: false });
      rmSync(localStore.file(ep.id), { force: true });
      break;
    }
    case 'status': {
      for (const e of localStore.list()) log(`${e.id}  ${e.status.padEnd(16)} ${e.script.episodeTitle}`);
      break;
    }
    default:
      console.log(`Usage:
  npm run daily              find today's news, write + fact-check the script (add --produce to render right away when approval is off)
  npm run produce            render + publish the next approved episode   [--id <episode>] [--no-upload]
  npx tsx src/cli.ts approve <episode-id>
  npm run status
  npm run demo               render a template preview from sample data`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
