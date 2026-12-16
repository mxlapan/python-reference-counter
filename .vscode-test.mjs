import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
	files: 'out/test/**/*.test.js',
	// The save re-check test waits out a 1s debounce; mocha's 2s default is tight.
	mocha: { timeout: 10000 },
});
