// Nonogram engine: exact line solving by automaton DP, constraint
// propagation to a fixed point, then depth-first search with backtracking.
//
// A line's completions are never enumerated (there can be astronomically
// many); instead a forward/backward pass over a (block, run) automaton
// decides, for every cell, whether some completion fills it and whether
// some completion leaves it empty. A cell forced either way is set, a cell
// possible neither way is a contradiction.
//
// The search is budgeted in nodes, never by the clock, so two runs of the
// program on the same input produce byte-identical output.

export const UNKNOWN = -1;
export const EMPTY = 0;
export const FILLED = 1;

export interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

export function parsePuzzle(text: string): Puzzle {
  const lines = text.split('\n').map((s) => s.trim()).filter((s) => s.length > 0);
  const [width, height] = lines[0]!.split(' ').map(Number) as [number, number];
  const clue = (s: string): number[] => {
    const parts = s.split(' ').map(Number);
    return parts.length === 1 && parts[0] === 0 ? [] : parts;
  };
  const rows: number[][] = [];
  const cols: number[][] = [];
  for (let r = 0; r < height; r++) rows.push(clue(lines[1 + r]!));
  for (let c = 0; c < width; c++) cols.push(clue(lines[1 + height + c]!));
  return { width, height, rows, cols };
}

// ---------------------------------------------------------------------------
// Line solving. Returns null on contradiction, else an Int8Array of the
// line's cells with every forced cell resolved (unforced cells keep their
// incoming value).
// ---------------------------------------------------------------------------

// Scratch buffers reused across calls (single-threaded, one line at a time).
let fwd: Uint8Array[] = [];
let bwd: Uint8Array[] = [];

export function solveLine(cells: Int8Array, blocks: number[]): Int8Array | null {
  const n = cells.length;
  const k = blocks.length;
  let maxB = 1;
  for (const b of blocks) if (b > maxB) maxB = b;
  const stride = maxB + 1;
  const stateCount = (k + 1) * stride;
  if (fwd.length < n + 1) {
    fwd = Array.from({ length: n + 1 }, () => new Uint8Array(1024));
    bwd = Array.from({ length: n + 1 }, () => new Uint8Array(1024));
  }
  for (let i = 0; i <= n; i++) {
    if (fwd[i]!.length < stateCount) { fwd[i] = new Uint8Array(stateCount); bwd[i] = new Uint8Array(stateCount); }
    fwd[i]!.fill(0); bwd[i]!.fill(0);
  }
  const F = (i: number) => fwd[i]!;
  const B = (i: number) => bwd[i]!;

  // Forward reachability.
  F(0)[0] = 1; // state (j=0, r=0)
  for (let i = 0; i < n; i++) {
    const cur = F(i), nxt = F(i + 1);
    const v = cells[i]!;
    for (let j = 0; j <= k; j++) {
      for (let r = 0; r <= maxB; r++) {
        if (!cur[j * stride + r]) continue;
        // Place a filled cell: extends the open run of block j.
        if (v !== EMPTY && j < k && r < blocks[j]!) {
          nxt[j * stride + r + 1] = 1;
        }
        // Place an empty cell: only in a gap (r=0) or closing a full block.
        if (v !== FILLED) {
          if (r === 0) nxt[j * stride] = 1;
          else if (j < k && r === blocks[j]) nxt[(j + 1) * stride] = 1;
        }
      }
    }
  }
  // Valid end states: all blocks closed, either in a gap (k,0) or with the
  // last block ending exactly at the line's end (k-1, blocks[k-1]).
  const endStates: number[] = [k * stride];
  if (k > 0) endStates.push((k - 1) * stride + blocks[k - 1]!);
  let reachable = false;
  for (const s of endStates) if (F(n)[s]) { reachable = true; break; }
  if (!reachable) return null;

  // Backward completability.
  for (const s of endStates) B(n)[s] = 1;
  for (let i = n - 1; i >= 0; i--) {
    const cur = B(i), nxt = B(i + 1);
    const v = cells[i]!;
    for (let j = 0; j <= k; j++) {
      for (let r = 0; r <= maxB; r++) {
        let ok = false;
        if (v !== EMPTY && j < k && r < blocks[j]! && nxt[j * stride + r + 1]) ok = true;
        if (!ok && v !== FILLED) {
          if (r === 0 && nxt[j * stride]) ok = true;
          else if (j < k && r === blocks[j] && nxt[(j + 1) * stride]) ok = true;
        }
        if (ok) cur[j * stride + r] = 1;
      }
    }
  }

  // Per-cell possibilities from states that are both reachable and
  // completable.
  const out = new Int8Array(cells);
  for (let i = 0; i < n; i++) {
    if (cells[i] !== UNKNOWN) continue;
    const cur = F(i), nxt = B(i + 1);
    let canFill = false, canEmpty = false;
    for (let j = 0; j <= k && !(canFill && canEmpty); j++) {
      for (let r = 0; r <= maxB; r++) {
        if (!cur[j * stride + r]) continue;
        if (!canFill && j < k && r < blocks[j]! && nxt[j * stride + r + 1]) canFill = true;
        if (!canEmpty) {
          if (r === 0 && nxt[j * stride]) canEmpty = true;
          else if (j < k && r === blocks[j] && nxt[(j + 1) * stride]) canEmpty = true;
        }
        if (canFill && canEmpty) break;
      }
    }
    if (canFill && !canEmpty) out[i] = FILLED;
    else if (canEmpty && !canFill) out[i] = EMPTY;
    else if (!canFill && !canEmpty) return null; // cannot happen if reachable, kept as a guard
  }
  return out;
}

// ---------------------------------------------------------------------------
// Propagation over the whole grid. Mutates `grid`; returns 'solved',
// 'stuck' or 'contradiction'. Only lines through changed cells are
// re-solved, and line results are cached by their exact known-cell
// pattern, which makes search nodes cheap: a guess touches two lines and
// the cache answers for every line the guess did not change.
// ---------------------------------------------------------------------------

export type PropResult = 'solved' | 'stuck' | 'contradiction';

const lineCache = new Map<string, Int8Array | null>();
const LINE_CACHE_CAP = 300_000;

function solveLineCached(cells: Int8Array, blocks: number[], keyPrefix: string): Int8Array | null {
  let key = keyPrefix + blocks.join(',') + '|';
  for (let i = 0; i < cells.length; i++) key += cells[i] === UNKNOWN ? '?' : cells[i] === FILLED ? '#' : '.';
  const hit = lineCache.get(key);
  if (hit !== undefined) return hit;
  const solved = solveLine(cells, blocks);
  if (lineCache.size >= LINE_CACHE_CAP) lineCache.clear();
  lineCache.set(key, solved);
  return solved;
}

export function propagate(p: Puzzle, grid: Int8Array, seedRow = -1, seedCol = -1): PropResult {
  const { width: W, height: H } = p;
  const rowQueue: number[] = [];
  const colQueue: number[] = [];
  const rowIn = new Uint8Array(H);
  const colIn = new Uint8Array(W);
  if (seedRow < 0) {
    for (let r = 0; r < H; r++) { rowQueue.push(r); rowIn[r] = 1; }
    for (let c = 0; c < W; c++) { colQueue.push(c); colIn[c] = 1; }
  } else {
    rowQueue.push(seedRow); rowIn[seedRow] = 1;
    colQueue.push(seedCol); colIn[seedCol] = 1;
  }
  const line = new Int8Array(Math.max(W, H));
  while (rowQueue.length > 0 || colQueue.length > 0) {
    while (rowQueue.length > 0) {
      const r = rowQueue.pop()!;
      rowIn[r] = 0;
      for (let c = 0; c < W; c++) line[c] = grid[r * W + c]!;
      const solved = solveLineCached(line.subarray(0, W), p.rows[r]!, `r${r}|`);
      if (solved === null) return 'contradiction';
      for (let c = 0; c < W; c++) {
        if (solved[c] !== line[c]) {
          grid[r * W + c] = solved[c]!;
          if (!colIn[c]) { colQueue.push(c); colIn[c] = 1; }
        }
      }
    }
    while (colQueue.length > 0) {
      const c = colQueue.pop()!;
      colIn[c] = 0;
      for (let r = 0; r < H; r++) line[r] = grid[r * W + c]!;
      const solved = solveLineCached(line.subarray(0, H), p.cols[c]!, `c${c}|`);
      if (solved === null) return 'contradiction';
      for (let r = 0; r < H; r++) {
        if (solved[r] !== line[r]) {
          grid[r * W + c] = solved[r]!;
          if (!rowIn[r]) { rowQueue.push(r); rowIn[r] = 1; }
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return 'solved';
}

// ---------------------------------------------------------------------------
// Search: profile DP over rows in fixed order. Single cells in these
// randomly planted puzzles are nearly unconstrained and whole-row
// placements only bite after many rows, so instead every column carries
// the set of its automaton states still reachable under the rows placed
// so far, plus a precomputed backward table of the states that can still
// complete the rows below. Placing one cell updates one column's set; if
// the set stops intersecting the completable states, the partial row dies
// on the spot, cell by cell. Budgeted in cell attempts, never by the
// clock, so runs are deterministic.
// ---------------------------------------------------------------------------

export interface Budget { nodes: number }

interface ColAutomaton {
  stride: number;
  stateCount: number;
  // trans[state * 2 + value] -> next state or -1 (value 0 = empty, 1 = filled)
  trans: Int32Array;
  // back[t] = states at row boundary t that can complete rows t..H-1.
  back: Uint8Array[];
  endStateA: number; // (k, 0)
  endStateB: number; // (k-1, blocks[k-1]) or -1
}

function buildColumn(blocks: number[], height: number): ColAutomaton {
  const k = blocks.length;
  let maxB = 1;
  for (const b of blocks) if (b > maxB) maxB = b;
  const stride = maxB + 1;
  const stateCount = (k + 1) * stride;
  const trans = new Int32Array(stateCount * 2).fill(-1);
  for (let j = 0; j <= k; j++) {
    for (let r = 0; r <= maxB; r++) {
      const s = j * stride + r;
      if (j < k && r < blocks[j]!) trans[s * 2 + FILLED] = j * stride + r + 1;
      if (r === 0) trans[s * 2 + EMPTY] = j * stride;
      else if (j < k && r === blocks[j]) trans[s * 2 + EMPTY] = (j + 1) * stride;
    }
  }
  const endStateA = k * stride;
  const endStateB = k > 0 ? (k - 1) * stride + blocks[k - 1]! : -1;
  const back: Uint8Array[] = Array.from({ length: height + 1 }, () => new Uint8Array(stateCount));
  back[height]![endStateA] = 1;
  if (endStateB >= 0) back[height]![endStateB] = 1;
  for (let t = height - 1; t >= 0; t--) {
    const cur = back[t]!, nxt = back[t + 1]!;
    for (let s = 0; s < stateCount; s++) {
      for (const v of [EMPTY, FILLED]) {
        const ns = trans[s * 2 + v]!;
        if (ns >= 0 && nxt[ns]) { cur[s] = 1; break; }
      }
    }
  }
  return { stride, stateCount, trans, back, endStateA, endStateB };
}

function profileSearch(p: Puzzle, budget: Budget): Int8Array | null {
  const { width: W, height: H } = p;
  const cols: ColAutomaton[] = p.cols.map((blocks) => buildColumn(blocks, H));
  // colSets[c] = states of column c reachable after the rows placed so far.
  const colSets: Uint8Array[] = cols.map((col) => {
    const set = new Uint8Array(col.stateCount);
    set[0] = 1; // state (0, 0)
    return set;
  });
  for (let c = 0; c < W; c++) if (!cols[c]!.back[0]![0]) return null; // infeasible column

  const grid = new Int8Array(W * H).fill(UNKNOWN);
  // Row rest-length tables for the fit check inside a row.
  const rowRest: Int32Array[] = p.rows.map((blocks) => {
    const rest = new Int32Array(blocks.length + 1);
    for (let j = blocks.length - 1; j >= 0; j--) {
      rest[j] = rest[j + 1]! + blocks[j]! + (j + 1 < blocks.length ? 1 : 0);
    }
    return rest;
  });
  let aborted = false;

  // Place row r's cells left to right. j/run = the row automaton's state;
  // returns true when the whole puzzle is solved below this row.
  function placeRow(r: number): boolean {
    if (aborted) return false;
    if (r === H) return true;
    const blocks = p.rows[r]!;
    const k = blocks.length;
    const rest = rowRest[r]!;
    function cell(c: number, j: number, run: number): boolean {
      if (aborted) return false;
      if (c === W) {
        const endsOk = (j === k && run === 0) || (k > 0 && j === k - 1 && run === blocks[k - 1]);
        return endsOk && placeRow(r + 1);
      }
      // Remaining cells must still fit the rest of the row's blocks.
      const need = run > 0
        ? (blocks[j]! - run) + (j + 1 < k ? 1 + rest[j + 1]! : 0)
        : rest[j]!;
      if (W - c < need) return false;
      const col = cols[c]!;
      const set = colSets[c]!;
      const backNext = col.back[r + 1]!;
      // Value order: keep the row's fill ratio near its clue ratio.
      const order = (c & 1) === 0 ? [FILLED, EMPTY] : [EMPTY, FILLED];
      for (const v of order) {
        // Row automaton must accept v.
        let nj = j, nrun = run;
        if (v === FILLED) {
          if (j >= k || run >= blocks[j]!) continue;
          nrun = run + 1;
        } else {
          if (run === 0) { /* stay */ }
          else if (run === blocks[j]) { nj = j + 1; nrun = 0; }
          else continue;
        }
        if (budget.nodes <= 0) { aborted = true; return false; }
        budget.nodes--;
        // Column c consumes v: build the successor set and demand it can
        // still complete the rows below.
        const next = new Uint8Array(col.stateCount);
        let viable = false;
        for (let s = 0; s < col.stateCount; s++) {
          if (!set[s]) continue;
          const ns = col.trans[s * 2 + v]!;
          if (ns >= 0) {
            next[ns] = 1;
            if (backNext[ns]) viable = true;
          }
        }
        if (!viable) continue;
        colSets[c] = next;
        grid[r * W + c] = v;
        if (cell(c + 1, nj, nrun)) return true;
        colSets[c] = set;
        grid[r * W + c] = UNKNOWN;
        if (aborted) return false;
      }
      return false;
    }
    return cell(0, 0, 0);
  }

  return placeRow(0) ? grid : null;
}

// ---------------------------------------------------------------------------
// Local search for the large, loosely constrained puzzles, where exact
// search drowns: every row always holds an exact placement of its clue,
// and the state is judged by how far each column's run signature is from
// its clue. Min-conflicts moves re-place one row (the placement closest
// to its current one that flips a chosen cell of a violated column) and
// keep the change when the total penalty does not grow. A fixed-seed
// generator drives every choice, so runs are byte-identical.
// ---------------------------------------------------------------------------

function colPenalty(bits: Int8Array, blocks: number[]): number {
  let penalty = 0;
  let j = 0;
  let run = 0;
  for (let i = 0; i <= bits.length; i++) {
    const v = i < bits.length ? bits[i]! : EMPTY;
    if (v === FILLED) { run++; continue; }
    if (run > 0) {
      if (j < blocks.length) penalty += Math.abs(run - blocks[j]!);
      else penalty += run + 3;
      j++;
      run = 0;
    }
  }
  for (; j < blocks.length; j++) penalty += blocks[j]! + 3;
  return penalty;
}

// The placement of `blocks` in a line of length n minimizing a per-cell
// cost matrix (costE[i] for leaving cell i empty, costF[i] for filling
// it). Returns the placement and its total cost, or null if the clue
// cannot fit the line at all.
function costPlacement(
  blocks: number[], n: number, costE: Float64Array, costF: Float64Array,
): { place: Int8Array; cost: number } | null {
  const k = blocks.length;
  let maxB = 1;
  for (const b of blocks) if (b > maxB) maxB = b;
  const stride = maxB + 1;
  const stateCount = (k + 1) * stride;
  const INF = Infinity;
  const cost: Float64Array[] = Array.from({ length: n + 1 }, () => new Float64Array(stateCount).fill(INF));
  const prev: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(stateCount).fill(-1));
  cost[0]![0] = 0;
  for (let i = 0; i < n; i++) {
    for (let s = 0; s < stateCount; s++) {
      const base = cost[i]![s]!;
      if (base >= INF) continue;
      const j = Math.floor(s / stride), r = s % stride;
      for (const v of [EMPTY, FILLED]) {
        let ns = -1;
        if (v === FILLED) { if (j < k && r < blocks[j]!) ns = j * stride + r + 1; }
        else if (r === 0) ns = j * stride;
        else if (j < k && r === blocks[j]) ns = (j + 1) * stride;
        if (ns < 0) continue;
        const add = v === FILLED ? costF[i]! : costE[i]!;
        if (base + add < cost[i + 1]![ns]!) {
          cost[i + 1]![ns] = base + add;
          prev[i + 1]![ns] = s * 2 + v;
        }
      }
    }
  }
  let bestState = -1, bestCost = INF;
  const ends = [k * stride];
  if (k > 0) ends.push((k - 1) * stride + blocks[k - 1]!);
  for (const s of ends) if (cost[n]![s]! < bestCost) { bestCost = cost[n]![s]!; bestState = s; }
  if (bestState < 0 || bestCost >= INF) return null;
  const place = new Int8Array(n);
  let s = bestState;
  for (let i = n; i >= 1; i--) {
    const pv = prev[i]![s]!;
    place[i - 1] = pv % 2;
    s = Math.floor(pv / 2);
  }
  return { place, cost: bestCost };
}

// A random-but-deterministic placement: slack distributed by the LCG.
function randomPlacement(blocks: number[], n: number, next: () => number): Int8Array {
  const place = new Int8Array(n).fill(EMPTY);
  const k = blocks.length;
  const used = blocks.reduce((a, b) => a + b, 0) + Math.max(0, k - 1);
  const slack = n - used;
  const gaps = new Int32Array(k + 1);
  for (let s = 0; s < slack; s++) gaps[Math.floor(next() * (k + 1))]!++;
  let pos = 0;
  for (let j = 0; j < k; j++) {
    pos += gaps[j]!;
    for (let i = 0; i < blocks[j]!; i++) place[pos++] = FILLED;
    pos += 1; // separator (harmless past the last block)
  }
  return place;
}

export function localSearch(p: Puzzle, budget: Budget): Int8Array | null {
  const { width: W, height: H } = p;
  let state = 0x9e3779b9;
  const next = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x80000000;
  };
  const rowsPlace: Int8Array[] = [];
  const grid = new Int8Array(W * H);
  const colBits = new Int8Array(H);
  const penalties = new Int32Array(W);
  const rowCostE = new Float64Array(W);
  const rowCostF = new Float64Array(W);

  function columnPenaltyAt(c: number): number {
    for (let r = 0; r < H; r++) colBits[r] = grid[r * W + c]!;
    return colPenalty(colBits, p.cols[c]!);
  }
  function refreshPenalties(): number {
    let total = 0;
    for (let c = 0; c < W; c++) { penalties[c] = columnPenaltyAt(c); total += penalties[c]!; }
    return total;
  }
  function applyPlace(r: number, place: Int8Array): void {
    rowsPlace[r] = place;
    for (let c = 0; c < W; c++) grid[r * W + c] = place[c]!;
  }
  const rowBits = new Int8Array(W);
  const rowPenalties = new Int32Array(H);
  function rowPenaltyAt(r: number): number {
    for (let c = 0; c < W; c++) rowBits[c] = grid[r * W + c]!;
    return colPenalty(rowBits, p.rows[r]!);
  }
  function refreshRowPenalties(): void {
    for (let r = 0; r < H; r++) rowPenalties[r] = rowPenaltyAt(r);
  }
  // Re-place row r at its exactly optimal placement given every other
  // row: for each column, the penalty with this row's cell set empty or
  // filled is an exact per-cell cost, so the DP placement minimizes the
  // true total. Returns the improvement (<= 0 when applied).
  function optimizeRow(r: number): number {
    for (let c = 0; c < W; c++) {
      for (let i = 0; i < H; i++) colBits[i] = grid[i * W + c]!;
      const cur = colBits[r]!;
      colBits[r] = EMPTY;
      const penE = colPenalty(colBits, p.cols[c]!);
      colBits[r] = FILLED;
      const penF = colPenalty(colBits, p.cols[c]!);
      colBits[r] = cur;
      rowCostE[c] = penE - penalties[c]!;
      rowCostF[c] = penF - penalties[c]!;
    }
    const best = costPlacement(p.rows[r]!, W, rowCostE, rowCostF);
    if (best === null || best.cost >= -1e-9) return 0;
    applyPlace(r, best.place);
    return best.cost;
  }
  // The mirror move: re-place column c at its optimal placement given
  // every other column, judged by the row penalties.
  const colCostE = new Float64Array(H);
  const colCostF = new Float64Array(H);
  function optimizeCol(c: number): number {
    refreshRowPenalties();
    for (let r = 0; r < H; r++) {
      for (let i = 0; i < W; i++) rowBits[i] = grid[r * W + i]!;
      const cur = rowBits[c]!;
      rowBits[c] = EMPTY;
      const penE = colPenalty(rowBits, p.rows[r]!);
      rowBits[c] = FILLED;
      const penF = colPenalty(rowBits, p.rows[r]!);
      rowBits[c] = cur;
      colCostE[r] = penE - rowPenalties[r]!;
      colCostF[r] = penF - rowPenalties[r]!;
    }
    const best = costPlacement(p.cols[c]!, H, colCostE, colCostF);
    if (best === null || best.cost >= -1e-9) return 0;
    for (let r = 0; r < H; r++) {
      grid[r * W + c] = best.place[r]!;
      rowsPlace[r]![c] = best.place[r]!;
    }
    return best.cost;
  }

  const RESTARTS = 8;
  for (let restart = 0; restart < RESTARTS && budget.nodes > 0; restart++) {
    rowsPlace.length = 0;
    for (let r = 0; r < H; r++) applyPlace(r, randomPlacement(p.rows[r]!, W, next));
    rowsPlace.length = H;
    let total = refreshPenalties();
    if (total === 0) return grid;
    let rounds = 0;
    while (budget.nodes > 0 && rounds < 80) {
      rounds++;
      let improved = 0;
      for (let r = 0; r < H && budget.nodes > 0; r++) {
        budget.nodes -= 2 * W;
        improved += optimizeRow(r);
      }
      total = refreshPenalties();
      if (total === 0) return grid;
      for (let c = 0; c < W && budget.nodes > 0; c++) {
        budget.nodes -= 2 * H;
        improved += optimizeCol(c);
      }
      total = refreshPenalties();
      if (total === 0) return grid;
      if (improved === 0) {
        // Local minimum: perturb a few rows and keep descending.
        for (let kcount = 0; kcount < 4; kcount++) {
          const kr = Math.floor(next() * H);
          applyPlace(kr, randomPlacement(p.rows[kr]!, W, next));
        }
        total = refreshPenalties();
        if (total === 0) return grid;
      }
    }
  }
  return null;
}

// Solve one puzzle. Returns a fully solved grid, or the most-propagated
// partial grid if the budget ran out (unknowns left as UNKNOWN).
// Cell DFS on an already-propagated grid: the right finisher when
// propagation leaves only a few percent of cells open (the small, dense
// tier), where each guess cascades through the line solver.
function dfsCells(p: Puzzle, grid: Int8Array, budget: Budget, seedRow = -1, seedCol = -1): Int8Array | null {
  const status = propagate(p, grid, seedRow, seedCol);
  if (status === 'contradiction') return null;
  if (status === 'solved') return grid;
  if (budget.nodes <= 0) return null;
  let idx = -1;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) { idx = i; break; }
  if (idx < 0) return null;
  const row = Math.floor(idx / p.width);
  const col = idx % p.width;
  for (const value of [FILLED, EMPTY]) {
    if (budget.nodes <= 0) return null;
    budget.nodes--;
    const next = new Int8Array(grid);
    next[idx] = value;
    const solved = dfsCells(p, next, budget, row, col);
    if (solved !== null) return solved;
  }
  return null;
}

export function solvePuzzle(p: Puzzle, budget: Budget): Int8Array {
  lineCache.clear(); // patterns are per-puzzle; never share across puzzles
  // First the exact deduction pass.
  const partial = new Int8Array(p.width * p.height).fill(UNKNOWN);
  const status = propagate(p, partial);
  if (status === 'solved') return partial;
  let unknowns = 0;
  for (const v of partial) if (v === UNKNOWN) unknowns++;
  const frac = unknowns / partial.length;
  if (status !== 'contradiction' && frac <= 0.10) {
    // Nearly determined: finish the residual cells exactly.
    const solved = dfsCells(p, new Int8Array(partial), budget);
    if (solved !== null) return solved;
  } else {
    // Loose and large: local search over row placements, then the exact
    // profile search with whatever budget remains.
    const solved = localSearch(p, budget);
    if (solved !== null) return solved;
    if (budget.nodes > 0) {
      const exact = profileSearch(p, budget);
      if (exact !== null) return exact;
    }
  }
  // Budget exhausted: hand back the propagated grid so the answer is at
  // least well-formed.
  return partial;
}
