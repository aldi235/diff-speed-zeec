// diff-speed-zeec: a fast drop-in replacement for makefun-diff 1.0.0.
//
// Same answers, bit for bit: the same line splitting (cut after every '\n',
// a last line with no '\n' is a line too, '\r' stays part of its line), the
// same edit script (common prefix kept, then common suffix of what is left,
// then Myers's greedy search where a deletion wins a tie), and the same patch
// layout (3 kept lines of context around each change run, runs at most 6 kept
// lines apart sharing a hunk, a line with no trailing newline written with
// one and followed by a '%' line, identical texts just the header line).
//
// Speed comes from doing the search over interned line ids in typed arrays
// instead of over strings in linked path objects: the hot loop allocates
// nothing, compares integers, and stores every diagonal's furthest point in
// a flat Int32Array row per edit distance, which the backtrack then reads to
// rebuild the one script the greedy search found first.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * Myers's greedy search over the interned line ids a (old) and b (new),
 * returning the edit script as runs [{ kind, count }] in order, where kind
 * is KEEP, DELETE or INSERT. The search keeps, for each edit distance d and
 * each diagonal k = x - y (x old lines and y new lines consumed), the furthest
 * x any path of d edits reaches; a deletion wins when it reaches as far as
 * an insertion, every run of equal lines is followed as far as it goes, and
 * the scan of each row is bounded to the diagonals that can hold a path of
 * that distance (a path of d + 1 edits on k is built from a path of d edits
 * on k - 1 or k + 1, so nothing live is ever skipped). The first path to
 * reach both ends is the one rebuilt here, by walking the stored rows back
 * down from the end.
 */
function myersRuns(a, b) {
  const n = a.length;
  const m = b.length;
  // rows[d] is the furthest x reached on each diagonal k of edit distance d,
  // stored at index k + d as x + 1, or 0 where no path of d edits reaches
  // that k. Each row is two slots longer than its diagonals need, so a read
  // of the previous row past either edge lands on a zero slot instead of
  // past the array, and no guard is needed in the hot loop.
  const rows = [];
  // d = 0: the snake from the start, before any edit.
  let row = new Int32Array(3);
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[x] === b[y]) {
    x++;
    y++;
  }
  row[0] = x + 1;
  rows.push(row);
  // The diagonal the search must end on: a path reaches both ends only with
  // x = n and y = m, so only k = n - m can terminate the search, and only
  // there is the check paid for.
  const kend = n - m;
  let D = 0;
  let kEnd = 0;
  // The live diagonals of the row just built. A path of d + 1 edits on k is
  // built from a path of d edits on k - 1 or k + 1, so it can only sit one
  // diagonal outside the previous row's live range; the scan of the next row
  // is bounded to that range, and diagonals outside it hold no path and are
  // never visited. (The oracle scans every diagonal; the paths it would find
  // out there do not exist, so the first path to reach both ends is the
  // same one, found at the same d and k.)
  let lo = 0;
  let hi = 0;
  if (x < n || y < m) {
    outer: for (let d = 1; d <= n + m; d++) {
      const prev = rows[d - 1];
      const cur = new Int32Array(2 * d + 3);
      const klo = lo - 1;
      const khi = hi + 1;
      // The first and last k this row stores a path on: k is scanned in
      // increasing order, so the first store is the low end and every store
      // moves the high end.
      let nlo = 0;
      let nhi = 0;
      let seen = false;
      // The deletion's source for this k is the previous row's entry at
      // index k + d, read as the insertion's source of the k two below; it
      // is carried along, so each previous entry is read once.
      let vDel = 0;
      for (let k = klo, idx = klo + d; k <= khi; k += 2, idx += 2) {
        const vIns = prev[idx];
        // A deletion needs an old line left to delete (vDel is x + 1, so
        // x < n is vDel <= n); an insertion needs a new line left to insert
        // (vIns - k - 2 is the new line it would consume, as a 0-based
        // index, so it must be under m).
        const canDel = vDel !== 0 && vDel <= n;
        const canIns = vIns !== 0 && vIns - k < m + 2;
        if (canDel || canIns) {
          // Whichever candidate reaches further into the old text wins, and
          // the deletion wins a tie: byDel is the x a deletion reaches,
          // byIns the x an insertion reaches.
          const byDel = canDel ? vDel : -2;
          const byIns = canIns ? vIns - 1 : -2;
          let xx = byDel >= byIns ? byDel : byIns;
          let yy = xx - k;
          // Follow every run of equal lines as far as it goes.
          while (xx < n && yy < m && a[xx] === b[yy]) {
            xx++;
            yy++;
          }
          cur[idx] = xx + 1;
          if (!seen) {
            nlo = k;
            seen = true;
          }
          nhi = k;
          // Only the end diagonal can finish the search: there xx = n
          // means yy = m too.
          if (k === kend && xx === n) {
            D = d;
            kEnd = k;
            rows.push(cur);
            break outer;
          }
        }
        // The deletion's source for the k two above is this k's insertion
        // source; carry it along, so each previous entry is read once.
        vDel = vIns;
      }
      rows.push(cur);
      // No live path in this row cannot happen before the search ends, but
      // if it ever did, fall back to the full range rather than trusting
      // the bounds.
      if (!seen) {
        lo = -d - 1;
        hi = d + 1;
      } else {
        lo = nlo;
        hi = nhi;
      }
    }
  }

  // Walk the stored rows back down from (D, kEnd), collecting the script in
  // reverse: at each step the snake just taken, then the one edit that led
  // into it. The step's kind is recomputed with the same tie-break the
  // forward search used, so the rebuilt path is the one it stored.
  const rk = [];
  const rc = [];
  let k = kEnd;
  for (let d = D; d > 0; d--) {
    const prev = rows[d - 1];
    const idx = k + d;
    const xx = rows[d][idx] - 1;
    const vDel = k > -d ? prev[idx - 2] : 0;
    const vIns = k < d ? prev[idx] : 0;
    const canDel = vDel !== 0 && vDel <= n;
    const canIns = vIns !== 0 && vIns - k < m + 2;
    const isDel = canDel && (!canIns || vDel >= vIns - 1);
    const xStart = isDel ? vDel : vIns - 1;
    const snake = xx - xStart;
    if (snake > 0) {
      rk.push(KEEP);
      rc.push(snake);
    }
    rk.push(isDel ? DELETE : INSERT);
    rc.push(1);
    k += isDel ? -1 : 1;
  }
  // The opening snake, from the start to the first edit.
  const first = rows[0][0] - 1;
  if (first > 0) {
    rk.push(KEEP);
    rc.push(first);
  }
  // Reverse the collected pieces into forward runs, merging neighbours of
  // the same kind (a run of equal lines can sit next to another of its kind
  // where the search crossed an edit boundary).
  const runs = [];
  for (let i = rk.length - 1; i >= 0; i--) {
    const kind = rk[i];
    const count = rc[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** makefun-diff's answer for one case's input { old, new }, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;

  // Split both texts into lines and intern every line to a small integer id,
  // shared across the two texts so equal lines get equal ids. A line is the
  // text up to and including its '\n'; the last line of a text with no '\n'
  // is a different line from the same words with one, so bare last lines go
  // through a second map and never share an id with a newline line. Only
  // the last line of a text can be bare, so it is interned on its own after
  // the rest, keeping the per-line loop to the one map.
  const map = new Map();
  const bareMap = new Map();
  let nextId = 0;
  const aParts = oldText.split('\n');
  const bParts = newText.split('\n');
  const aLastPart = aParts.length - 1;
  const bLastPart = bParts.length - 1;
  const n = aParts[aLastPart] === '' ? aLastPart : aParts.length;
  const m = bParts[bLastPart] === '' ? bLastPart : bParts.length;
  const aBare = aParts[aLastPart] !== '';
  const bBare = bParts[bLastPart] !== '';
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  const intern = (parts, count, bare, out) => {
    for (let i = 0; i < count - 1; i++) {
      const s = parts[i];
      let id = map.get(s);
      if (id === undefined) {
        id = nextId++;
        map.set(s, id);
      }
      out[i] = id;
    }
    if (count > 0) {
      const s = parts[count - 1];
      const mm = bare ? bareMap : map;
      let id = mm.get(s);
      if (id === undefined) {
        id = nextId++;
        mm.set(s, id);
      }
      out[count - 1] = id;
    }
  };
  intern(aParts, n, aBare, a);
  intern(bParts, m, bBare, b);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  if (prefix < n || prefix < m) {
    // Only the middle still needs the search; an empty side means the other
    // side is all insertions or all deletions, which the search finds at
    // once, and both sides empty means no middle at all.
    const mid = myersRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix));
    for (const r of mid) runs.push(r);
  }
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  // A line as the patch writes it: its op, the line, a newline, and '%' on a
  // line of its own when the line had no trailing newline (only the last line
  // of a text can be bare). Written inline here so the hot output loop stays
  // a straight run of pushes.
  const aLast = n - 1;
  const bLast = m - 1;
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) {
        if (aBare && at === aLast) out.push(`=${aParts[at]}\n%\n`);
        else out.push(`=${aParts[at]}\n`);
      }
      for (let i = 0; i < c.dels; i++) {
        const j = c.o + i;
        if (aBare && j === aLast) out.push(`-${aParts[j]}\n%\n`);
        else out.push(`-${aParts[j]}\n`);
      }
      for (let i = 0; i < c.ins; i++) {
        const j = c.p + i;
        if (bBare && j === bLast) out.push(`+${bParts[j]}\n%\n`);
        else out.push(`+${bParts[j]}\n`);
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) {
      if (aBare && at === aLast) out.push(`=${aParts[at]}\n%\n`);
      else out.push(`=${aParts[at]}\n`);
    }
  }
  return out.join('');
}
