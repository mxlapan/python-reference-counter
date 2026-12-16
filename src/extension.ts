import * as vscode from 'vscode';

// Regex fallback patterns, used only when no language server provides document
// symbols. Capture group 1 is the indentation, group 2 the symbol name.
const CLASS_DEF_RE = /^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)/;
const FUNC_DEF_RE = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/;

// String prefixes that must not be mistaken for an identifier reference when
// they immediately precede a quote (`f"..."`, `rb'...'`, ...).
const STRING_PREFIXES = new Set(['f', 'r', 'b', 'u', 'rb', 'br', 'fr', 'rf']);

type SymbolKind = 'class' | 'function' | 'method';
type TripleQuote = '"""' | "'''" | null;

class PythonSymbolCodeLens extends vscode.CodeLens {
  constructor(
    range: vscode.Range,
    public readonly uri: vscode.Uri,
    public readonly name: string,
    // Dotted path within the file (`Outer.method`, plus a `#2` suffix for
    // same-path duplicates such as @overload). Used as the cache key because it
    // survives edits elsewhere in the file — a position-based key does not,
    // which is what made every keystroke re-query the whole file.
    public readonly key: string,
    public readonly kind: SymbolKind,
    // True when the symbol came from the language server's document-symbol
    // provider (semantic) rather than the regex fallback.
    public readonly semantic: boolean,
    // Document version these ranges were computed from.
    public readonly version: number
  ) {
    super(range);
  }
}

// A resolved count. Kept across document versions and served immediately as a
// stale value while a revalidation is debounced, so typing never blanks or
// re-queries the counts of a whole file.
interface CountEntry {
  version: number;
  // Where the symbol was when this count was taken. Kept so a silent
  // re-check can re-query without waiting for the editor to re-provide.
  position: vscode.Position;
  at: number;
  title: string | null; // null = deliberately hidden (showZero=false, count 0)
  refs: vscode.Location[];
}

// Per-document state for the "language server is still indexing" episode.
interface IndexState {
  // key -> last time the symbol was seen still-pending. A pending lens that is
  // still on screen refreshes its timestamp on every retry; one that scrolled
  // out of view (or whose editor closed) goes stale and is evicted, so the set
  // always drains and the episode can end.
  pending: Map<string, number>;
  startedAt: number;
  delay: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  verifyTimer?: ReturnType<typeof setTimeout>;
  // A partially built index answers reference queries with a partial — but
  // non-empty, therefore "trusted" — result. Such a count is never pending, so
  // the episode-end re-check above would never cover it. Every document gets
  // one unconditional re-check shortly after its first counts land.
  firstCheckTimer?: ReturnType<typeof setTimeout>;
  firstCheckScheduled: boolean;
  verified: boolean;
  gaveUp: boolean;
}

// One frame per enclosing `class`/`def` block (regex fallback only), keyed by
// indentation, used to tell a method from a nested/plain function.
interface BlockFrame {
  indent: number;
  kind: 'class' | 'def';
  name: string;
}

// One occurrence of a tracked identifier found by the no-server text scan.
// Deliberately holds no text: the two facts the count needs (is it attribute
// access, is it a definition) are computed once, at index time.
interface Occurrence {
  uri: vscode.Uri;
  line: number;
  ch: number;
  attribute: boolean;
  imported: boolean;
}

interface Settings {
  enableFor: 'both' | 'classes' | 'functions';
  showZero: boolean;
  countImports: boolean;
  enableFallback: boolean;
}

// The two language-server queries the provider is built on. Injectable so the
// caching / retry / re-check logic can be exercised without a real server.
export interface LanguageFeatures {
  documentSymbols(uri: vscode.Uri): Thenable<(vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined>;
  references(uri: vscode.Uri, position: vscode.Position): Thenable<vscode.Location[] | undefined>;
}

const COMMAND_FEATURES: LanguageFeatures = {
  documentSymbols: uri => vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[]>(
    'vscode.executeDocumentSymbolProvider', uri
  ),
  references: (uri, position) => vscode.commands.executeCommand<vscode.Location[]>(
    'vscode.executeReferenceProvider', uri, position
  ),
};

export class PythonReferenceProvider implements vscode.CodeLensProvider {

  private readonly _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;

  // Fires (once per detection cycle) when a symbol had to be resolved with no
  // Python language server at all — the moment the degraded mode actually
  // kicks in, which is when recommending a server is worth an interruption.
  private readonly _onDidDetectNoLanguageServer = new vscode.EventEmitter<void>();
  public readonly onDidDetectNoLanguageServer = this._onDidDetectNoLanguageServer.event;
  private reportedNoLanguageServer = false;

  private readonly disposables: vscode.Disposable[] = [];

  // Optional diagnostic sink. When provided (by activate), debug lines go to a
  // dedicated Output channel instead of the shared Debug Console.
  constructor(
    private readonly log?: vscode.LogOutputChannel,
    private readonly features: LanguageFeatures = COMMAND_FEATURES
  ) {
    this.settings = readSettings();
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument(e => this.onDocumentChanged(e.document)),
      vscode.workspace.onDidCloseTextDocument(doc => this.forgetDocument(doc.uri.toString())),
      vscode.workspace.onDidSaveTextDocument(doc => this.onDocumentSaved(doc))
    );
  }

  private settings: Settings;

  // Sticky: set the moment ANY Python language server answers a symbol or a
  // reference query. Sniffing extension ids instead (the old approach) missed
  // Pyright/basedpyright/Jedi users, and missed a Python extension installed on
  // the other side of a remote/WSL split — both of which then went through the
  // naive workspace text scan, the original cause of Explorer flicker.
  private sawLanguageServer = false;

  // No scan may run in the first seconds after activation (or after a server
  // comes and goes): a server that has not started yet looks exactly like no
  // server at all, and that window is precisely when a workspace-wide scan is
  // most damaging. Symbols show the neutral placeholder until it closes.
  private detectionStartedAt = Date.now();
  private static readonly FALLBACK_GRACE_MS = 8000;

  // Document symbols per document version. A retry tick, a verification refresh
  // and a scroll all re-provide at the same version; without this each one paid
  // another round trip to the language server, and the lens line renders empty
  // while that is in flight — the blink that reads as flicker on a remote/WSL
  // host, where the round trip is slowest.
  private readonly symbolCache = new Map<string, { version: number; at: number; symbols: (vscode.DocumentSymbol | vscode.SymbolInformation)[] }>();
  // Short on purpose: long enough to absorb a burst of provides at one version
  // (scroll, retry tick, re-check), short enough that a truncated symbol list
  // captured while the server was still indexing cannot stick around.
  private static readonly SYMBOL_CACHE_TTL_MS = 3000;

  // Per-document counts, keyed by symbol path (see PythonSymbolCodeLens.key).
  private readonly counts = new Map<string, Map<string, CountEntry>>();
  private static readonly MAX_CACHED_DOCUMENTS = 64;

  // Symbol names last provided per document, so the no-server scan can index
  // every name of a file in a single pass instead of one pass per symbol.
  private readonly documentNames = new Map<string, Set<string>>();

  // Debounced revalidation: while the user types, cached counts are served
  // stale; a single re-query happens once editing pauses.
  private readonly revalidateTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private static readonly REVALIDATE_DELAY_MS = 500;

  // Reference queries are bounded and de-duplicated: a screenful of lenses used
  // to fire one concurrent request per symbol at the language server.
  private static readonly MAX_CONCURRENT_QUERIES = 6;
  private activeQueries = 0;
  private readonly queryWaiters: (() => void)[] = [];
  private readonly inFlightQueries = new Map<string, Promise<vscode.Location[]>>();

  // Shared index of the workspace text scan used by the no-server fallback. It
  // covers the union of the names requested so far, so moving between files
  // reuses it instead of rescanning the workspace for each file. A file watcher
  // (created on first use) and saves invalidate it; the TTL is only a backstop.
  private fallbackIndex: { at: number; names: Set<string>; index: Map<string, Occurrence[]> } | null = null;
  private fallbackInFlight: { names: Set<string>; promise: Promise<Map<string, Occurrence[]>> } | null = null;
  // Bumped on every invalidation, so a scan that was already running when a
  // file changed does not publish its (now outdated) result.
  private scanGeneration = 0;
  private scanWatcher?: vscode.FileSystemWatcher;
  private static readonly SCAN_TTL_MS = 5 * 60_000;
  private static readonly MAX_SCAN_FILES = 5000;
  private static readonly MAX_SCAN_FILE_BYTES = 2_000_000;
  private static readonly MAX_INDEXED_NAMES = 2000;
  private static readonly SCAN_CONCURRENCY = 16;

  // Saving a file can change the counts shown in every other file. Only files
  // on screen are re-checked (once saves pause); the rest are marked stale and
  // re-checked the next time they are shown.
  private readonly staleDocuments = new Set<string>();
  private readonly saveRecheckKeys = new Set<string>();
  private saveRecheckTimer?: ReturnType<typeof setTimeout>;
  private static readonly SAVE_RECHECK_DELAY_MS = 1000;

  // Bounded re-resolve used while a language server is present but still
  // indexing (references momentarily come back empty). Backs off so a large
  // workspace that takes a minute to index still ends up with real counts.
  private readonly indexStates = new Map<string, IndexState>();
  private static readonly RETRY_BASE_MS = 1000;
  private static readonly RETRY_MAX_MS = 15000;
  private static readonly RETRY_DEADLINE_MS = 180000;
  private static readonly PENDING_TTL_MS = 45000;
  private static readonly VERIFY_DELAY_MS = 1500;
  private static readonly FIRST_CHECK_DELAY_MS = 8000;

  /** Ask VS Code to re-resolve all CodeLenses (e.g. after a settings change). */
  public refresh(): void {
    this.settings = readSettings();
    this.clearCaches();
    this._onDidChangeCodeLenses.fire();
  }

  public dispose(): void {
    this.clearCaches();
    this._onDidChangeCodeLenses.dispose();
    this._onDidDetectNoLanguageServer.dispose();
    for (const d of this.disposables) { d.dispose(); }
    this.disposables.length = 0;
  }

  private clearCaches(): void {
    this.counts.clear();
    this.symbolCache.clear();
    this.lineCache.clear();
    this.documentNames.clear();
    this.staleDocuments.clear();
    this.saveRecheckKeys.clear();
    if (this.saveRecheckTimer) { clearTimeout(this.saveRecheckTimer); this.saveRecheckTimer = undefined; }
    this.invalidateScan();
    for (const key of [...this.indexStates.keys()]) { this.clearIndexState(key); }
    for (const timer of this.revalidateTimers.values()) { clearTimeout(timer); }
    this.revalidateTimers.clear();
  }

  private onDocumentChanged(document: vscode.TextDocument): void {
    if (document.languageId !== 'python') { return; }
    const key = document.uri.toString();
    if (this.counts.has(key)) { this.scheduleRevalidate(key); }
    // The no-server scan reads files from disk, so unsaved edits do not affect
    // it; a saved change does (handled by onDocumentSaved).
  }

  // Counts are cached per symbol and survive edits, so a call site added in the
  // saved file leaves other files' cached counts out of date. Re-checking every
  // cached file on every save (what this used to do) cost files × symbols
  // reference queries per save — with auto-save, a language server kept busy
  // for as long as the user typed. Now only files on screen are re-checked,
  // once saves pause; the rest are re-checked when they are next shown.
  private onDocumentSaved(document: vscode.TextDocument): void {
    if (document.languageId !== 'python') { return; }
    this.invalidateScan();
    const saved = document.uri.toString();
    for (const key of this.counts.keys()) {
      if (key !== saved) { this.saveRecheckKeys.add(key); }
    }
    if (this.saveRecheckKeys.size === 0) { return; }
    if (this.saveRecheckTimer) { clearTimeout(this.saveRecheckTimer); }
    this.saveRecheckTimer = setTimeout(() => {
      this.saveRecheckTimer = undefined;
      const visible = visibleDocumentKeys();
      for (const key of this.saveRecheckKeys) {
        if (visible.has(key)) { void this.recheckDocument(key); } else { this.staleDocuments.add(key); }
      }
      this.saveRecheckKeys.clear();
    }, PythonReferenceProvider.SAVE_RECHECK_DELAY_MS);
  }

  private forgetDocument(key: string): void {
    this.counts.delete(key);
    this.symbolCache.delete(key);
    this.lineCache.delete(key);
    this.documentNames.delete(key);
    this.staleDocuments.delete(key);
    this.saveRecheckKeys.delete(key);
    this.clearIndexState(key);
    const timer = this.revalidateTimers.get(key);
    if (timer) { clearTimeout(timer); this.revalidateTimers.delete(key); }
  }

  // Drop this document's counts once editing pauses, then re-query once. While
  // the timer is running, stale counts stay on screen instead of disappearing
  // or being recomputed on every keystroke.
  private scheduleRevalidate(key: string): void {
    const existing = this.revalidateTimers.get(key);
    if (existing) { clearTimeout(existing); }
    this.revalidateTimers.set(key, setTimeout(() => {
      this.revalidateTimers.delete(key);
      const byKey = this.counts.get(key);
      if (!byKey) { return; }
      // Only refresh if a count really is out of date. Every fire() repaints all
      // of the file's lenses, so a redundant one is a visible blink for nothing.
      const version = vscode.workspace.textDocuments.find(d => d.uri.toString() === key)?.version;
      if (version === undefined) { this.counts.delete(key); return; }
      let stale = false;
      for (const entry of byKey.values()) {
        if (entry.version !== version) { stale = true; break; }
      }
      if (!stale) { return; }
      this.counts.delete(key);
      this.staleDocuments.delete(key);
      this._onDidChangeCodeLenses.fire();
    }, PythonReferenceProvider.REVALIDATE_DELAY_MS));
  }

  // --- Indexing-episode state ---

  private indexStateFor(key: string): IndexState {
    let state = this.indexStates.get(key);
    if (!state) {
      state = {
        pending: new Map(), startedAt: Date.now(), delay: PythonReferenceProvider.RETRY_BASE_MS,
        firstCheckScheduled: false, verified: false, gaveUp: false
      };
      this.indexStates.set(key, state);
    }
    return state;
  }

  private clearIndexState(key: string): void {
    const state = this.indexStates.get(key);
    if (!state) { return; }
    if (state.retryTimer) { clearTimeout(state.retryTimer); }
    if (state.verifyTimer) { clearTimeout(state.verifyTimer); }
    if (state.firstCheckTimer) { clearTimeout(state.firstCheckTimer); }
    this.indexStates.delete(key);
  }

  // Schedule one bounded re-resolve, backing off between attempts. Genuinely
  // zero-reference symbols never get here (a working server returns at least the
  // declaration), so the budget can only be spent while indexing is in progress.
  private scheduleServerRetry(key: string, state: IndexState): void {
    if (state.retryTimer || state.gaveUp) { return; }
    const delay = state.delay;
    state.delay = Math.min(Math.round(state.delay * 1.6), PythonReferenceProvider.RETRY_MAX_MS);
    state.retryTimer = setTimeout(() => {
      state.retryTimer = undefined;

      // Evict symbols that stopped being re-resolved: their editor closed or
      // they scrolled out of view, and without this the pending set would never
      // drain — leaving the episode (and the retry budget) stuck forever.
      const cutoff = Date.now() - PythonReferenceProvider.PENDING_TTL_MS;
      for (const [pendingKey, seen] of state.pending) {
        if (seen < cutoff) { state.pending.delete(pendingKey); }
      }
      if (state.pending.size === 0) { this.settleIndexing(key, state); return; }

      if (Date.now() - state.startedAt > PythonReferenceProvider.RETRY_DEADLINE_MS) {
        // The server has had minutes and still resolves nothing. Stop showing a
        // placeholder and let the lens fall through to a best-effort count.
        state.gaveUp = true;
        state.pending.clear();
        this.logDebug(`giving up on language server references for ${key}`);
      }

      // Do NOT clear the counts here. Confident values are cached and must stay
      // put: re-resolving them risks catching the server on a transient empty
      // response mid-indexing, which is what made a shown count flicker back to
      // 0. Pending symbols are never cached, so re-firing re-resolves only them.
      this._onDidChangeCodeLenses.fire();
    }, delay);
  }

  // The last symbol blocked on indexing has resolved. Reset the budget for a
  // future episode and verify every cached count against the settled index.
  private settleIndexing(key: string, state: IndexState): void {
    state.startedAt = Date.now();
    state.delay = PythonReferenceProvider.RETRY_BASE_MS;
    state.gaveUp = false;
    if (state.verified || state.verifyTimer) { return; }
    state.verifyTimer = setTimeout(() => {
      state.verifyTimer = undefined;
      state.verified = true;
      void this.recheckDocument(key);
    }, PythonReferenceProvider.VERIFY_DELAY_MS);
  }

  // Re-query every cached count for a document in the background and repaint
  // only if a number actually changed. Dropping the cache and forcing a
  // re-provide (what this used to do) repainted the file's lenses every time,
  // even when nothing had changed — a blink for nothing.
  private async recheckDocument(docKey: string): Promise<void> {
    const byKey = this.counts.get(docKey);
    const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === docKey);
    if (!byKey || !document) { return; }
    // A re-check already running may have queried some symbols before the
    // change that prompted this one (e.g. a save); run once more after it.
    if (this.rechecking.has(docKey)) { this.recheckQueued.add(docKey); return; }

    this.rechecking.add(docKey);
    this.staleDocuments.delete(docKey);
    this.symbolCache.delete(docKey);
    try {
      await this.recheckEntries(docKey, document, byKey);
    } finally {
      this.rechecking.delete(docKey);
      if (this.recheckQueued.delete(docKey)) { void this.recheckDocument(docKey); }
    }
  }

  private async recheckEntries(docKey: string, document: vscode.TextDocument, byKey: Map<string, CountEntry>): Promise<void> {
    let changed = false;
    for (const [key, entry] of [...byKey]) {
      // Positions from an older version no longer point at the symbol; the
      // edit-driven revalidation path covers that case instead.
      if (entry.version !== document.version) { continue; }
      let locations: vscode.Location[];
      try {
        locations = await this.queryReferences(document.uri, entry.position);
      } catch (e) {
        this.logDebug('re-check failed', e);
        continue;
      }
      // Empty means the server went unready again — keep the confident value.
      if (locations.length === 0) { continue; }
      const refs = await this.withoutImports(this.dedupe(locations).filter(
        loc => !(loc.uri.toString() === docKey && loc.range.start.isEqual(entry.position))
      ));
      const title = this.countTitle(refs.length);
      if (title !== entry.title) {
        changed = true;
        this.logDebug(`re-check corrected ${key}: ${entry.title} -> ${title}`);
      }
      byKey.set(key, { ...entry, at: Date.now(), refs, title });
    }
    if (changed) { this._onDidChangeCodeLenses.fire(); }
  }

  // Backstop for counts invalidated by something we never saw: an unsaved edit
  // in another file, a refactor applied outside the editor. Costs nothing
  // visually — the repaint only happens if a number moved.
  private static readonly MAX_COUNT_AGE_MS = 60000;
  private readonly rechecking = new Set<string>();
  private readonly recheckQueued = new Set<string>();

  // Line text for reference locations, needed to tell an import from a use site.
  // Reads bytes via `fs.readFile` — never `openTextDocument`, which adds the
  // file to the editor model and churns the Explorer. Open documents are read
  // from memory so unsaved edits are respected.
  private readonly lineCache = new Map<string, { at: number; version: number; lines: string[] }>();
  private static readonly LINE_CACHE_TTL_MS = 10000;
  private static readonly MAX_LINE_CACHE_FILES = 100;

  private async linesOf(uri: vscode.Uri): Promise<string[] | null> {
    const key = uri.toString();
    const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === key);
    const version = open?.version ?? -1;
    const hit = this.lineCache.get(key);
    if (hit && hit.version === version && Date.now() - hit.at < PythonReferenceProvider.LINE_CACHE_TTL_MS) {
      return hit.lines;
    }

    let lines: string[];
    if (open) {
      lines = open.getText().split(/\r?\n/);
    } else {
      try {
        lines = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)).split(/\r?\n/);
      } catch {
        return null;
      }
    }
    this.lineCache.set(key, { at: Date.now(), version, lines });
    if (this.lineCache.size > PythonReferenceProvider.MAX_LINE_CACHE_FILES) {
      const oldest = this.lineCache.keys().next();
      if (!oldest.done && oldest.value !== key) { this.lineCache.delete(oldest.value); }
    }
    return lines;
  }

  private async withoutImports(refs: vscode.Location[]): Promise<vscode.Location[]> {
    if (this.settings.countImports || refs.length === 0) { return refs; }
    const out: vscode.Location[] = [];
    for (const ref of refs) {
      const lines = await this.linesOf(ref.uri);
      // Unreadable file — keep the reference rather than silently dropping it.
      if (!lines || !isImportReference(lines, ref.range.start.line)) { out.push(ref); }
    }
    return out;
  }

  private countTitle(count: number): string | null {
    if (!this.settings.showZero && count === 0) { return null; }
    return count === 1 ? vscode.l10n.t('{0} reference', count) : vscode.l10n.t('{0} references', count);
  }

  // One unconditional re-check per document, a few seconds after its first
  // counts land: a language server that is still building its index answers
  // with partial-but-non-empty results, which look exactly like final ones.
  private scheduleFirstCheck(docKey: string, state: IndexState): void {
    if (state.firstCheckScheduled) { return; }
    state.firstCheckScheduled = true;
    state.firstCheckTimer = setTimeout(() => {
      state.firstCheckTimer = undefined;
      void this.recheckDocument(docKey);
    }, PythonReferenceProvider.FIRST_CHECK_DELAY_MS);
  }

  public async provideCodeLenses(document: vscode.TextDocument, token: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
    if (token.isCancellationRequested) { return []; }

    const enableFor = this.settings.enableFor;
    const wants = (kind: SymbolKind, name: string) =>
      !isDunderName(name)
      && (enableFor === 'both' || (kind === 'class' ? enableFor === 'classes' : enableFor === 'functions'));

    // Preferred path: ask the language server for semantic document symbols.
    let lenses = await this.collectSemanticLenses(document, wants, token);
    // Fallback path: regex scan (no language server available).
    if (!lenses) { lenses = this.collectRegexLenses(document, wants, token); }

    const names = new Set<string>();
    for (const lens of lenses) { names.add((lens as PythonSymbolCodeLens).name); }
    this.documentNames.set(document.uri.toString(), names);
    return lenses;
  }

  // --- Semantic symbol collection (executeDocumentSymbolProvider) ---

  private async collectSemanticLenses(
    document: vscode.TextDocument,
    wants: (kind: SymbolKind, name: string) => boolean,
    token: vscode.CancellationToken
  ): Promise<vscode.CodeLens[] | null> {
    const docKey = document.uri.toString();
    const cached = this.symbolCache.get(docKey);
    let symbols: (vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined;
    if (cached && cached.version === document.version
      && Date.now() - cached.at < PythonReferenceProvider.SYMBOL_CACHE_TTL_MS) {
      symbols = cached.symbols;
    } else {
      try {
        symbols = await this.features.documentSymbols(document.uri);
      } catch (e) {
        this.logDebug('document symbol provider failed', e);
        return null;
      }
      if (symbols && symbols.length > 0) {
        this.symbolCache.set(docKey, { version: document.version, at: Date.now(), symbols });
      }
    }
    if (!symbols || symbols.length === 0 || token.isCancellationRequested) { return null; }
    this.noteLanguageServer('document symbols');

    const lenses: vscode.CodeLens[] = [];
    this.walkSymbols(symbols, document, wants, lenses, '', new Map());
    return lenses;
  }

  private walkSymbols(
    symbols: (vscode.DocumentSymbol | vscode.SymbolInformation)[],
    document: vscode.TextDocument,
    wants: (kind: SymbolKind, name: string) => boolean,
    out: vscode.CodeLens[],
    prefix: string,
    seen: Map<string, number>
  ): void {
    for (const sym of symbols) {
      const kind = this.mapSymbolKind(sym.kind);
      const isDocSymbol = (sym as vscode.DocumentSymbol).selectionRange !== undefined;
      // DocumentSymbol.selectionRange is the name range (ideal anchor for the
      // reference query); SymbolInformation only exposes a coarse location.
      const range = isDocSymbol
        ? (sym as vscode.DocumentSymbol).selectionRange
        : (sym as vscode.SymbolInformation).location.range;
      const path = prefix ? `${prefix}.${sym.name}` : sym.name;

      if (kind && wants(kind, sym.name)) {
        out.push(new PythonSymbolCodeLens(range, document.uri, sym.name, uniqueKey(path, seen), kind, true, document.version));
      }
      if (isDocSymbol) {
        const children = (sym as vscode.DocumentSymbol).children;
        if (children && children.length) {
          this.walkSymbols(children, document, wants, out, path, seen);
        }
      }
    }
  }

  private mapSymbolKind(kind: vscode.SymbolKind): SymbolKind | null {
    switch (kind) {
      case vscode.SymbolKind.Class:
        return 'class';
      case vscode.SymbolKind.Method:
      case vscode.SymbolKind.Constructor:
        return 'method';
      case vscode.SymbolKind.Function:
        return 'function';
      default:
        return null;
    }
  }

  // --- Regex fallback symbol collection ---

  private collectRegexLenses(
    document: vscode.TextDocument,
    wants: (kind: SymbolKind, name: string) => boolean,
    token: vscode.CancellationToken
  ): vscode.CodeLens[] {
    const lenses: vscode.CodeLens[] = [];
    const blockStack: BlockFrame[] = [];
    const seen = new Map<string, number>();
    let stringDelimiter: TripleQuote = null;

    for (let i = 0; i < document.lineCount; i++) {
      if (token.isCancellationRequested) { break; }
      const line = document.lineAt(i).text;

      const wasInString = stringDelimiter !== null;
      stringDelimiter = this.updateStringState(line, stringDelimiter);
      if (wasInString) { continue; } // whole line was inside a multi-line string

      const classMatch = CLASS_DEF_RE.exec(line);
      const funcMatch = !classMatch ? FUNC_DEF_RE.exec(line) : null;
      const match = classMatch ?? funcMatch;
      if (!match) { continue; }

      const indent = match[1].length;
      while (blockStack.length > 0 && blockStack[blockStack.length - 1].indent >= indent) {
        blockStack.pop();
      }
      const enclosing = blockStack[blockStack.length - 1];
      const name = match[2];
      const prefix = blockStack.map(f => f.name).join('.');
      const path = prefix ? `${prefix}.${name}` : name;
      const idx = match[0].length - name.length;

      blockStack.push({ indent, kind: classMatch ? 'class' : 'def', name });

      const kind: SymbolKind = classMatch ? 'class' : (enclosing?.kind === 'class' ? 'method' : 'function');
      if (!wants(kind, name)) { continue; }
      lenses.push(new PythonSymbolCodeLens(
        this.nameRange(i, idx, name), document.uri, name, uniqueKey(path, seen), kind, false, document.version
      ));
    }
    return lenses;
  }

  private nameRange(line: number, startChar: number, name: string): vscode.Range {
    return new vscode.Range(new vscode.Position(line, startChar), new vscode.Position(line, startChar + name.length));
  }

  // Heuristic triple-quote tracker (regex fallback only). Returns the delimiter
  // still open at end of line, or null. Intentionally simple: ignores escapes
  // and quotes embedded in single-line strings.
  private updateStringState(line: string, current: TripleQuote): TripleQuote {
    let state = current;
    for (let i = 0; i + 2 < line.length; i++) {
      const c = line.charCodeAt(i);
      if (c !== CH_DQUOTE && c !== CH_SQUOTE) { continue; }
      if (line.charCodeAt(i + 1) !== c || line.charCodeAt(i + 2) !== c) { continue; }
      const triple = c === CH_DQUOTE ? '"""' : "'''";
      if (state === null) {
        state = triple;
        i += 2;
      } else if (state === triple) {
        state = null;
        i += 2;
      }
    }
    return state;
  }

  // --- Resolve ---

  // Deliberately NOT async: a cached count must be applied in the same tick VS
  // Code asks for it. Returning a promise makes the editor paint the lens
  // without a label first and fill it in a frame later — the blink users see as
  // flicker, worst on a high-latency remote/WSL host.
  public resolveCodeLens(codeLens: vscode.CodeLens, token: vscode.CancellationToken): vscode.CodeLens | Promise<vscode.CodeLens> {
    if (!(codeLens instanceof PythonSymbolCodeLens) || token.isCancellationRequested) { return codeLens; }

    const docKey = codeLens.uri.toString();
    const cached = this.counts.get(docKey)?.get(codeLens.key);
    if (cached) {
      // A stale entry (from an older document version) is shown immediately and
      // re-queried once editing settles, so typing costs no server round trips.
      this.applyCount(codeLens, cached);
      if (cached.version !== codeLens.version) {
        this.scheduleRevalidate(docKey);
      } else if (this.staleDocuments.has(docKey)
        || Date.now() - cached.at > PythonReferenceProvider.MAX_COUNT_AGE_MS) {
        // Stale: another file was saved while this one was off screen.
        void this.recheckDocument(docKey);
      }
      return codeLens;
    }
    return this.resolveFromProviders(codeLens, docKey, token);
  }

  private async resolveFromProviders(codeLens: PythonSymbolCodeLens, docKey: string, token: vscode.CancellationToken): Promise<vscode.CodeLens> {
    try {
      const { enableFallback } = this.settings;
      const locations = await this.queryReferences(codeLens.uri, codeLens.range.start);

      // A working language server (e.g. Pylance) always returns at least the
      // declaration, so a non-empty result means references were resolved
      // semantically and should be trusted as-is — no expensive text scan and
      // no heuristic post-filtering.
      const languageServerResolved = locations.length > 0;
      if (languageServerResolved) { this.noteLanguageServer('references'); }

      // Is a semantic Python server in play? Either this lens came from the
      // document-symbol provider, or one has already answered something, or a
      // known server extension is installed (it may still be indexing, in which
      // case reference queries momentarily return empty). In ALL of these cases
      // we must not run the naive text scan: it reads every workspace file —
      // churn that shows up as Explorer flicker on WSL/macOS — and over-counts
      // occurrences of unrelated same-named symbols.
      const serverPresent = codeLens.semantic || this.sawLanguageServer || hasPythonLanguageServer();
      const withinGrace = Date.now() - this.detectionStartedAt < PythonReferenceProvider.FALLBACK_GRACE_MS;
      const state = this.indexStateFor(docKey);

      if (!languageServerResolved && !serverPresent && !withinGrace && !this.reportedNoLanguageServer) {
        this.reportedNoLanguageServer = true;
        this.log?.info('no Python language server answered within the detection window');
        this._onDidDetectNoLanguageServer.fire();
      }

      // The definition itself is never counted (matches the "N references"
      // convention used by PyCharm and VS Code's own reference CodeLens).
      let refs = await this.withoutImports(
        this.dedupe(locations).filter(loc => !this.isDefinitionLocation(loc, codeLens))
      );

      // Fallback when there is genuinely no language server (nothing has
      // answered, and the grace window has closed), or when a present one has
      // been asked for minutes and still resolves nothing — a scanned count
      // beats a confidently wrong 0. A present-but-indexing server, and the
      // grace window itself, are handled by the retry path below instead.
      const mayScan = state.gaveUp || (!serverPresent && !withinGrace);
      if (enableFallback && mayScan && !languageServerResolved && !token.isCancellationRequested) {
        try {
          const fallbackRefs = await this.fallbackWorkspaceSearch(codeLens, token);
          if (fallbackRefs.length > refs.length) {
            refs = fallbackRefs;
          }
        } catch (e) {
          this.logDebug('fallback scan failed', e);
        }
      }

      // Server installed but nothing resolved yet → still indexing. The empty
      // result is not the real count, so instead of a misleading "0 references"
      // show a neutral placeholder and schedule a bounded re-resolve; the number
      // fills in once indexing completes. Deliberately left uncached so the
      // retry can replace it (and so a confident count, once cached, never gets
      // overwritten by a transient empty — which is what caused the flicker).
      const notReady = !languageServerResolved && (serverPresent || withinGrace);
      if (notReady) {
        // A fresh indexing episode after a settled one (server restart,
        // interpreter switch, big checkout) must be verified again.
        if (state.verified && state.pending.size === 0) {
          state.verified = false;
          state.startedAt = Date.now();
        }
        if (!state.gaveUp) {
          state.pending.set(codeLens.key, Date.now());
          this.scheduleServerRetry(docKey, state);
          // An empty command id renders as plain, non-clickable text: there is
          // nothing to show yet, and clicking used to open an empty peek view.
          codeLens.command = {
            title: '…',
            command: '',
            tooltip: vscode.l10n.t('Waiting for the Python language server to finish indexing')
          };
          return codeLens;
        }
      } else {
        const drained = state.pending.delete(codeLens.key) && state.pending.size === 0;
        if (state.gaveUp && languageServerResolved) {
          // The server came back after we had given up on it. Replace the
          // scan-derived counts with semantic ones.
          state.gaveUp = false;
          state.verified = false;
          this.settleIndexing(docKey, state);
        } else if (drained) {
          this.settleIndexing(docKey, state);
        }
      }

      const entry: CountEntry = {
        version: codeLens.version,
        position: codeLens.range.start,
        at: Date.now(),
        title: this.countTitle(refs.length),
        refs
      };
      this.applyCount(codeLens, entry);
      // A placeholder is never cached (the retry must be able to replace it),
      // but a best-effort count after giving up is — otherwise every scroll
      // would trigger another workspace scan.
      if (!notReady || state.gaveUp) {
        this.storeCount(docKey, codeLens.key, entry);
        this.scheduleFirstCheck(docKey, state);
      }
    } catch (err) {
      // Warn, not debug: the lens tooltip points the user at this log.
      this.log?.warn(`could not resolve references for ${codeLens.key}: ${String(err)}`);
      // Non-clickable (empty command id), like the indexing placeholder.
      codeLens.command = {
        title: vscode.l10n.t('? references'),
        command: '',
        tooltip: vscode.l10n.t('Could not resolve references. See Output ▸ Python Reference Counter for details.')
      };
    }
    return codeLens;
  }

  // Build the command from the lens's *current* position, so a stale entry still
  // opens the peek view at the right place after edits shifted the symbol.
  private applyCount(codeLens: PythonSymbolCodeLens, entry: CountEntry): void {
    if (entry.title === null) { return; }
    codeLens.command = {
      title: entry.title,
      tooltip: vscode.l10n.t('Show references to {0}', codeLens.name),
      command: 'editor.action.showReferences',
      arguments: [codeLens.uri, codeLens.range.start, entry.refs]
    };
  }

  private storeCount(docKey: string, key: string, entry: CountEntry): void {
    let byKey = this.counts.get(docKey);
    if (!byKey) {
      byKey = new Map();
      this.counts.set(docKey, byKey);
      if (this.counts.size > PythonReferenceProvider.MAX_CACHED_DOCUMENTS) {
        const oldest = this.counts.keys().next();
        if (!oldest.done && oldest.value !== docKey) { this.counts.delete(oldest.value); }
      }
    }
    byKey.set(key, entry);
  }

  // Bounded, de-duplicated reference query. Without the limiter a screenful of
  // lenses fires dozens of concurrent requests and stalls the language server.
  private async queryReferences(uri: vscode.Uri, position: vscode.Position): Promise<vscode.Location[]> {
    const key = `${uri.toString()}#${position.line}:${position.character}`;
    const existing = this.inFlightQueries.get(key);
    if (existing) { return existing; }

    const promise = (async () => {
      await this.acquireQuerySlot();
      try {
        return (await this.features.references(uri, position)) ?? [];
      } finally {
        this.releaseQuerySlot();
      }
    })();

    this.inFlightQueries.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inFlightQueries.delete(key);
    }
  }

  private acquireQuerySlot(): Promise<void> {
    if (this.activeQueries < PythonReferenceProvider.MAX_CONCURRENT_QUERIES) {
      this.activeQueries++;
      return Promise.resolve();
    }
    return new Promise<void>(resolve => this.queryWaiters.push(() => { this.activeQueries++; resolve(); }));
  }

  private releaseQuerySlot(): void {
    this.activeQueries--;
    this.queryWaiters.shift()?.();
  }

  private dedupe(locations: vscode.Location[]): vscode.Location[] {
    const seen = new Set<string>();
    const out: vscode.Location[] = [];
    for (const loc of locations) {
      const key = `${loc.uri.toString()}:${loc.range.start.line}:${loc.range.start.character}`;
      if (seen.has(key)) { continue; }
      seen.add(key);
      out.push(loc);
    }
    return out;
  }

  private isDefinitionLocation(loc: vscode.Location, lens: PythonSymbolCodeLens): boolean {
    return loc.uri.toString() === lens.uri.toString() && loc.range.start.isEqual(lens.range.start);
  }

  // --- No-language-server fallback scan ---

  // Naive workspace-wide text search, used only when there is genuinely no
  // language server (or one has stopped answering for minutes). Reads file bytes
  // via `fs.readFile` rather than opening documents, so it never churns the
  // editor/file tree, and indexes every symbol of the requesting file in one
  // shared pass instead of re-scanning the workspace per symbol.
  private async fallbackWorkspaceSearch(lens: PythonSymbolCodeLens, token: vscode.CancellationToken): Promise<vscode.Location[]> {
    const names = this.documentNames.get(lens.uri.toString()) ?? new Set([lens.name]);
    const index = await this.getFallbackIndex(names);
    if (token.isCancellationRequested) { return []; }

    const out: vscode.Location[] = [];
    for (const occ of index.get(lens.name) ?? []) {
      if (occ.imported && !this.settings.countImports) { continue; }
      // Only attribute access (`obj.method`) counts as a method call site.
      if (lens.kind === 'method' && !occ.attribute) { continue; }
      if (occ.line === lens.range.start.line && occ.ch === lens.range.start.character
        && occ.uri.toString() === lens.uri.toString()) { continue; }
      out.push(new vscode.Location(occ.uri, new vscode.Range(occ.line, occ.ch, occ.line, occ.ch + lens.name.length)));
    }
    return out;
  }

  private async getFallbackIndex(names: Set<string>): Promise<Map<string, Occurrence[]>> {
    const now = Date.now();
    const current = this.fallbackIndex && now - this.fallbackIndex.at < PythonReferenceProvider.SCAN_TTL_MS
      ? this.fallbackIndex : null;
    if (current && isSubset(names, current.names)) { return current.index; }
    if (this.fallbackInFlight && isSubset(names, this.fallbackInFlight.names)) { return this.fallbackInFlight.promise; }

    // Grow the indexed name set instead of replacing it: alternating between
    // two files used to rescan the whole workspace on every switch. Names of a
    // scan still running are folded in too, so the newer scan supersedes it
    // rather than the two racing to overwrite each other.
    const wanted = new Set(names);
    for (const name of [...(current?.names ?? []), ...(this.fallbackInFlight?.names ?? [])]) {
      if (wanted.size >= PythonReferenceProvider.MAX_INDEXED_NAMES) { break; }
      wanted.add(name);
    }

    this.ensureScanWatcher();
    const generation = this.scanGeneration;
    // Deliberately not tied to the requesting lens's cancellation token: the
    // result is shared, and a scan cut short by one caller scrolling away used
    // to be cached — and served to every other caller — as if complete.
    const promise = this.buildFallbackIndex(wanted);
    this.fallbackInFlight = { names: wanted, promise };
    try {
      const index = await promise;
      if (generation === this.scanGeneration) {
        this.fallbackIndex = { at: Date.now(), names: wanted, index };
      }
      return index;
    } finally {
      if (this.fallbackInFlight?.promise === promise) { this.fallbackInFlight = null; }
    }
  }

  private invalidateScan(): void {
    this.scanGeneration++;
    this.fallbackIndex = null;
    this.fallbackInFlight = null;
  }

  // Created only once the fallback scan is actually used, so users with a
  // language server never pay for it.
  private ensureScanWatcher(): void {
    if (this.scanWatcher) { return; }
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.py');
    const invalidate = () => this.invalidateScan();
    this.scanWatcher = watcher;
    this.disposables.push(
      watcher,
      watcher.onDidCreate(invalidate),
      watcher.onDidChange(invalidate),
      watcher.onDidDelete(invalidate)
    );
  }

  private async buildFallbackIndex(names: Set<string>): Promise<Map<string, Occurrence[]>> {
    const index = new Map<string, Occurrence[]>();
    if (names.size === 0) { return index; }

    const started = Date.now();
    const uris = await vscode.workspace.findFiles('**/*.py', buildExcludeGlob(), PythonReferenceProvider.MAX_SCAN_FILES);
    // Logged at info level on purpose: this is the one expensive thing the
    // extension can do, and seeing it in the Output channel is how a user
    // confirms whether a language server was detected.
    this.log?.info(`no language server: scanning ${uris.length} workspace .py files for ${names.size} symbol name(s)`);

    // Read files concurrently (one at a time made the scan latency-bound), but
    // merge per-file results in file order so the output is deterministic.
    const decoder = new TextDecoder();
    const perFile: (Map<string, Occurrence[]> | undefined)[] = new Array(uris.length);
    let next = 0;
    const worker = async () => {
      while (next < uris.length) {
        const i = next++;
        try {
          const bytes = await vscode.workspace.fs.readFile(uris[i]);
          if (bytes.byteLength > PythonReferenceProvider.MAX_SCAN_FILE_BYTES) { continue; }
          perFile[i] = this.indexFile(uris[i], decoder.decode(bytes), names);
        } catch {
          // Unreadable file — skip it.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PythonReferenceProvider.SCAN_CONCURRENCY, uris.length) }, worker));

    for (const fileIndex of perFile) {
      if (!fileIndex) { continue; }
      for (const [name, occurrences] of fileIndex) {
        const list = index.get(name);
        if (list) { list.push(...occurrences); } else { index.set(name, occurrences); }
      }
    }
    this.log?.info(`workspace scan finished in ${Date.now() - started}ms`);
    return index;
  }

  private indexFile(uri: vscode.Uri, text: string, names: Set<string>): Map<string, Occurrence[]> {
    const index = new Map<string, Occurrence[]>();
    const lines = text.split(/\r?\n/);
    let triple: TripleQuote = null;
    for (let ln = 0; ln < lines.length; ln++) {
      const line = lines[ln];
      // The name being *defined* on this line is not a reference to it.
      const defMatch = CLASS_DEF_RE.exec(line) ?? FUNC_DEF_RE.exec(line);
      const defAt = defMatch ? defMatch[0].length - defMatch[2].length : -1;

      const imported = isImportReference(lines, ln);

      triple = scanIdentifiers(line, triple, (name, ch) => {
        if (ch === defAt || !names.has(name)) { return; }
        const occ: Occurrence = {
          uri, line: ln, ch, imported,
          attribute: ch > 0 && line.charCodeAt(ch - 1) === CH_DOT
        };
        const list = index.get(name);
        if (list) { list.push(occ); } else { index.set(name, [occ]); }
      });
    }
    return index;
  }

  private noteLanguageServer(via: string): void {
    if (this.sawLanguageServer) { return; }
    this.sawLanguageServer = true;
    this.log?.info(`Python language server detected via ${via}; workspace text scan disabled`);
  }

  /** Re-run server detection (a language server was installed, enabled or removed). */
  public resetLanguageServerDetection(): void {
    this.sawLanguageServer = false;
    this.reportedNoLanguageServer = false;
    this.detectionStartedAt = Date.now();
    this.refresh();
  }

  private logDebug(message: string, err?: unknown): void {
    // LogOutputChannel honours the user's log-level setting, so this is quiet by
    // default and never pollutes the shared Debug Console.
    this.log?.debug(err === undefined ? message : `${message}: ${String(err)}`);
  }
}

const CH_DQUOTE = 34;  // "
const CH_SQUOTE = 39;  // '
const CH_DOT = 46;     // .
const CH_BACKSLASH = 92;
const CH_HASH = 35;
const CH_OPEN_BRACE = 123;
const CH_CLOSE_BRACE = 125;

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isSubset<T>(subset: Set<T>, of: Set<T>): boolean {
  for (const item of subset) {
    if (!of.has(item)) { return false; }
  }
  return true;
}

// Every document currently on screen: text editors plus the cells of visible
// notebooks (cell documents are what the CodeLens provider sees in a notebook).
function visibleDocumentKeys(): Set<string> {
  const keys = new Set<string>();
  for (const editor of vscode.window.visibleTextEditors) { keys.add(editor.document.uri.toString()); }
  for (const editor of vscode.window.visibleNotebookEditors) {
    for (const cell of editor.notebook.getCells()) { keys.add(cell.document.uri.toString()); }
  }
  return keys;
}

// Disambiguate symbols that share a dotted path within one file (@overload,
// `if TYPE_CHECKING:` branches) so their cached counts don't collide.
function uniqueKey(path: string, seen: Map<string, number>): string {
  const n = (seen.get(path) ?? 0) + 1;
  seen.set(path, n);
  return n === 1 ? path : `${path}#${n}`;
}

// Emit every identifier on the line that is real code — skipping comments and
// string bodies (but reading f-string `{...}` interpolations, which do contain
// real references). Returns the triple-quote delimiter still open at end of
// line. Character-code based: the previous implementation allocated a 3-char
// substring per character.
function scanIdentifiers(line: string, state: TripleQuote, emit: (name: string, ch: number) => void): TripleQuote {
  let i = 0;
  while (i < line.length) {
    if (state !== null) {
      if (line.startsWith(state, i)) { state = null; i += 3; } else { i++; }
      continue;
    }

    const code = line.charCodeAt(i);
    if (code === CH_HASH) { break; } // rest of the line is a comment

    if (code === CH_DQUOTE || code === CH_SQUOTE) {
      if (line.charCodeAt(i + 1) === code && line.charCodeAt(i + 2) === code) {
        state = code === CH_DQUOTE ? '"""' : "'''";
        i += 3;
      } else {
        i = skipShortString(line, i, code, false, emit);
      }
      continue;
    }

    if (isIdentStart(code)) {
      let j = i + 1;
      while (j < line.length && isIdentPart(line.charCodeAt(j))) { j++; }
      const name = line.slice(i, j);
      const next = line.charCodeAt(j);
      if ((next === CH_DQUOTE || next === CH_SQUOTE) && STRING_PREFIXES.has(name.toLowerCase())) {
        // A string prefix (`f"..."`, `rb'...'`), not a reference. Consume the
        // string here so an f-string's interpolations are still scanned.
        if (line.charCodeAt(j + 1) === next && line.charCodeAt(j + 2) === next) {
          state = next === CH_DQUOTE ? '"""' : "'''";
          i = j + 3;
        } else {
          i = skipShortString(line, j, next, name.toLowerCase().includes('f'), emit);
        }
        continue;
      }
      emit(name, i);
      i = j;
      continue;
    }

    i++;
  }
  return state;
}

// Skip a single-line string starting at `start`, honouring backslash escapes.
// Returns the index just past the closing quote (or end of line if unterminated).
function skipShortString(line: string, start: number, quote: number, fString: boolean, emit: (name: string, ch: number) => void): number {
  let i = start + 1;
  const bodyStart = i;
  while (i < line.length) {
    const code = line.charCodeAt(i);
    if (code === CH_BACKSLASH) { i += 2; continue; }
    if (code === quote) { break; }
    i++;
  }
  const end = Math.min(i, line.length);
  if (fString) { emitInterpolations(line, bodyStart, end, emit); }
  return end + 1;
}

// Identifiers inside f-string `{...}` placeholders are genuine references.
function emitInterpolations(line: string, from: number, to: number, emit: (name: string, ch: number) => void): void {
  let depth = 0;
  for (let i = from; i < to; i++) {
    const code = line.charCodeAt(i);
    if (code === CH_OPEN_BRACE) {
      if (line.charCodeAt(i + 1) === CH_OPEN_BRACE) { i++; continue; }
      depth++;
      continue;
    }
    if (code === CH_CLOSE_BRACE) {
      if (depth > 0) { depth--; }
      continue;
    }
    if (depth > 0 && isIdentStart(code)) {
      let j = i + 1;
      while (j < to && isIdentPart(line.charCodeAt(j))) { j++; }
      emit(line.slice(i, j), i);
      i = j - 1;
    }
  }
}

// Dunder symbols (`__init__`, `__str__`, `__enter__`, ...) get no CodeLens:
// the interpreter invokes them implicitly, so a reference count for them is
// meaningless — a class instantiated all over the workspace still shows
// `__init__` as unreferenced. Both underscore pairs are required, so a
// name-mangled member (`__private`), whose call sites are ordinary and
// countable, keeps its count.
function isDunderName(name: string): boolean {
  return name.length > 4 && name.startsWith('__') && name.endsWith('__');
}

// `import x`, `from pkg import x`, `from . import x`.
const IMPORT_STMT_RE = /^\s*(?:from\s+[.\w]*\s+import\b|import\b)/;
const IMPORT_OPEN_RE = /^\s*from\s+[.\w]*\s+import\s*\(/;
// A line inside a parenthesised import list: `name,` / `name as alias,` / blank
// / comment, optionally with a trailing backslash continuation.
const IMPORT_LIST_LINE_RE = /^\s*(?:#.*|[\w.]+(?:\s+as\s+\w+)?\s*,?\s*\\?\s*(?:#.*)?)?$/;

// True when the reference on this line is part of an import statement rather
// than a use site. A language server reports `from pkg import thing` as a
// reference to `thing`, which double-counts every symbol used in another file.
function isImportReference(lines: string[], line: number): boolean {
  if (line < 0 || line >= lines.length) { return false; }
  if (IMPORT_STMT_RE.test(lines[line])) { return true; }
  // Walk back through a parenthesised import list: `from pkg import (\n  a,\n  b,\n)`.
  for (let i = line - 1, hops = 0; i >= 0 && hops < 40; i--, hops++) {
    if (IMPORT_OPEN_RE.test(lines[i])) { return true; }
    if (!IMPORT_LIST_LINE_RE.test(lines[i])) { return false; }
  }
  return false;
}

// Exported for unit tests only — not part of the extension's public surface.
export const _internals = { scanIdentifiers, uniqueKey, isImportReference, isDunderName };

function readSettings(): Settings {
  const cfg = vscode.workspace.getConfiguration('pythonReferenceCounter');
  return {
    enableFor: cfg.get<'both' | 'classes' | 'functions'>('enableFor', 'both'),
    showZero: cfg.get<boolean>('showZeroReferences', true),
    countImports: cfg.get<boolean>('countImports', false),
    enableFallback: cfg.get<boolean>('enableFallbackWorkspaceScan', true)
  };
}

// Virtual envs and build output are the bulk of a Python workspace's `.py`
// files and never contain the references a user cares about. The user's own
// `files.exclude` / `search.exclude` entries are merged in.
function buildExcludeGlob(): string {
  const patterns = new Set([
    '**/.venv/**', '**/venv/**', '**/site-packages/**', '**/dist/**',
    '**/build/**', '**/__pycache__/**', '**/node_modules/**', '**/.git/**'
  ]);
  for (const section of ['files', 'search']) {
    const excludes = vscode.workspace.getConfiguration(section).get<Record<string, unknown>>('exclude') ?? {};
    for (const [pattern, enabled] of Object.entries(excludes)) {
      // Brace/comma patterns cannot be nested into the combined glob, and a
      // `{ when: ... }` value is a conditional exclude we cannot evaluate here.
      if (enabled === true && !/[{},]/.test(pattern)) { patterns.add(pattern); }
    }
  }
  return `{${[...patterns].join(',')}}`;
}

// Known Python extensions that provide a semantic reference/symbol server.
const PYTHON_SERVER_EXTENSIONS = ['ms-python.python', 'ms-python.vscode-pylance'];
const SERVER_HINT_DISMISSED_KEY = 'pythonReferenceCounter.serverHintDismissed';

// Entry function called when the extension is activated.
export function activate(context: vscode.ExtensionContext) {
  const log = vscode.window.createOutputChannel('Python Reference Counter', { log: true });
  log.info('Python Reference Counter activated');

  // Files, plus Python cells of Jupyter notebooks (language servers such as
  // Pylance resolve references across a notebook's cells).
  const selector: vscode.DocumentSelector = [
    { language: 'python', scheme: 'file' },
    { language: 'python', scheme: 'vscode-notebook-cell' }
  ];
  const provider = new PythonReferenceProvider(log);
  context.subscriptions.push(
    log,
    provider,
    vscode.languages.registerCodeLensProvider(selector, provider)
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('pythonReferenceCounter')) {
        provider.refresh();
      }
    })
  );

  // Refresh when a Python language server appears (installed/enabled later), so
  // counts upgrade from the text-scan fallback to semantic results, and the
  // fallback stops running, automatically.
  let hadServer = hasPythonLanguageServer();
  context.subscriptions.push(
    vscode.extensions.onDidChange(() => {
      const nowHasServer = hasPythonLanguageServer();
      if (nowHasServer !== hadServer) {
        hadServer = nowHasServer;
        provider.resetLanguageServerDetection();
      }
    })
  );

  // A semantic server makes counts accurate and avoids the slow text scan, so
  // nudge toward installing one — but only once the provider has established
  // that no server answers at all. Checking for Microsoft's extension ids at
  // activation (the old trigger) nagged Pyright/basedpyright/Jedi users, and
  // anyone whose server was still starting, on every launch.
  let recommended = false;
  context.subscriptions.push(
    provider.onDidDetectNoLanguageServer(() => {
      if (recommended) { return; }
      recommended = true;
      void maybeRecommendPythonServer(context);
    })
  );
}

function hasPythonLanguageServer(): boolean {
  return PYTHON_SERVER_EXTENSIONS.some(id => vscode.extensions.getExtension(id) !== undefined);
}

async function maybeRecommendPythonServer(context: vscode.ExtensionContext): Promise<void> {
  if (hasPythonLanguageServer() || context.globalState.get<boolean>(SERVER_HINT_DISMISSED_KEY)) {
    return;
  }

  const install = vscode.l10n.t('Install Python extension');
  const dontShow = vscode.l10n.t("Don't show again");
  const choice = await vscode.window.showInformationMessage(
    vscode.l10n.t('Python Reference Counter is most accurate and fastest with a Python language server. Install the official Python extension (Pylance) for semantic reference counts?'),
    install,
    dontShow
  );
  if (choice === install) {
    await vscode.commands.executeCommand('workbench.extensions.installExtension', 'ms-python.python');
  } else if (choice === dontShow) {
    await context.globalState.update(SERVER_HINT_DISMISSED_KEY, true);
  }
}

// Called when the extension is deactivated. The output channel and providers are
// disposed automatically via context.subscriptions.
export function deactivate() {
  // No-op: cleanup is handled by registered disposables.
}
