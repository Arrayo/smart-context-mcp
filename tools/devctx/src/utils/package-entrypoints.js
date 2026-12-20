import fs from 'node:fs';
import path from 'node:path';
import { resolveSafePath } from './fs.js';

// Only inspect already retrieved manifests (plus a root manifest for an
// entrypoint task). Resolve targets through the project containment guard.
export const findPackageEntrypoints = ({ root, manifests, query, allowGeneric = false }) => {
  const targets = new Set();
  for (const manifest of [...new Set(manifests)].slice(0, 8)) {
    if (path.basename(manifest) !== 'package.json') continue;
    try {
      const file = resolveSafePath(manifest, root);
      if (fs.statSync(file).size > 64 * 1024) continue;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const bins = typeof data.bin === 'string' ? { [data.name]: data.bin } : data.bin ?? {};
      const exact = Object.entries(bins).filter(([name]) => name.toLowerCase() === query.toLowerCase());
      const candidates = exact.length ? exact.map(([, target]) => target) : allowGeneric
        ? [...Object.entries(bins).filter(([name]) => /(?:^|[-_])server$/i.test(name)).map(([, target]) => target),
          ...(typeof data.main === 'string' ? [data.main] : [])]
        : [];
      for (const target of candidates) {
        if (typeof target !== 'string') continue;
        const absolute = resolveSafePath(path.resolve(path.dirname(file), target), root);
        if (fs.statSync(absolute).isFile()) targets.add(absolute);
      }
    } catch { /* malformed, missing, or external manifest */ }
  }
  return [...targets].slice(0, 5);
};
