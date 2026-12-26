# Vendored webfonts

Self-hosted for `paste#7` requirement 14. Before this, `templates/base.html`
loaded these from `fonts.googleapis.com` and `fonts.gstatic.com`, so the page
could not render its own text without a third party and disclosed every visitor
to that third party on the sign-in page.

## What is here, read out of the files

Every value below comes from the `name` table of the shipped `.woff2` — family
from name ID 16/1, copyright from ID 0, version from ID 5 — **not** from an
upstream repository or a web page.

@qa's point, and it is the reason this section exists: *a notice copied from a
web page is wrong in a way nothing can detect; a notice read out of the file
cannot be.*

| family (name ID 16) | files | version | copyright (name ID 0) |
|---|---|---|---|
| Inter Tight | 7 | 3.004 | `Copyright 2022 The Inter Project Authors (https://github.com/rsms/inter-tight)` |
| JetBrains Mono | 6 | 2.211 | `Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono)` |
| Source Serif 4 | 6 | 4.004 | `© 2014 - 2021 Adobe Systems Incorporated (http://www.adobe.com/), with Reserved Font Name 'Source'.` |

All three declare `https://scripts.sil.org/OFL` as their licence URL. `OFL.txt`
carries those three notices verbatim above the SIL Open Font License 1.1 text.

### That table is also the identity evidence

`CHECKSUMS` proves **the bytes are the bytes**. It does not prove the bytes are
Inter Tight. A file vendored under the wrong name — the right family in
`jetbrains-mono-latin.woff2`, or a different family entirely — would pass every
other control here: checksums verify, the stylesheet references it, the embed
test finds it, the page renders in *a* real font, and nothing is red. **It fails
without looking like a failure.**

Reading the family out of the `name` table is what closes that. The 19 files
group into exactly three families, 7 + 6 + 6, and each family's name matches the
prefix of its filenames.

**This is currently a one-off measurement, not a test.** Turning it into an
assertion — every `*.woff2` declares the family its filename claims — is on
`#7`'s follow-up list.

## What these files are

The `.woff2` files are the exact bytes `fonts.gstatic.com` served on
2026-08-20 for the `css2?family=...` request that used to be in `base.html`.
They are **variable** fonts sliced to the requested weight range, one file per
(family, subset), which is why 19 files cover 10 weight declarations.

`../fonts.css` is Google's own stylesheet for that request with every `url()`
rewritten to `/static/fonts/`. Nothing else was changed: same weights, same
`font-display: swap`, same `unicode-range`, so the browser downloads the same
subsets at the same moments it always did.

## Integrity

`../CHECKSUMS` records `sha256sum` for every file here and for `../fonts.css`.
`verify:checksums` in `.gitlab-ci.yml` runs `sha256sum -c` and fails the
pipeline on any mismatch — the same shape status-page uses for its vendored
htmx and `sse.js`.

Regenerating any of this means re-running the fetch and updating `CHECKSUMS`
deliberately, which is the point: a font file that changes without anyone
deciding it should is exactly what the checksum is for.

## Reproducing the notices

```
pip install fonttools brotli
python3 -c "
from fontTools.ttLib import TTFont
f = TTFont('static/fonts/inter-tight-latin.woff2', lazy=True)
print({n.nameID: str(n) for n in f['name'].names if n.nameID in (0,1,5,16)})"
```
