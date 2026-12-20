// Minimal client-side GitHub Contents API wrapper used by admin.html.
// Nothing here is sent anywhere except api.github.com — the token lives
// only in this browser's localStorage.

// Netlify rebuilds — and bills credits — on every push to the connected branch,
// so a dashboard that commits per save would burn a deploy per edited product.
// Every write below therefore carries this marker, which Netlify honours by
// skipping the build entirely. The "Publiceer wijzigingen" button calls
// publish(), the one commit that leaves the marker off and actually deploys.
// (GitHub Pages ignores the marker and publishes each commit as before.)
const SKIP_DEPLOY_MARKER = '[skip netlify]';
// Trailer naming the dashboard screen a save came from, e.g. 'products/tties'.
const TARGET_PREFIX = '[target: ';

// This site is still on GitHub Pages, where deploys are free and the marker
// below is ignored anyway — so saves keep going live immediately. Flip this
// to true the day it moves to Netlify and the publish button takes over.
const DEFER_PUBLISH = false;

const GH_STORAGE_KEY = 'zita-admin-github';

const GitHubStore = {
  load() {
    try { return JSON.parse(localStorage.getItem(GH_STORAGE_KEY)) || null; }
    catch { return null; }
  },
  save(cfg) { localStorage.setItem(GH_STORAGE_KEY, JSON.stringify(cfg)); },
  clear() { localStorage.removeItem(GH_STORAGE_KEY); }
};

// The marker only counts as its own line. A substring test would treat any
// commit that merely mentions '[skip netlify]' -- a developer commit whose
// message explains this very mechanism, say -- as one of her unpublished
// saves, listing engineering prose to her as if she had written it. (Netlify's
// own detection IS a substring match, so such a commit also silently skips its
// own deploy: don't put the literal marker in a commit message.)
function isDeferredSave(message) {
  return (message || '').split('\n').some(line => line.trim() === SKIP_DEPLOY_MARKER);
}

function utf8ToBase64(str) {
  return btoa(unescape(encodeURIComponent(str)));
}
function base64ToUtf8(b64) {
  return decodeURIComponent(escape(atob(b64)));
}

// Monotonic-ish uniqueifier for upload paths. Date.now() alone can collide
// when several files are prepared back-to-back with no network wait between
// them (batch commits removed that natural spacing).
let uploadSeq = 0;
function uniqueUploadName(safeName) {
  uploadSeq += 1;
  return `${Date.now()}-${uploadSeq}-${safeName}`;
}

// Re-encodes an image File as WebP, capped to a reasonable web size.
// SVGs are left alone (already small/vector). Falls back to the original
// file if the browser can't decode/encode it (e.g. no WebP support).
async function toWebP(file, { maxDimension = 2000, quality = 0.82 } = {}) {
  if (!file.type || !file.type.startsWith('image/') || file.type === 'image/svg+xml') return file;
  try {
    const bitmap = await createImageBitmap(file);
    let { width, height } = bitmap;
    if (width > maxDimension || height > maxDimension) {
      const scale = maxDimension / Math.max(width, height);
      width = Math.round(width * scale);
      height = Math.round(height * scale);
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', quality));
    if (!blob) return file;
    const newName = file.name.replace(/\.[^.]+$/, '') + '.webp';
    return new File([blob], newName, { type: 'image/webp' });
  } catch (e) {
    console.warn('WebP conversion failed, uploading original file instead.', e);
    return file;
  }
}

// GitHub credits a commit to whoever owns the token, so anyone sharing one is
// indistinguishable in the history. Sending an explicit author fixes that: the
// commit is authored by whoever is at the keyboard and committed by the account
// that owns the token, which is exactly the truth. The address is on .invalid
// (RFC 2606) so it can never route anywhere, and is derived from the name
// because git tooling groups contributors by e-mail, not by name.
const AUTHOR_DOMAIN = 'zita-portfolio.invalid';

function authorEmail(name) {
  const slug = (name || '').toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${slug || 'dashboard'}@${AUTHOR_DOMAIN}`;
}

class GitHubAPI {
  constructor({ token, owner, repo, branch, authorName }) {
    this.token = token;
    this.owner = owner;
    this.repo = repo;
    this.branch = branch || 'main';
    this.authorName = (authorName || '').trim();
    this._writes = Promise.resolve(); // tail of the write queue
    this._queue = [];                 // what is in it, for the dashboard
  }

  get base() { return `https://api.github.com/repos/${this.owner}/${this.repo}`; }

  // Undefined rather than a placeholder when no name is set: GitHub then falls
  // back to the token owner, which is the old behaviour and still correct.
  author() {
    if (!this.authorName) return undefined;
    return { name: this.authorName, email: authorEmail(this.authorName) };
  }

  headers() {
    return {
      'Authorization': `Bearer ${this.token}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
  }

  async verify() {
    const res = await fetch(this.base, { headers: this.headers() });
    if (!res.ok) {
      if (res.status === 401) throw new Error('GitHub rejected this token — it may be invalid or expired. Generate a new one and reconnect.');
      if (res.status === 404) throw new Error('Repository not found — check owner/repo.');
      const err = await res.json().catch(() => ({}));
      if (res.status === 403) throw new Error(err.message || 'GitHub denied access — check the token has "Contents: Read and write" permission for this repository.');
      throw new Error(err.message || `GitHub error ${res.status}`);
    }
    return res.json();
  }

  // Lists files directly inside a repo folder (non-recursive). Returns [] for
  // a folder that doesn't exist yet (e.g. no uploads made yet) instead of
  // throwing, since that's a normal/expected state, not an error.
  async listFolder(path) {
    const url = `${this.base}/contents/${encodeURI(path)}?ref=${this.branch}&_=${Date.now()}`;
    const res = await fetch(url, { headers: this.headers(), cache: 'no-store' });
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`Failed to list ${path} (${res.status})`);
    const data = await res.json();
    return (Array.isArray(data) ? data : []).filter(f => f.type === 'file');
  }

  // Returns { content: string, sha: string } or null if the file doesn't exist.
  // cache:'no-store' + a cache-busting param so this always reflects the true
  // current state of the file, never a browser-cached copy from earlier in
  // the session — that staleness is what causes accidental overwrites.
  async getFile(path) {
    const url = `${this.base}/contents/${encodeURI(path)}?ref=${this.branch}&_=${Date.now()}`;
    const res = await fetch(url, { headers: this.headers(), cache: 'no-store' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Failed to read ${path} (${res.status})`);
    const data = await res.json();
    return { content: base64ToUtf8(data.content), sha: data.sha };
  }

  async getJSON(path) {
    const file = await this.getFile(path);
    return file ? JSON.parse(file.content) : null;
  }

  // Like getJSON, but also returns the file's current sha so callers can
  // detect "this changed since I loaded it" before overwriting.
  async getJSONWithSha(path) {
    const file = await this.getFile(path);
    return file ? { data: JSON.parse(file.content), sha: file.sha } : { data: null, sha: null };
  }

  // content: raw string (text) or { base64: '...' } for binary uploads.
  // Every write goes through here, so two can never be in flight at once.
  // They used to be able to: _commitTreeEntries retries a lost race against the
  // moved branch tip while still carrying the blobs it built beforehand, so a
  // save that lost the race quietly overwrote whatever landed in between --
  // reordering projects while an edit was still committing lost one of them.
  // Every queued write announces itself, so the dashboard can say what is
  // uploading and what is behind it; without that the queue is invisible and
  // "working" looks exactly like "stuck".
  _announce() {
    document.dispatchEvent(new CustomEvent('gh-queue', { detail: {
      active: this._queue[0] || null,
      waiting: this._queue.slice(1),
    } }));
  }

  // What a write is called while it is queued. The commit message is already a
  // plain-language description of the change, so it doubles as one.
  _enqueue(task, label) {
    this._queue = this._queue || [];
    const entry = { label: label || 'Saving change', step: null };
    this._queue.push(entry);
    this._announce();

    const finish = (result) => {
      this._queue.splice(this._queue.indexOf(entry), 1);
      this._announce();
      return result;
    };
    // .then(task, task) rather than .then(task): one failed write must not
    // strand every write behind it.
    const run = this._writes
      .then(() => task(entry), () => task(entry))
      .then(finish, (e) => { finish(); throw e; });
    this._writes = run.catch(() => {});
    return run;
  }

  // Called from inside a running write to report where it has got to.
  _step(entry, step) {
    if (!entry) return;
    entry.step = step;
    this._announce();
  }

  putFile(path, content, message) {
    return this._enqueue(() => this._putFile(path, content, message), message);
  }

  async _putFile(path, content, message) {
    const existing = await this.getFile(path).catch(() => null);
    const body = {
      message: this._saveMessage(message),
      content: typeof content === 'string' ? utf8ToBase64(content) : content.base64,
      branch: this.branch
    };
    const author = this.author();
    if (author) body.author = author;
    if (existing) body.sha = existing.sha;

    const res = await fetch(`${this.base}/contents/${encodeURI(path)}`, {
      method: 'PUT',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `Failed to save ${path} (${res.status})`);
    }
    return res.json();
  }

  async putJSON(path, obj, message) {
    return this.putFile(path, JSON.stringify(obj, null, 2), message);
  }

  deleteFile(path, message) {
    return this._enqueue(() => this._deleteFile(path, message), message);
  }

  async _deleteFile(path, message) {
    const existing = await this.getFile(path);
    if (!existing) return; // already gone
    const res = await fetch(`${this.base}/contents/${encodeURI(path)}`, {
      method: 'DELETE',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: this._saveMessage(message), sha: existing.sha, branch: this.branch,
                             ...(this.author() ? { author: this.author() } : {}) })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `Failed to delete ${path} (${res.status})`);
    }
  }

  rawUrl(path) {
    return `https://raw.githubusercontent.com/${this.owner}/${this.repo}/${this.branch}/${path}`;
  }

  // Given whatever a picture/file field holds, returns the repo-relative path
  // of the file in THIS repo, or null if it lives somewhere we don't own.
  //
  // Two spellings count as ours, because the site has used both:
  //   "assets/uploads/x.webp"  — relative, what everything uses since the Wix
  //                              photos were imported into the repository, and
  //                              what new uploads write (see prepareUpload).
  //   "https://raw.githubusercontent.com/owner/repo/branch/assets/..." — the
  //                              absolute form uploads used to be saved as.
  // Anything else with a scheme (an external host, data:, blob:) is not ours.
  //
  // Recognising the relative form matters more than it looks: this single
  // answer drives both "is this upload still in use?" on the Media tab and the
  // orphan cleanup that deletes a replaced photo. While it only understood the
  // absolute form, every one of the imported photos read as "not ours", so the
  // Media tab labelled all 147 of them "Not used anywhere" — which that tab
  // tells her means safe to delete — and orphan cleanup quietly stopped
  // deleting anything at all.
  repoPath(url) {
    if (!url) return null;
    const prefix = this.rawUrl('');
    if (url.startsWith(prefix)) return url.slice(prefix.length);
    // Any other absolute reference (http(s):, data:, blob:, protocol-relative)
    // belongs to someone else.
    if (url.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(url)) return null;
    return url.replace(/^\.?\//, '');
  }

  // Former name, kept so nothing calling it goes quietly unresolved.
  pathFromRawUrl(url) { return this.repoPath(url); }

  // How a repo file is addressed from the site and the dashboard, both of which
  // are served from the repo itself — so a plain relative path, not a detour
  // through raw.githubusercontent.com. Same origin means it is covered by the
  // site's own caching rules and by a Content-Security-Policy of 'self'.
  assetUrl(path) { return path; }

  uniquePath(name, folder = 'assets/uploads') {
    const safeName = name.replace(/[^a-zA-Z0-9.\-_]/g, '-');
    return `${folder}/${uniqueUploadName(safeName)}`;
  }

  // Reads a File/Blob and gets it ready for a batch commit — does NOT touch
  // the network. Returns { path, content, url }: `url` is how the file will be
  // referenced once committed (safe to use immediately, e.g. in JSON that's
  // part of the same batch), and `content` is what commitBatch() expects.
  // Images are re-encoded to WebP (and downsized if huge) unless { optimize: false }
  // is passed — used for non-picture file attachments (e.g. a CV or a "file" block).
  //
  // `url` is repo-relative, matching every photo the Wix import brought in.
  // Saving the absolute raw.githubusercontent.com form instead — as this used
  // to — left new photos as the only ones loaded from another origin: slower,
  // outside the site's own immutable caching of /assets/*, and refused outright
  // by the Content-Security-Policy in netlify.toml, which allows images from
  // 'self' only.
  async prepareUpload(file, folder = 'assets/uploads', { optimize = true } = {}) {
    if (optimize) file = await toWebP(file);
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const path = this.uniquePath(file.name, folder);
    return { path, content: { base64 }, url: this.assetUrl(path) };
  }

  // Single choke point for save commit messages: nothing that writes from the
  // dashboard may reach the branch without the skip marker attached.
  _saveMessage(message, target) {
    if (!DEFER_PUBLISH) return message;
    const lines = [message, '', SKIP_DEPLOY_MARKER];
    // Where in the dashboard this change was made, so the publish bar can offer
    // a way back to it. A trailer rather than something parsed out of the
    // message text: the messages are prose, and prose changes.
    if (target) lines.push(`${TARGET_PREFIX}${target}]`);
    return lines.join('\n');
  }

  // The publish step: an empty commit with NO skip marker, so Netlify picks it
  // up and ships every save made since the last publish in a single build.
  async publish(message = 'Publiceer wijzigingen') {
    return this._commitTreeEntries([], message);
  }

  // Everything saved since the last published (marker-free) commit, newest
  // first. Read from the branch history rather than kept locally, so the list
  // is right across browsers and devices. Returns null if the history can't be
  // read — callers treat that as "unknown", not as "nothing pending".
  // Undoing a change does not depend on whether it has been published, so this
  // list is not either. With publishing deferred it stops at the last published
  // commit -- those are the ones still waiting. Without, it simply returns the
  // most recent changes, which are all live but every bit as undoable.
  async pendingChanges(limit = 100) {
    const url = `${this.base}/commits?sha=${this.branch}&per_page=${limit}&_=${Date.now()}`;
    const res = await fetch(url, { headers: this.headers(), cache: 'no-store' });
    if (!res.ok) return null;
    const commits = await res.json();
    const pending = [];
    for (const c of commits) {
      const message = c.commit.message;
      // Only a deferred setup has a boundary to stop at.
      if (DEFER_PUBLISH && !isDeferredSave(message)) break;
      const target = (message.match(/\[target: ([^\]]+)\]/) || [])[1] || null;
      pending.push({
        sha: c.sha,
        summary: message.split('\n')[0],
        target,
        date: c.commit.author && c.commit.author.date || null
      });
    }
    return pending;
  }

  // Undo, without downloading anything. A commit's files are put back to the
  // blob they pointed at in its parent, which is exact, binary-safe and works
  // for a deleted photo as readily as for a line of text. Only the paths that
  // commit touched move, so a later unrelated change is left alone.
  revertCommit(sha, message) {
    return this._enqueue(() => this._revertCommit(sha, message), message);
  }

  async _revertCommit(sha, message) {
    const res = await fetch(`${this.base}/commits/${sha}?_=${Date.now()}`, { headers: this.headers(), cache: 'no-store' });
    if (!res.ok) throw new Error(`Could not read that change (${res.status})`);
    const detail = await res.json();
    const parent = detail.parents && detail.parents[0];
    if (!parent) throw new Error('That change has nothing to go back to.');

    const entries = await Promise.all((detail.files || []).map(async (f) => {
      const before = await this.blobShaAt(f.filename, parent.sha);
      return { path: f.filename, mode: '100644', type: 'blob', sha: before };
    }));
    if (!entries.length) throw new Error('That change did not touch any files.');
    const newSha = await this._commitTreeEntries(entries, this._saveMessage(message));
    // The caller needs to know what moved: undoing a change is as much a change
    // to the live site as making one, and deserves the same "it is live" as any
    // other save.
    return { sha: newSha, paths: entries.map(e => e.path) };
  }

  // Blob sha of a path at a given commit, or null when it did not exist there.
  async blobShaAt(path, ref) {
    const url = `${this.base}/contents/${encodeURI(path)}?ref=${ref}&_=${Date.now()}`;
    const res = await fetch(url, { headers: this.headers(), cache: 'no-store' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Could not read ${path} (${res.status})`);
    return (await res.json()).sha;
  }

  // Commits any number of file changes as a single atomic commit + push, so one
  // user action (e.g. "Save project" touching several images plus two JSON files)
  // is one commit rather than one per file. Saves don't deploy at all — see
  // SKIP_DEPLOY_MARKER above and publish().
  // files: [{ path, content }] to add/update (content: string or { base64 }),
  // or [{ path, delete: true }] to remove a path.
  commitBatch(files, message, target) {
    if (!files.length) return Promise.resolve(null);
    return this._enqueue((entry) => this._commitBatch(files, message, target, entry), message);
  }

  async _commitBatch(files, message, target, entry) {

    // Blob creation is content-addressed and independent of the branch tip, so
    // it only needs to happen once — even if committing below has to retry
    // against a moved tip, these shas are still valid.
    const treeEntries = await Promise.all(files.map(async (f) => {
      if (f.delete) return { path: f.path, mode: '100644', type: 'blob', sha: null };
      // Resolved here rather than by the caller: a function means "whatever
      // this file should contain at the moment the commit is actually built",
      // so a queued write serialises current state instead of replaying a
      // snapshot taken before the writes ahead of it landed. That is what makes
      // the retry below safe for an index file two saves both touch.
      const content = typeof f.content === 'function' ? f.content() : f.content;
      const body = typeof content === 'string'
        ? { content, encoding: 'utf-8' }
        : { content: content.base64, encoding: 'base64' };
      const res = await fetch(`${this.base}/git/blobs`, {
        method: 'POST', headers: { ...this.headers(), 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      if (!res.ok) { const err = await res.json().catch(() => ({})); throw new Error(err.message || `Failed to upload ${f.path} (${res.status})`); }
      const sha = (await res.json()).sha;
      return { path: f.path, mode: '100644', type: 'blob', sha };
    }));

    this._step(entry, files.length > 1 ? `${files.length} files uploaded` : 'uploaded');
    return this._commitTreeEntries(treeEntries, this._saveMessage(message, target));
  }

  // Builds a tree on top of the branch's CURRENT tip and updates the ref. If
  // the tip moved since we read it — another save landed first, e.g. two tabs
  // open, or a save racing a reorder — the ref update is rejected as "not a
  // fast forward"; retried once against the new tip (still using the same
  // already-uploaded blobs) rather than just failing the whole save.
  async _commitTreeEntries(treeEntries, message, retriesLeft = 1) {
    const refRes = await fetch(`${this.base}/git/ref/heads/${this.branch}`, { headers: this.headers(), cache: 'no-store' });
    if (!refRes.ok) throw new Error(`Failed to read branch ref (${refRes.status})`);
    const parentSha = (await refRes.json()).object.sha;

    const parentCommitRes = await fetch(`${this.base}/git/commits/${parentSha}`, { headers: this.headers(), cache: 'no-store' });
    if (!parentCommitRes.ok) throw new Error(`Failed to read parent commit (${parentCommitRes.status})`);
    const baseTreeSha = (await parentCommitRes.json()).tree.sha;

    // No entries means an empty commit (publish()): reuse the parent's tree
    // verbatim rather than asking GitHub to build one from nothing.
    let newTreeSha = baseTreeSha;
    if (treeEntries.length) {
      const treeRes = await fetch(`${this.base}/git/trees`, {
        method: 'POST', headers: { ...this.headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries })
      });
      if (!treeRes.ok) { const err = await treeRes.json().catch(() => ({})); throw new Error(err.message || `Failed to build commit tree (${treeRes.status})`); }
      newTreeSha = (await treeRes.json()).sha;
    }

    const commitRes = await fetch(`${this.base}/git/commits`, {
      method: 'POST', headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, tree: newTreeSha, parents: [parentSha],
                             ...(this.author() ? { author: this.author() } : {}) })
    });
    if (!commitRes.ok) { const err = await commitRes.json().catch(() => ({})); throw new Error(err.message || `Failed to create commit (${commitRes.status})`); }
    const newCommitSha = (await commitRes.json()).sha;

    const updateRefRes = await fetch(`${this.base}/git/refs/heads/${this.branch}`, {
      method: 'PATCH', headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha: newCommitSha })
    });
    if (!updateRefRes.ok) {
      const conflict = updateRefRes.status === 422 || updateRefRes.status === 409;
      if (conflict && retriesLeft > 0) {
        return this._commitTreeEntries(treeEntries, message, retriesLeft - 1);
      }
      const err = await updateRefRes.json().catch(() => ({}));
      throw new Error(err.message || `Failed to update ${this.branch} (${updateRefRes.status})`);
    }

    return newCommitSha;
  }
}
