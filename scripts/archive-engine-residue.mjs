#!/usr/bin/env node
// Explicit, hash-bound file migration. No discovery heuristics or deletion of unknown files.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { moveFileAcrossFilesystems } from '../build-local/server/files.js';

const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const inside = (root, file) => { const part = relative(root, file); return part !== '' && !part.startsWith('..') && !isAbsolute(part); };

export function migrate(manifestPath, mode = 'verify') {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!['verify', 'apply', 'rollback'].includes(mode)) throw new Error('mode must be verify, apply or rollback');
  const rows = manifest.files.map(item => ({ ...item, from: mode === 'rollback' ? item.destination : item.source, to: mode === 'rollback' ? item.source : item.destination }));
  const destinations = new Set();
  // Complete preflight before moving the first byte.
  for (const row of rows) {
    if (!inside(manifest.sourceRoot, row.source) || !inside(manifest.destinationRoot, row.destination)) throw new Error('Manifest path escapes declared root');
    if (destinations.has(row.to)) throw new Error(`Duplicate destination: ${row.to}`);
    destinations.add(row.to);
    const present = existsSync(row.from) ? row.from : row.to;
    if (!existsSync(present) || !lstatSync(present).isFile() || lstatSync(present).isSymbolicLink()) throw new Error(`Missing or unsupported file: ${row.from}`);
    if (hash(present) !== row.sha256) throw new Error(`Content changed: ${present}`);
    if (existsSync(row.from) && existsSync(row.to)) throw new Error(`Destination exists; refusing overwrite: ${row.to}`);
  }
  if (mode !== 'verify') for (const row of rows) {
    if (!existsSync(row.from)) continue; // Recover an interrupted migration with the same immutable manifest.
    mkdirSync(dirname(row.to), { recursive: true, mode: 0o700 });
    try { renameSync(row.from, row.to); }
    catch (error) {
      if (error.code !== 'EXDEV') throw error;
      moveFileAcrossFilesystems(row.from, row.to);
    }
    if (hash(row.to) !== row.sha256) throw new Error(`Post-move hash mismatch: ${row.to}`);
  }
  const result = { mode, verifiedFiles: rows.length, bytes: manifest.files.reduce((sum, row) => sum + row.bytes, 0), verifiedAt: new Date().toISOString() };
  if (mode !== 'verify') writeFileSync(`${manifestPath}.${mode}-receipt.json`, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, path] = process.argv.slice(2);
  if (!path) throw new Error('Usage: archive-engine-residue.mjs verify|apply|rollback /absolute/manifest.json');
  console.log(JSON.stringify(migrate(path, mode)));
}
