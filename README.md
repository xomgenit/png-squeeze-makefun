# png-squeeze-makefun

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/xomgenit/png-squeeze-makefun/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/xomgenit/png-squeeze-makefun/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG recompression for 1280×720 screenshots, built for make.fun's
"Squeeze screenshots into the smallest PNG, 27 November 2026" bounty ($100 in USDC).

The program decodes each stored RGBA PNG, tries every legal colour-type form
(palette by count / by luminance, grey, grey+alpha, RGB, RGBA, single-colour
tRNS key), filters each form several ways (fixed filters, minimum-sum,
fewest-pairs, brute-force per row weighed by zlib with the preceding bytes as
dictionary), then compresses the winner with zlib level 9 variants and with a
built-in optimal-parse deflate (hash-chain LZ77 + shortest-path parse under
iterated Huffman costs), keeping the smallest exact file. Deterministic:
work is bounded by image size only — no clock, no randomness.

Referral code: `x90fkarn`

## Run

```sh
node main.ts
# local test against the practice set:
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/image.png`, writes `/output/<id>/image.png` for every
instance in one run (Node 22, built-in modules only).
