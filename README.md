[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/gongjue1/makefun-png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/gongjue1/makefun-png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# Squeeze screenshots into the smallest PNG

Special-purpose repository created for this make.fun bounty entry:
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)
($100 prize pool, 50 paid places; entries close 29 Nov 2026, 13:00 Beijing).

## What the program does

`main.ts` (Node, standard library only, no network) reads every screenshot
under the input directory (`/input/<id>/image.png`, or `$MAKEFUN_INPUT_DIR`)
and writes a losslessly re-encoded, much smaller PNG to the output directory
(`/output/<id>/image.png`, or `$MAKEFUN_OUTPUT_DIR`). Decoded pixels are
exactly the input's in all four channels, including the RGB of fully
transparent pixels, and two runs produce byte-identical outputs.

## How it squeezes

1. Decode the stored RGBA screenshot to raw pixels.
2. Analyse the image: is it flat (at most 256 colours), grey, fully opaque,
   or keyed by a single fully transparent colour?
3. Pick the cheapest PNG colour type that still holds the image exactly:
   palette (type 3, transparent entries first so `tRNS` stays short, tried in
   luminance and frequency order), grey (0), grey + `tRNS` key, grey+alpha
   (4), RGB (2), RGB + `tRNS` key, or RGBA (6) when nothing reduces.
4. Filter every row with the best of the five PNG filters under two row
   heuristics (smallest sum of absolute signed filtered bytes; most zero
   bytes), plus a fixed-Paeth stream.
5. Deflate each candidate stream with several zlib level-9 settings and
   keep the smallest complete file.

## Practice-set results

On the kit's practice set (8 screenshots, official checker):

| | score (of 1,000,000) | time for 8 images |
| --- | --- | --- |
| this program | **640,599** | ~22 s |
| house baseline fixed-paeth 1.0.0 | 420,399 | ~3 s |

Every practice image came out exact and smaller than the baseline's answer
for the same image.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
# or with the default /input and /output:
node main.ts
```
