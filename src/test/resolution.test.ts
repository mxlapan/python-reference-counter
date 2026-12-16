import * as assert from 'assert';
import * as vscode from 'vscode';
import { LanguageFeatures, PythonReferenceProvider } from '../extension';

// Covers the resolve / cache / re-check state machine against a fake language
// server, so no Python extension is needed. Documents are real (untitled)
// documents, because the provider looks them up in workspace.textDocuments.

const at = (uri: vscode.Uri, line: number, character: number) => `${uri.toString()}#${line}:${character}`;

// Answers document-symbol and reference queries from tables the test fills in,
// and records every reference query it receives.
class FakeServer implements LanguageFeatures {
	readonly symbols = new Map<string, vscode.DocumentSymbol[]>();
	readonly refs = new Map<string, vscode.Location[]>();
	readonly queries: string[] = [];

	documentSymbols(uri: vscode.Uri): Thenable<vscode.DocumentSymbol[] | undefined> {
		return Promise.resolve(this.symbols.get(uri.toString()));
	}

	references(uri: vscode.Uri, position: vscode.Position): Thenable<vscode.Location[]> {
		const key = at(uri, position.line, position.character);
		this.queries.push(key);
		return Promise.resolve(this.refs.get(key) ?? []);
	}
}

function func(name: string, line: number, character: number): vscode.DocumentSymbol {
	const selection = new vscode.Range(line, character, line, character + name.length);
	return new vscode.DocumentSymbol(name, '', vscode.SymbolKind.Function, new vscode.Range(line, 0, line + 1, 0), selection);
}

const loc = (doc: vscode.TextDocument, line: number, character: number) =>
	new vscode.Location(doc.uri, new vscode.Position(line, character));

const pythonDoc = (content: string) => vscode.workspace.openTextDocument({ language: 'python', content });

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function resolveAll(provider: PythonReferenceProvider, doc: vscode.TextDocument): Promise<vscode.CodeLens[]> {
	const token = new vscode.CancellationTokenSource().token;
	const lenses = await provider.provideCodeLenses(doc, token);
	return Promise.all(lenses.map(lens => provider.resolveCodeLens(lens, token)));
}

suite('reference resolution', () => {
	let server: FakeServer;
	let provider: PythonReferenceProvider;

	setup(() => {
		server = new FakeServer();
		provider = new PythonReferenceProvider(undefined, server);
	});

	teardown(() => provider.dispose());

	test('counts use sites: the definition, duplicates and import lines are excluded', async () => {
		const def = await pythonDoc('def helper():\n    pass\n');
		const user = await pythonDoc('from pkg import helper\nhelper()\nhelper()\n');
		server.symbols.set(def.uri.toString(), [func('helper', 0, 4)]);
		server.refs.set(at(def.uri, 0, 4), [
			loc(def, 0, 4),   // the definition itself
			loc(user, 0, 16), // the import
			loc(user, 1, 0),
			loc(user, 2, 0),
			loc(user, 2, 0),  // duplicate
		]);

		const [lens] = await resolveAll(provider, def);
		assert.strictEqual(lens.command?.title, '2 references');
		assert.strictEqual(lens.command?.command, 'editor.action.showReferences');
		assert.strictEqual((lens.command?.arguments?.[2] as vscode.Location[]).length, 2);
		assert.ok(lens.command?.tooltip, 'count lenses carry a tooltip');
	});

	test('a cached count is applied synchronously, without another query', async () => {
		const def = await pythonDoc('def helper():\n    pass\n\nhelper()\n');
		server.symbols.set(def.uri.toString(), [func('helper', 0, 4)]);
		server.refs.set(at(def.uri, 0, 4), [loc(def, 0, 4), loc(def, 3, 0)]);
		await resolveAll(provider, def);

		const token = new vscode.CancellationTokenSource().token;
		const [lens] = await provider.provideCodeLenses(def, token);
		const result = provider.resolveCodeLens(lens, token);
		assert.ok(!('then' in result), 'a cached count must not go through a promise (that renders as a blink)');
		assert.strictEqual((result as vscode.CodeLens).command?.title, '1 reference');
		assert.strictEqual(server.queries.length, 1);
	});

	test('while the server is indexing: a non-clickable placeholder that is not cached', async () => {
		const def = await pythonDoc('def helper():\n    pass\n\nhelper()\n');
		server.symbols.set(def.uri.toString(), [func('helper', 0, 4)]);
		// Indexing: the server knows the symbol but resolves no references yet.
		const [pending] = await resolveAll(provider, def);
		assert.strictEqual(pending.command?.title, '…');
		assert.strictEqual(pending.command?.command, '', 'an empty command id renders as plain, non-clickable text');
		assert.ok(pending.command?.tooltip);

		server.refs.set(at(def.uri, 0, 4), [loc(def, 0, 4), loc(def, 3, 0)]);
		const [ready] = await resolveAll(provider, def);
		assert.strictEqual(ready.command?.title, '1 reference');
	});

	test('a save re-checks visible files right away and hidden files when next shown', async () => {
		const shown = await pythonDoc('def shown():\n    pass\n');
		const hidden = await pythonDoc('def hidden():\n    pass\n');
		const saved = await pythonDoc('shown()\nhidden()\n');
		server.symbols.set(shown.uri.toString(), [func('shown', 0, 4)]);
		server.symbols.set(hidden.uri.toString(), [func('hidden', 0, 4)]);
		server.refs.set(at(shown.uri, 0, 4), [loc(shown, 0, 4), loc(saved, 0, 0)]);
		server.refs.set(at(hidden.uri, 0, 4), [loc(hidden, 0, 4), loc(saved, 1, 0)]);
		await resolveAll(provider, shown);
		await resolveAll(provider, hidden);
		await vscode.window.showTextDocument(shown);
		server.queries.length = 0;

		(provider as unknown as { onDocumentSaved(doc: vscode.TextDocument): void }).onDocumentSaved(saved);
		await sleep(1300); // past the save debounce
		assert.deepStrictEqual(server.queries, [at(shown.uri, 0, 4)], 'only the visible file is re-checked');

		server.queries.length = 0;
		await resolveAll(provider, hidden); // shown again: served from cache, re-checked in the background
		await sleep(50);
		assert.deepStrictEqual(server.queries, [at(hidden.uri, 0, 4)]);
	});

	test('reports a missing language server once, after the detection window', async () => {
		// The fake server answers nothing: no symbols, no references.
		const doc = await pythonDoc('def lonely():\n    pass\n');
		(provider as unknown as { detectionStartedAt: number }).detectionStartedAt = Date.now() - 60_000;
		let fired = 0;
		provider.onDidDetectNoLanguageServer(() => fired++);

		await resolveAll(provider, doc);
		await resolveAll(provider, await pythonDoc('def other():\n    pass\n'));
		assert.strictEqual(fired, 1);
	});

	test('the no-server scan index grows across files instead of being rebuilt', async () => {
		const internals = provider as unknown as {
			getFallbackIndex(names: Set<string>): Promise<Map<string, unknown[]>>;
			buildFallbackIndex(names: Set<string>): Promise<Map<string, unknown[]>>;
			invalidateScan(): void;
		};
		const builds: string[][] = [];
		internals.buildFallbackIndex = async names => { builds.push([...names].sort()); return new Map(); };

		await internals.getFallbackIndex(new Set(['a']));
		await internals.getFallbackIndex(new Set(['b']));      // grows to a + b
		await internals.getFallbackIndex(new Set(['a']));      // served from the index
		await internals.getFallbackIndex(new Set(['a', 'b'])); // served from the index
		assert.deepStrictEqual(builds, [['a'], ['a', 'b']]);

		internals.invalidateScan(); // a .py file changed on disk
		await internals.getFallbackIndex(new Set(['a']));
		assert.deepStrictEqual(builds, [['a'], ['a', 'b'], ['a']]);
	});
});
