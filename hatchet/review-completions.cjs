const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const { link, lstat, open, realpath, rm, writeFile } = require('node:fs/promises');
const { isAbsolute, join } = require('node:path');

const maxCompletionBytes = 16 * 1024 * 1024;
const jobIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const publicationFailure = 'Review completion could not be published';

async function readPublished(path, uid) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    assert.ok(stat.isFile() && stat.uid === uid && (stat.mode & 0o077) === 0 && stat.size <= maxCompletionBytes,
      'Existing review completion must be a private regular file');
    return JSON.parse(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
}

async function openCompletionDirectory(directory) {
  assert.ok(typeof directory === 'string' && isAbsolute(directory), 'completionDirectory must be absolute');
  const expected = await lstat(directory);
  assert.ok(expected.isDirectory() && expected.uid === process.geteuid() && (expected.mode & 0o077) === 0,
    'completionDirectory must be a private directory owned by the service user');
  const canonical = await realpath(directory);

  async function publish(outcome, signal) {
    assert.match(outcome.jobId, jobIdPattern, 'job IDs must be safe file names');
    signal?.throwIfAborted();
    const current = await lstat(canonical);
    assert.ok(current.isDirectory() && current.uid === expected.uid && (current.mode & 0o077) === 0 &&
      current.dev === expected.dev && current.ino === expected.ino, 'completionDirectory changed while running reviews');
    const temporary = join(canonical, `.${outcome.jobId}.${randomUUID()}.tmp`);
    const target = join(canonical, `${outcome.jobId}.json`);
    const bytes = Buffer.from(JSON.stringify(outcome) + '\n');
    assert.ok(bytes.length <= maxCompletionBytes, 'Review completion is too large');
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true });
      signal?.throwIfAborted();
      try {
        await link(temporary, target);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        assert.deepEqual(await readPublished(target, expected.uid), outcome, 'Review completion was already published with different data');
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }

  return { directory: canonical, publish };
}

module.exports = { jobIdPattern, openCompletionDirectory, publicationFailure };
