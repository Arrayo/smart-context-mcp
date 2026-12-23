import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { resolveSafePath } from './fs.js';

export const contentHash = (content) => createHash('sha256').update(content).digest('hex');

// Resolve existing regular files only. Reject symlinks and hardlinks rather than
// replacing a link or silently changing the meaning of an alias.
export const readEditTarget = (file, root) => {
  const absolute = resolveSafePath(file, root);
  const relative=path.relative(root,absolute).split(path.sep);
  if(relative.some(part=>part==='.git'||part==='.devctx')) throw new Error('Internal repository/state files cannot be edited by smart_edit');
  const stat = fs.lstatSync(absolute);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Edit target must be an unlinked regular file: ' + file);
  const canonical = path.join(fs.realpathSync(root), path.relative(root, absolute));
  if (fs.realpathSync(absolute) !== canonical) throw new Error('Edit target must not traverse symlinks: ' + file);
  const raw = fs.readFileSync(absolute);
  const content = raw.toString('utf8');
  if (content.includes('\0') || !Buffer.from(content).equals(raw)) throw new Error('Edit target is not UTF-8 text: ' + file);
  return { absolute, content, hash: contentHash(raw), mode: stat.mode & 0o777 };
};

export const previewChange = (before, after) => {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  const line = before.slice(0, start).split('\n').length;
  const from = Math.max(0, start - 60);
  const oldEnd = before.length - end;
  const newEnd = after.length - end;
  return { line, before: before.slice(from, Math.min(oldEnd + 60, from + 600)),
    after: after.slice(from, Math.min(newEnd + 60, from + 600)),
    truncated: oldEnd + 60 > from + 600 || newEnd + 60 > from + 600 };
};

// Stage the complete batch first, check hashes before each atomic per-file
// replacement, and restore only our own unchanged writes on failure.
// This is not a filesystem-wide transaction; concurrent edits are retained.
export const applyStagedEdits = (edits, root) => {
  const staged = [], written = [], conflicts = [];
  const check = (edit, expectedHash) => {
    const current = readEditTarget(edit.file, root);
    if (current.hash !== expectedHash) throw new Error('File changed since planning: ' + edit.file);
    return current;
  };
  const makeTemp = (absolute, content, mode) => {
    const target = path.join(path.dirname(absolute), '.devctx-edit-' + randomUUID());
    fs.writeFileSync(target, content, { encoding: 'utf8', mode, flag: 'wx' });
    fs.chmodSync(target, mode);
    return target;
  };
  try {
    for (const edit of edits) {
      const current = check(edit, edit.hash);
      const item = { ...edit, absolute: current.absolute };
      staged.push(item);
      item.next = makeTemp(current.absolute, edit.updatedContent, current.mode);
      item.backup = makeTemp(current.absolute, edit.originalContent, current.mode);
    }
    for (const edit of staged) check(edit, edit.hash);
    for (const edit of staged) {
      check(edit, edit.hash);
      fs.renameSync(edit.next, edit.absolute);
      written.push(edit);
    }
    return { success: true, written: written.map(edit => edit.file) };
  } catch (error) {
    for (const edit of [...written].reverse()) {
      try {
        check(edit, contentHash(edit.updatedContent));
        fs.renameSync(edit.backup, edit.absolute);
      } catch (rollbackError) {
        conflicts.push({ file: edit.file, error: rollbackError.message });
      }
    }
    return { success: false, error: error.message, written: conflicts.map(c => c.file), rollbackConflicts: conflicts };
  } finally {
    for (const edit of staged) {
      for (const temp of [edit.next, edit.backup].filter(Boolean)) {
        try { fs.unlinkSync(temp); } catch { /* already renamed or cleaned */ }
      }
    }
  }
};
