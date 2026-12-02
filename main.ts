// Nonogram solver entry for make.fun's nonogram-solver-01 competition.
//
// Reads every instance under MAKEFUN_INPUT_DIR (each a folder holding
// puzzle.txt), solves it with the engine in solver.ts, and writes
// solution.txt ('#' filled, '.' empty) under MAKEFUN_OUTPUT_DIR.
//
// The whole set shares one deterministic work budget, counted in search
// nodes and never read from the clock: the program is run twice on the
// scored set and the two runs must agree byte for byte, so nothing here
// depends on time, randomness or the environment. Unused budget from an
// easy puzzle rolls forward to the harder ones behind it.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePuzzle, solvePuzzle, UNKNOWN, FILLED, type Budget } from './solver.ts';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Total search nodes for the whole set. One node is one line-penalty
// evaluation in the local search (an optimize step charges 2 x the line
// length), so the budget tracks real work. Calibrated on the kit's
// practice set: the set finishes in about 6 s on one core, far inside
// the grader's 60-second wall, with the cap itself only reachable on a
// pathological draw.
const TOTAL_NODE_BUDGET = 2_200_000;

function entrySummary(): string {
  return 'nonogram solver: automaton-DP line solving + propagation + budgeted DFS';
}

function main(): void {
  console.log(entrySummary());
  const ids = readdirSync(INPUT_DIR).sort();
  const budget: Budget = { nodes: TOTAL_NODE_BUDGET };
  for (const id of ids) {
    const text = readFileSync(join(INPUT_DIR, id, 'puzzle.txt'), 'utf8');
    const puzzle = parsePuzzle(text);
    // Every puzzle may spend what is left, but a single puzzle may not
    // starve the rest of the set: it gets the remaining budget divided by
    // the puzzles still to come, times two; the last two split what
    // remains evenly, so the final puzzle is never starved to zero.
    const remaining = ids.length - ids.indexOf(id);
    const allowance = remaining <= 2 ? Math.floor(budget.nodes / remaining) : Math.floor((budget.nodes / remaining) * 2);
    const local: Budget = { nodes: Math.min(allowance, budget.nodes) };
    const before = local.nodes;
    const grid = solvePuzzle(puzzle, local);
    budget.nodes -= before - local.nodes;
    const lines: string[] = [];
    for (let r = 0; r < puzzle.height; r++) {
      let row = '';
      for (let c = 0; c < puzzle.width; c++) {
        row += grid[r * puzzle.width + c] === FILLED ? '#' : '.';
      }
      lines.push(row);
    }
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), lines.join('\n') + '\n');
    const solved = !grid.includes(UNKNOWN);
    console.log(`${id}: ${puzzle.width}x${puzzle.height} ${solved ? 'solved' : 'partial'} (nodes left ${budget.nodes})`);
  }
}

main();
