## Python Reference Counter

**English** | [简体中文](./README.zh-CN.md)

Light‑weight CodeLens provider that shows how many times a Python function / method / class is referenced in your workspace (PyCharm style). Click the indicator to open the built‑in references panel and navigate.

![Reference counts shown above Python class and function definitions](images/demo.png)

### ✨ Features
* Reference counts for functions, methods and classes, in `.py` files and in Jupyter notebook cells
* Symbols come from the language server's document symbols, with a regex scan as a fallback when no server is available
* Only real use sites are counted: duplicates, the definition itself and `import` lines are left out (turn on `countImports` to include imports)
* Dunder methods such as `__init__` and `__str__` get no count, since they are called implicitly
* Counts are looked up when a lens scrolls into view and cached per symbol. While you type, the cached numbers stay on screen and are refreshed once you pause
* After you save a file, counts in the other visible files are re-checked; files that aren't visible are re-checked when they are shown again
* Not tied to Pylance: any Python language server that provides document symbols and references will do. If none responds, the extension suggests installing the official Python extension
* Count classes only, functions/methods only, or both
* Optionally hide lenses with zero references
* English and Simplified Chinese UI

### ⚙️ Settings
All settings are under `pythonReferenceCounter` namespace:

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `pythonReferenceCounter.showZeroReferences` | boolean | `true` | Show CodeLens even for zero references |
| `pythonReferenceCounter.enableFor` | enum | `both` | Which symbols get CodeLens: `both`, `classes`, or `functions` (functions + methods) |
| `pythonReferenceCounter.countImports` | boolean | `false` | Count `import` statements as references. A language server reports the name in `from module import name` as a reference, which inflates the count of every symbol used across files; off by default so the number reflects actual use sites |
| `pythonReferenceCounter.enableFallbackWorkspaceScan` | boolean | `true` | Used **only** when no Python language server responds (none installed, or one that hasn't answered for several minutes): estimate counts with a plain‑text scan of the workspace's `.py` files. Slower and may over‑count; it never runs while a language server is returning results |

### 📦 Requirements
* VS Code >= 1.74.0
* **Recommended:** a Python language server, for example the one bundled with the official [Python](https://marketplace.visualstudio.com/items?itemName=ms-python.python) extension (Pylance). The extension reads symbols and references from it through `vscode.executeDocumentSymbolProvider` / `vscode.executeReferenceProvider`, which is what makes the counts accurate and fast.
* Without a language server the extension still works, in a degraded mode: definitions are found with a regex scan, and counts are estimated with an optional text scan of the workspace (slower and less accurate).

### 🚀 Usage
1. Install the extension
2. Open a Python file
3. Scroll a function or class into view – a CodeLens like `3 references` appears above it
4. Click the lens to open the references panel
5. Adjust behavior via Settings > Extensions > Python Reference Counter

While the language server is still indexing, the lens shows `…` until the count is ready.

### 🧠 How It Works (Brief)
1. Provide: `vscode.executeDocumentSymbolProvider` lists the classes, functions and methods in the file. If no language server responds, a regex scan is used instead. Each symbol gets a CodeLens.
2. Resolve: when a lens becomes visible, `vscode.executeReferenceProvider` returns its references (at most 6 queries run at a time). Duplicates, the definition and `import` lines are removed.
3. Counts are cached per symbol (e.g. `Order.total`), so editing one function doesn't invalidate the rest of the file. Counts taken while the server was still indexing are re-checked once indexing finishes.
4. The workspace text scan runs **only** when no language server responds. It reads files directly instead of opening them in the editor, and its results are reused until a `.py` file changes.

### 📌 Limitations / Notes
* Static analysis only—dynamic usages via `getattr`, reflection, metaprogramming not detected
* The fallback text scan matches identifiers by name (strings and comments are skipped), so unrelated symbols with the same name are counted too; for methods it only counts `obj.method` attribute access
* Decorators on their own lines do not affect detection; multi‑line `def(...)` signatures are matched by their opening line

### 🗒️ Changelog
See [CHANGELOG.md](./CHANGELOG.md).

### 🤝 Contributing
Issues & PRs welcome: open an issue describing improvement or inaccuracy with a minimal reproduction.

### 🧪 Testing
`npm test` runs compile + lint (via `pretest`) and then the VS Code integration tests:
```bash
npm install
npm test
```
> Note: the VS Code test runner cannot launch while another instance of VS Code is open — close it first.

### License
MIT

Enjoy coding! 🎉
