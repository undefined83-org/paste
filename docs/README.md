# Docs starter

The documentation site every product copies. It is an [Astro](https://astro.build) +
[Starlight](https://starlight.astro.build) project that already has the layout, the
placeholder pages and the CI the documentation standard asks for.

**What goes in the docs, page by page, is defined in [`DOCS.md`](../DOCS.md).** This file
only covers the mechanics. Each placeholder page repeats its part of DOCS.md in a
"What belongs on this page" box; replace the placeholder text and delete the box.

Docs change in the same merge request as the behaviour they describe.

**In this repository** (paste): the site sources are `astro.config.mjs`, `package.json` and
`src/` in this folder. The other Markdown files in `docs/` (`conversions.md`,
`object-storage.md`, `backup-restore-contract.md` and the rest) are the engineering notes the
code and `CLAUDE.md` link to; they are not part of the site. The token files `semantic.css`
(design-system v0.6.1) and `theme.css` (Paste's `ia` theme from the same release) live
in `src/styles/` next to `docs.css`, and `src/assets/fonts/` holds the Latin subset of the
app's vendored fonts. The `pages` job publishes `docs/dist` directly, because the repository
root already has the app's `public/` directory.

## Copy it into a product

A new product that starts from this template already has `docs/`, the `docs` and `pages`
CI jobs, and `styles/`. For an existing product:

1. Copy `docs/` to the root of the repository.
2. Copy the `docs` and `pages` jobs from this template's `.gitlab-ci.yml` (add a `deploy`
   stage if the file has none).
3. The site takes its colours and fonts from `styles/semantic.css` and `styles/theme.css`
   at the repository root. If they live elsewhere, fix the two `@import` paths at the top
   of `docs/src/styles/docs.css`.
4. In **Settings → Pages**, check that Pages is enabled; after the first merge to `main` the
   site is at the project's Pages URL. Link it from the README.

## Fill it in

1. Edit the `product` block at the top of `astro.config.mjs`: title, description, logo and
   repository URL. Replace `src/assets/logo.svg` and `public/favicon.svg`.
2. Write the Overview first (`src/content/docs/getting-started/overview.mdx`), then the
   rest in sidebar order.
3. Rename the example pages (`your-first-task`, `example-feature`, `example-integration`)
   and add one page per task, capability and integration in the same folder. A page's
   place in its group comes from `sidebar.order` in its frontmatter.
4. Delete the Integrations group if the product connects to nothing: remove
   `src/content/docs/integrations/` and its entry in the `sidebar` list.

Pages live in `src/content/docs/`, one folder per sidebar group:

| Folder | Sidebar group | What it holds (details in DOCS.md) |
|---|---|---|
| `index.mdx` | Landing page | One sentence, two buttons, capability cards, short quickstart |
| `getting-started/` | Getting started | Overview (start here), Quickstart, Key concepts |
| `using/` | Using *product* | One guide per main task |
| `features/` | Features | One page per capability |
| `integrations/` | Integrations | One page per external system; delete if unused |
| `operations/` | Operations | Deployment, Configuration, Releases, Monitoring, Troubleshooting |
| `developer/` | Developer guide | Architecture, Local development, Contributing |
| `reference/` | Reference | API, Configuration reference, FAQ, Glossary |

### Writing pages

- **Links:** write internal links from the site root, for example
  `[Deployment](/operations/deployment/)`, in Markdown links, `<LinkCard href>`,
  `<LinkButton href>` and hero actions. The site is served under a sub-path on GitLab
  Pages; `src/plugins/base-links.mjs` adds that path at build time. Raw HTML `<a>` tags are
  not rewritten, so use Markdown links. The build fails on any broken internal link or
  missing `#anchor`.
- **Diagrams:** a fenced code block marked `mermaid` renders as a diagram and follows the
  light/dark theme. See the Overview and Architecture pages for examples, and
  [the Mermaid syntax](https://mermaid.js.org/intro/syntax-reference.html).
- **Components:** `.mdx` pages can import Starlight's components: `Card`, `CardGrid`,
  `LinkCard`, `Tabs`/`TabItem`, `Steps`, `Aside`. Markdown pages get callouts with
  `:::tip`, `:::note`, `:::caution` and `:::danger`. See
  [Starlight's component guide](https://starlight.astro.build/components/using-components/).

## Run it locally

Node 22.12 or newer.

```sh
cd docs
npm ci
npm run dev      # http://localhost:4321, reloads on save
npm run build    # the CI check: fails on build errors and broken links
```

`dev` and `build` first run `scripts/app-tsconfig-stub.mjs`. The app's root
`tsconfig.json` extends `.svelte-kit/tsconfig.json`, which only `svelte-kit sync` creates,
and Vite reads it while loading `astro.config.mjs`; the script writes an empty stub when
that file is missing and never touches an existing one.

To check the site under a Pages-style sub-path the way CI builds it:

```sh
CI_PAGES_URL=http://localhost:8000/group/project npm run build
mkdir -p /tmp/pages/group && cp -R dist /tmp/pages/group/project
python3 -m http.server 8000 -d /tmp/pages   # open http://localhost:8000/group/project/
```

## Theme

`src/styles/docs.css` maps Starlight's CSS variables onto the template's token names
(`--color-*`, `--font-*`, `--radius-*`), so the docs use the product's brand from
`src/styles/theme.css` in both light and dark mode. Change the brand in design-system
and copy it here, not in `docs.css`.
Starlight switches themes with `data-theme="light|dark"` on `<html>`, the same attribute
the token contract uses.

Paste's theme sets its own dark palette. Contract names it leaves out (`--color-bg-alt`,
`--color-surface-2` and a few more) are mixed from its own values in the derived block of
`theme.css`, so nothing falls back to the neutral greys.

The header carries the U83 endorsement (upstream#15): `src/components/SiteTitle.astro`
overrides Starlight's site title and adds "by U83", linking to https://github.com/undefined83-org, with
the traced marks in `src/assets/brand/`. Those files are byte-identical copies of
`static/brand/u83-mark-on-{light,dark}.svg` in brand-assets; copy them
again from there, never redraw them.

## CI

- **`docs`** (merge requests and `main`): `npm ci && npm run build` in `docs/`. It fails on
  build errors and on broken internal links, checked by
  [starlight-links-validator](https://github.com/HiDeoo/starlight-links-validator).
- **`pages`** (`main` only): publishes the `docs` build to GitLab Pages. `astro.config.mjs`
  derives `site` and `base` from `CI_PAGES_URL`, so the site works under the Pages path
  (for example `https://pages.example/<group>/<project>/`).

## Why these packages

- **Starlight** for layout, navigation, search (Pagefind) and dark/light mode out of the
  box.
- **astro-mermaid** for diagrams. It renders Mermaid in the browser, switches the diagram
  theme with the site theme, and supports Astro 7's default Markdown engine. The main
  alternative, rehype-mermaid, renders at build time through Playwright, which would put a
  headless browser in every product's docs CI job and needs extra work to follow the
  theme. astro-mermaid is actively released and supports Astro 4 to 7. It pins `mermaid`
  to 11.x (its supported range); upgrade mermaid when astro-mermaid supports 12.
- **starlight-links-validator** to fail the build on broken internal links and anchors.
- **starlight-llms-txt** to publish `/llms.txt`, `/llms-full.txt` and `/llms-small.txt` for
  AI readers (upstream#15).
  It is maintained by a Starlight core maintainer.
