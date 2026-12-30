// Writes the app's built-in copy of the list (app/pool-core/src/models.json), used when the pool can't be reached.
import { writeFileSync } from 'node:fs';
import { appList } from './src/lists.js';
const models = appList();
writeFileSync(new URL('../app/pool-core/src/models.json', import.meta.url), `${JSON.stringify({ models }, null, 2)}\n`);
console.log(`${models.length} models`);
