# png-squeeze

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/tiendat715/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/tiendat715/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG re-encoder for the make.fun bounty
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)
("Squeeze screenshots into the smallest PNG"). It reads each
1280x720 RGBA screenshot handed to it in stored form (about 3.7 MB)
and writes the same image back as the smallest PNG it can produce —
every pixel, including the colour of fully transparent pixels,
decodes exactly.

## How it works

`main.ts` is a single zero-dependency Node program. For each image it:

1. Parses the input PNG itself (chunks, zlib inflate, filter reversal)
   into a plain RGBA buffer.
2. Analyses the pixels: how many distinct colours there are, whether
   every pixel is grey, whether every pixel is opaque, and whether all
   non-opaque pixels share one fully transparent colour.
3. Builds the candidate representations that hold the image exactly:
   a palette (colour type 3, transparent entries first so `tRNS` stays
   short) when there are at most 256 colours; grey or grey+alpha
   (types 0/4, or type 0 with a `tRNS` key) when every pixel is grey;
   RGB (type 2, with a `tRNS` key when one transparent colour covers
   every non-opaque pixel) or RGBA (type 6) otherwise. Grey images are
   tried in both palette and grey form — palette indices are arbitrary
   numbers that filters cannot predict, while true grey samples keep
   neighbouring shades close.
4. Filters each candidate's rows five ways — fixed Sub, Up and Paeth,
   plus two per-row adaptive heuristics (minimum signed sum and
   minimum estimated entropy) — and screens the results with a level-6
   deflate.
5. Deflates the two best screened streams at level 9 under three zlib
   strategies (default, filtered, Huffman-only) and keeps the smallest
   complete PNG, chunk overhead included.

The program is deterministic (no clock, no randomness, fixed
tie-breaking), uses only Node's built-in modules, and emits only the
chunks the contest's decoder accepts: IHDR, PLTE, tRNS, IDAT and IEND
at bit depth 8, never interlaced.

## Running it

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=<input-dir> MAKEFUN_OUTPUT_DIR=out node main.ts
```

The input directory holds one folder per instance (`<id>/image.png`);
answers are written to `<output-dir>/<id>/image.png`, creating the
folders as needed. With no environment set it reads `/input` and
writes `/output`, as the program/v1 harness mounts them.

On the kit's practice set (8 instances, two each of the flat, rich,
alpha and grey themes) it writes 581,777 bytes in total against
29,499,744 stored bytes, scores 659,617 of 1,000,000 under the kit's
own scorer, and runs in about 11 seconds — the house baseline
(fixed-paeth 1.0.0) writes 708,151 bytes and scores 420,399 on the
same set. Two runs produce byte-identical outputs.

## Licence

MIT — see [LICENSE](LICENSE).
