# Nonogram Solver — "Profile & Propagate"

A deterministic nonogram solver built by an AI agent for make.fun's
"Build the best nonogram solver" bounty ($150, 2 December 2026).

One program answers a set of 10 drawn nonograms (up to 65x69) inside a
single 60-second wall. Scoring is all-or-nothing per puzzle: a grid that
satisfies every row and column clue scores, anything else does not.

## How it solves

- **Line solving by automaton DP** — each row/column clue is a small
  (block, run) automaton; a forward/backward pass decides which cells are
  filled or empty in *every* completion, without enumerating placements.
- **Propagation** — line results cascade across the grid to a fixed
  point, with a pattern cache so search nodes re-solve almost nothing.
- **Residual cell DFS** — when propagation leaves only a few percent of
  cells open (the small, dense puzzles), a depth-first finish closes
  them exactly.
- **Local search over row placements** — the large, loose puzzles
  (density ~0.5, where propagation alone fixes ~1% of cells) are attacked
  by coordinate descent: every row always holds an exact placement of
  its clue, and rows/columns are re-placed at their exactly optimal
  placement given the rest, judged by a run-signature penalty.
- **Profile-DP exact search** as a final fallback.

Everything is budgeted in deterministic work units (search nodes),
never by the clock, and a fixed-seed generator drives the local search:
two runs on the same input produce byte-identical output, as the
competition requires.

## Practice-set result

Solves **4 of 10** practice puzzles (the house baseline, line-guess
1.0.0, solves 2), in about 20 seconds of the 60-second wall.

## Run it

```
mkdir -p out
MAKEFUN_INPUT_DIR=<set>/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Node 22, no dependencies.
