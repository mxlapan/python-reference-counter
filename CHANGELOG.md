# Changelog

**English** | [简体中文](./CHANGELOG.zh-CN.md)

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and this project adheres (as applicable) to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.2.0] - 2026-12-16
### Added
- Extension icon. Without one, the Extensions view showed a placeholder icon, and in a narrow sidebar the extension's name was out of line with the others
- CodeLens for Python cells in Jupyter notebooks
- Simplified Chinese translations for the settings, CodeLens text, tooltips and the install prompt
- Tooltips on CodeLenses

### Changed
- Saving a file now re-checks counts only in files that are currently visible; other files are re-checked the next time they are shown. Previously every save re-queried every cached count in every open file, which kept the language server busy when auto-save was on
- The suggestion to install the Python extension now appears only when no Python language server responds. Previously it appeared at startup whenever Microsoft's Python extension was not installed, even if another language server was in use
- The `…` placeholder and `? references` are no longer clickable (clicking them opened an empty references view)
- The minimum VS Code version is now 1.74
- Setting descriptions are rendered as Markdown

### Performance
- The fallback text scan (used only when there is no language server) reads files in parallel and reuses its index across files, instead of rescanning the workspace every time you switch files

### Fixed
- A scan cancelled partway through could be cached and reused as if it were complete
- A re-check requested while another re-check of the same file was running was dropped

### Internal
- CI runs compile, lint, the tests and packaging on every push and pull request
- The release workflow runs the tests first, checks that the tag matches the `package.json` version, and also publishes to Open VSX when an `OVSX_PAT` secret is set
- Tests for the caching and re-check logic

## [2.1.0] - 2026-08-25
### Fixed
- Workspace text scan no longer runs when a non-Microsoft language server is in use. Server detection sniffed for the `ms-python.python` / `ms-python.vscode-pylance` extension ids, so Pyright, basedpyright, Jedi and Ruff users — and anyone whose Python extension lives on the other side of a Remote/WSL split, where `getExtension` cannot see it — were classified as "no language server" and got the workspace-wide scan on every symbol. Detection is now capability-based: the scan is disabled the moment any server answers a document-symbol or reference query
- No scan can run during the first seconds after activation either: a server that has not started yet looked exactly like no server at all, which is precisely when a workspace-wide scan is most damaging. Symbols show the neutral "…" placeholder until detection settles
- The indexing state machine could deadlock. Symbols left pending when their editor closed or scrolled out of view were never removed, so the pending set never drained: the retry budget was never reset and the one-shot verification pass never ran. Pending entries now expire, and the state is per-document instead of shared across the whole workspace (one slow file used to spend the budget for every other file)
- The verification pass now runs again for every later indexing episode (language-server restart, interpreter switch, large checkout), not just the first one
- Method reference counts are no longer post-filtered by the `object.method` heuristic when the language server produced them. Lenses discovered by the regex fallback (which happens while the server is still indexing) were being filtered as if their references were guessed, under-counting methods referenced in any other form

### Performance
- Counts are cached per symbol path (`Outer.method`) rather than per document version, so an edit no longer invalidates the whole file. While typing, cached counts are served synchronously and a single re-query runs once editing pauses; previously every keystroke re-queried the language server once per visible symbol
- Reference queries are now bounded (6 concurrent) and de-duplicated. A screenful of lenses used to fire one concurrent request per symbol at the language server
- Document symbols are cached per document version, so a retry tick, a verification refresh and a scroll no longer each pay a round trip to the language server
- The no-server scan builds one shared index for every symbol name in the requesting file instead of re-scanning the workspace once per symbol, and it keeps no file text in memory. Scan results are capped at 5000 files, skip files above 2 MB, and honour the user's `files.exclude` / `search.exclude` settings
- Retries back off (1s → 15s, up to 3 minutes) instead of giving up after 16 seconds, so counts still fill in on a large workspace that takes a minute to index. If the server never answers, the lens falls back to a scanned count rather than a confidently wrong 0 — and switches back to semantic counts if the server later recovers

### Added
- `pythonReferenceCounter.countImports` setting (default `false`). A language server reports the name in `from module import name` as a reference, so every symbol used from another file counted its import as a use site. Imports are now excluded by default — a symbol imported once and called once reads `1 reference`, not `2`. Set the option to `true` to restore the previous behaviour

### Changed
- Symbols whose name starts with `__` no longer get a CodeLens. Dunder methods (`__init__`, `__str__`, `__enter__`, ...) are invoked implicitly by the interpreter, so their reference count is meaningless: a class instantiated all over the workspace still showed `__init__` as unreferenced. Both underscore pairs are required, so a name-mangled member (`__private`), whose call sites are ordinary and countable, keeps its count

### Accuracy
- Counts taken while the language server was still building its index are corrected automatically. A partially built index answers reference queries with a partial — but non-empty, and therefore trusted — result, and such a count never went through the "still indexing" path, so nothing ever re-checked it. Every document now gets one unconditional re-check a few seconds after its first counts land
- Saving a Python file re-checks the cached counts of every other open file. Counts are cached per symbol and survive edits, so a call site added in one file used to leave the counts of the file it calls out of date. A cached count older than a minute is re-checked as well, covering unsaved edits elsewhere
- Re-checks run in the background and repaint only when a number actually changed, instead of dropping the cache and forcing every lens in the file to be re-resolved
- Document symbols are no longer cached for the lifetime of a document version: a truncated symbol list returned by a still-indexing server could otherwise leave symbols without a lens until the next edit

- The no-server scan no longer counts occurrences inside string literals and docstrings, no longer mistakes a string prefix (`f"..."`, `rb'...'`) for an identifier, and no longer loses the rest of a line to a `#` that is inside a string. Identifiers inside f-string `{...}` interpolations are counted, since those are real references
- Symbols that share a dotted path within one file (`@overload`, `if TYPE_CHECKING:` branches) no longer share a cache entry

## [2.0.2] - 2026-07-16
### Fixed
- CodeLens counts no longer flicker (0 → N → 0 → N) when a file is first opened while the language server is still indexing. The bounded re-resolve used to clear the whole resolve cache on every retry, forcing already-correct counts to re-query mid-indexing and momentarily drop back to 0; retries now re-resolve only the still-pending symbols, so a count that has been shown never regresses
- While indexing, unresolved symbols now show a neutral "…" placeholder instead of a misleading "0 references"; the real count fills in once the server responds
- Once indexing settles (every pending symbol has resolved), a one-shot verification pass re-resolves all cached counts against the complete index, so values captured from a partially built index are corrected to their final accurate ones

## [2.0.1] - 2026-07-11
### Fixed
- Explorer file tree no longer flickers on WSL/macOS. The no-server fallback used to open every workspace `.py` file, once per symbol, and it fired while a real language server (Pylance) was merely still indexing (reference queries momentarily return empty). It now runs only when there is genuinely no Python language server installed, reads file bytes via `fs.readFile` instead of opening documents, and shares a short-lived scan across a file's symbols
- Inaccurate counts while a language server is indexing. Present-but-not-yet-ready servers no longer fall through to the over-counting regex text scan; the count is left uncached and a bounded re-resolve corrects it automatically once indexing finishes (no manual edit needed)
- Refresh CodeLenses when a Python language server is enabled/disabled after activation, so counts upgrade to (or fall back from) semantic results automatically

## [2.0.0] - 2026-05-30
### Added
- `pythonReferenceCounter.enableFallbackWorkspaceScan` setting (default `true`) to control the no-language-server text-scan safety net
- `pythonReferenceCounter.enableFor` setting (`both` | `classes` | `functions`, default `both`) replacing the separate class/function toggles

### Removed (breaking)
- Removed `pythonReferenceCounter.enableForClasses` and `pythonReferenceCounter.enableForFunctions` — use the single `enableFor` setting instead
- Removed `pythonReferenceCounter.includeDefinition`: the definition is now always excluded from the count, matching the "N references" convention used by PyCharm and VS Code's own reference CodeLens

### Fixed
- CodeLens now points at the symbol name instead of the keyword for short names (e.g. `def f`), so reference resolution works for them
- Settings changes now refresh CodeLenses immediately via `onDidChangeCodeLenses` (previously the no-arg `executeCodeLensProvider` call did nothing)
- Rewrote the fallback workspace scan to use the stable `findFiles` API with correct async handling (the previous `findTextInFiles` path was a proposed API that silently failed / could hang in released VS Code)
- Error fallback lens no longer carries an empty command string
- Diagnostic logging now uses a dedicated output channel (Output ▸ "Python Reference Counter") instead of writing to the shared Debug Console

### Performance & accuracy
- The naive workspace text scan now runs only when the language server resolves nothing for a symbol (no Python extension, or not yet indexed). Previously it could open every `.py` file whenever references looked local-only; now semantic results from Pylance are trusted directly, removing both the I/O cost and the false positives from comments/strings
- Detects when no Python language server is installed and offers (once) to install the official Python extension; refreshes counts automatically if a server appears later

### Changed
- Symbol detection now prefers `vscode.executeDocumentSymbolProvider` (semantic: exact name ranges and correct class/function/method kinds), falling back to the regex scan only when no language server responds
- Reference counts are de-duplicated; method dot-filtering is applied only on the regex fallback path (semantic references are trusted as-is)
- Resolved counts are cached per document version (cleared on edits and settings changes) to keep scrolling responsive
- Regex fallback: classifies methods vs. nested/plain functions via enclosing block and skips `class`/`def` text inside triple-quoted strings; workspace fallback scan skips line comments
- Moved `@vscode/vsce` to `devDependencies` so it is not bundled into the published VSIX
- `.vscodeignore` no longer ships compiled tests, source maps, or `.vscode-test.mjs`
- Bumped `@vscode/vsce` to ^3.9.1 and pinned patched transitive deps; `npm audit` reports 0 vulnerabilities
- README requirements/limitations clarified to match actual behavior

## [1.0.0] - 2025-08-08
### Added
- Initial release
- CodeLens reference counts for Python functions, methods, and classes
- Smart filtering for method call sites (exclude definitions / class headers)
- Settings: showZeroReferences, includeDefinition, enableForClasses, enableForFunctions, enableFallbackWorkspaceScan

---

[2.0.2]: https://github.com/mxlapan/python-reference-counter/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/mxlapan/python-reference-counter/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/mxlapan/python-reference-counter/compare/v1.0.0...v2.0.0
[1.0.0]: https://github.com/mxlapan/python-reference-counter/releases/tag/v1.0.0