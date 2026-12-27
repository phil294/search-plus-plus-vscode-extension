## Changelog

Entries usually sorted by importance.

<!-- CHANGELOG_PLACEHOLDER -->

### v0.0.15 2026-12-27

- [`c29564f`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/c29564f) Add full FTS Index of Git history

- [`38fa50b`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/38fa50b) Change watcherExclude settings affected files to still show them in file picker, while still not fts indexing them
- [`0cfac95`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/0cfac95) Search results tree view: Implement sticky scroll by respecting `workbench.tree.enableStickyScroll` and `workbench.tree.stickyScrollMaxItemCount`

### v0.0.14 2026-12-14

- [`fef7e2b`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/fef7e2b) File picker startup speed
- [`511ff47`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/511ff47) Multi line search and live update highlights
- [`227d402`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/227d402) Fix search results tree nesting

### v0.0.13 2026-12-07

- [`e2a2433`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/e2a2433) Add new "Open Recently Modified File" and "Open Recently Modified File (with ignored)" commands
- [`b08ffec`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/b08ffec) Search: add option to search for all words throughout the files, not just same line

### v0.0.12 2026-11-30

Various performance and UX improvements. Things are pretty much where they need to be now, except indexing (on branch switch etc.) is annoyingly slow and needs further investigation.

- [`c5a3ac6`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/c5a3ac6) Fix synchronicity and don't drop index when existing db is big
- [`84f3e65`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/84f3e65) Don't bundle demo folder
- [`bef7ed6`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/bef7ed6) Fix file picker ranking, whole word searching, case sensitivity configurable, ctrl p delay
- [`e4ffb66`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/e4ffb66) Regex with fallback
- [`d6bc8f5`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/d6bc8f5) Include unsaved/open/external files in search and file picker, and ignore ENOENT
- [`42c935d`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/42c935d) Search include/exclude history
- [`2bbac00`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/2bbac00) Fix indexing freezes / concurrency
- [`bf19fd0`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/bf19fd0) Performance increase, parallel read while indexing
- [`9d3321a`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/9d3321a) Don't remember file picker/ctrl+t changes if no submitted/accepted
- [`c21b8ed`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/c21b8ed) Fix exclude nesteds in search view
- [`eebc542`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/eebc542) Fix OOM on large search inputs
- [`d8231de`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/d8231de) SQLite incremental vacuum for preserving more file space
- [`049e323`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/049e323) Fix search highlight of multiple words
- [`ab4e2a8`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/ab4e2a8) Speed up search include/exclude globbing
- [`0922ce1`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/0922ce1) Rank search results based on a complex ranking algorithm that should mirror the feeling how "well" they match each
- [`8bde26a`](https://github.com/phil294/search-plus-plus-vscode-extension/commit/8bde26a) Fix search highlights when collapsing/expanding results

### v0.0.11 2026-09-27

fix readme images

### v0.0.10 2026-09-27

Large overhaul. Basically turned this extension into AI slop now. However, there's been endless extensive performance optimizations with lots of tests in large projects. Basically, everything should still work the same, but better (and faster).

Notable difference since last release: We now aim at a complete native takeover, i.e. replacing the native file picker, search, and go-to definition. The shortcuts might not work right away for you - check the Readme for more details.

### v0.0.0 2024-06-01