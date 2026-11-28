import { readFile } from 'node:fs/promises';
import { marketInstallTarget, parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index';

const url = 'https://ljl454.github.io/dsh-computer-use/index.json';
const path = process.argv[2] ?? 'market-dist/index.json';
const index = parseMarketIndex(JSON.parse(await readFile(path, 'utf8')), url);
for (const plugin of index.plugins) {
  for (const version of plugin.versions) {
    console.log(`${plugin.name}@${version.version} ${marketInstallTarget(plugin.name, version).spec}`);
  }
}
