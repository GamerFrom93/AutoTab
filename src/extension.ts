import * as path from 'path';
import * as vscode from 'vscode';

interface InfillExtraFile {
	filename: string;
	text: string;
}

interface CompletionApiResponse {
	content?: string;
	choices?: Array<{
		text?: string;
	}>;
}

const COMMENT_PREFIX_RE = /^\s*(?:#|\/\/|\/\*|\*|--|%|<!--|"""|''')/;

let statusBarItem: vscode.StatusBarItem;
let outputChannel: vscode.OutputChannel;
let configPanel: vscode.WebviewPanel | undefined;

export function activate(context: vscode.ExtensionContext): void {
	outputChannel = vscode.window.createOutputChannel('AutoTab');

	statusBarItem = vscode.window.createStatusBarItem(
		vscode.StatusBarAlignment.Right,
		100
	);
	statusBarItem.command = 'autotab.menu';
	updateStatusBar();
	statusBarItem.show();

	const menuCmd = vscode.commands.registerCommand('autotab.menu', async () => {
		const cfg = vscode.workspace.getConfiguration('autotab');
		const enabled = cfg.get<boolean>('enabled', true);

		const choice = await vscode.window.showQuickPick(
			[
				{
					label: enabled ? '$(circle-slash) Disable AutoTab' : '$(sparkle) Enable AutoTab',
					description: enabled ? 'Pause inline completions' : 'Resume inline completions',
					action: 'toggle'
				},
				{
					label: '$(server-environment) Configure Server...',
					description: 'Set LM Studio, llama.cpp, Ollama, or custom endpoint',
					action: 'configure'
				},
				{
					label: '$(settings-gear) Open Extension Settings',
					description: 'Edit all AutoTab settings in VS Code Settings',
					action: 'settings'
				}
			],
			{ placeHolder: 'AutoTab — FIM Autocomplete' }
		);

		if (!choice) {
			return;
		}
		if (choice.action === 'toggle') {
			await vscode.commands.executeCommand('autotab.toggle');
		} else if (choice.action === 'configure') {
			await vscode.commands.executeCommand('autotab.configure');
		} else if (choice.action === 'settings') {
			await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:GamerFrom93.autotab');
		}
	});

	const toggleCmd = vscode.commands.registerCommand('autotab.toggle', async () => {
		const cfg = vscode.workspace.getConfiguration('autotab');
		const current = cfg.get<boolean>('enabled', true);
		await cfg.update('enabled', !current, vscode.ConfigurationTarget.Global);
		updateStatusBar();
	});

	const triggerCmd = vscode.commands.registerCommand('autotab.trigger', async () => {
		await vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
	});

	const configureCmd = vscode.commands.registerCommand('autotab.configure', () => {
		openConfigurePanel(context);
	});

	const configListener = vscode.workspace.onDidChangeConfiguration((e) => {
		if (e.affectsConfiguration('autotab.enabled')) {
			updateStatusBar();
		}
	});

	// Prompt new users once on first install so they can enter their own server URL/model
	const hasPrompted = context.globalState.get<boolean>('autotab.welcomed', false);
	if (!hasPrompted) {
		void context.globalState.update('autotab.welcomed', true);
		void vscode.window
			.showInformationMessage(
				'AutoTab is active. Configure your local LM Studio, llama.cpp, or custom FIM server?',
				'Configure Server',
				'Dismiss'
			)
			.then((selection) => {
				if (selection === 'Configure Server') {
					openConfigurePanel(context);
				}
			});
	}

	const selector: vscode.DocumentSelector = [
		{ scheme: 'file' },
		{ scheme: 'untitled' }
	];

	const provider: vscode.InlineCompletionItemProvider = {
		async provideInlineCompletionItems(
			document: vscode.TextDocument,
			position: vscode.Position,
			_context: vscode.InlineCompletionContext,
			token: vscode.CancellationToken
		): Promise<vscode.InlineCompletionList | undefined> {
			const cfg = vscode.workspace.getConfiguration('autotab');
			if (!cfg.get<boolean>('enabled', true)) {
				return undefined;
			}

			if (isExcluded(document, cfg.get<string[]>('excludePatterns', []))) {
				return undefined;
			}

			const debounceMs = Math.max(0, cfg.get<number>('debounceMs', 180));
			if (debounceMs > 0) {
				const aborted = await sleepWithCancel(debounceMs, token);
				if (aborted) {
					return undefined;
				}
			}

			if (token.isCancellationRequested) {
				return undefined;
			}

			const maxPrefix = cfg.get<number>('maxPrefixChars', 12000);
			const maxSuffix = cfg.get<number>('maxSuffixChars', 4000);

			const cursorOffset = document.offsetAt(position);
			const fullText = document.getText();
			const prefix = fullText.slice(Math.max(0, cursorOffset - maxPrefix), cursorOffset);
			const suffix = fullText.slice(cursorOffset, cursorOffset + maxSuffix);

			if (prefix.trim().length === 0 && suffix.trim().length === 0) {
				return undefined;
			}

			const linePrefix = document.lineAt(position.line).text.slice(0, position.character);
			const lineSuffix = document.lineAt(position.line).text.slice(position.character);
			const isComment = COMMENT_PREFIX_RE.test(linePrefix);

			const maxTokens = isComment
				? cfg.get<number>('maxTokensComment', 160)
				: cfg.get<number>('maxTokensCode', 128);

			const temperature = cfg.get<number>('temperature', 0.1);
			const backend = cfg.get<string>('backend', 'auto');
			const rawEndpoint = cfg.get<string>('endpoint', 'http://127.0.0.1:1234/v1').trim().replace(/\/+$/, '');
			const apiKey = cfg.get<string>('apiKey', '').trim();
			const extraFiles = cfg.get<boolean>('includeOpenTabs', true)
				? collectOpenTabContext(document)
				: [];

			const isNativeInfill = backend === 'llama-infill'
				|| (backend === 'auto' && rawEndpoint.endsWith('/infill'));

			const targetUrl = isNativeInfill
				? (rawEndpoint.endsWith('/infill') ? rawEndpoint : `${rawEndpoint}/infill`)
				: (rawEndpoint.endsWith('/completions') ? rawEndpoint : `${rawEndpoint}/completions`);

			const baseStopTokens = lineSuffix.trim().length > 0
				? ['\n']
				: isComment
					? ['\n\n']
					: ['\n\n', '\nclass ', '\ndef ', '\nfunction '];

			let payload: Record<string, unknown>;

			if (isNativeInfill) {
				payload = {
					input_prefix: prefix,
					input_suffix: suffix,
					...(extraFiles.length > 0 ? { input_extra: extraFiles } : {}),
					prompt: '',
					n_predict: maxTokens,
					temperature,
					top_p: 0.95,
					stop: baseStopTokens,
					cache_prompt: true
				};
			} else {
				const preTag = cfg.get<string>('fimPrefixTag', '').trim() || '<|fim_prefix|>';
				const sufTag = cfg.get<string>('fimSuffixTag', '').trim() || '<|fim_suffix|>';
				const midTag = cfg.get<string>('fimMiddleTag', '').trim() || '<|fim_middle|>';
				const model = cfg.get<string>('model', 'granite-4.0-h-micro').trim();

				const extraContext = extraFiles
					.map((f) => `// File: ${f.filename}\n${f.text}`)
					.join('\n\n');
				const fullPrefix = extraContext ? `${extraContext}\n\n${prefix}` : prefix;
				const fimPrompt = `${preTag}${fullPrefix}${sufTag}${suffix}${midTag}`;

				payload = {
					model,
					prompt: fimPrompt,
					max_tokens: maxTokens,
					temperature,
					top_p: 0.95,
					stop: [...baseStopTokens, '<|end_of_text|>', '<|fim_pad|>', '<|file_sep|>']
				};
			}

			const controller = new AbortController();
			const cancelSub = token.onCancellationRequested(() => controller.abort());

			setStatusBusy(true);
			try {
				const headers: Record<string, string> = {
					'Content-Type': 'application/json'
				};
				if (apiKey) {
					headers['Authorization'] = `Bearer ${apiKey}`;
				}

				const res = await fetch(targetUrl, {
					method: 'POST',
					headers,
					body: JSON.stringify(payload),
					signal: controller.signal
				});

				if (!res.ok) {
					const errText = await res.text().catch(() => '');
					outputChannel.appendLine(`[AutoTab] HTTP ${res.status} from ${targetUrl}: ${errText}`);
					return undefined;
				}

				const data = (await res.json()) as CompletionApiResponse;
				let completion = isNativeInfill
					? (data.content ?? '')
					: (data.choices?.[0]?.text ?? '');

				if (!completion || token.isCancellationRequested) {
					return undefined;
				}

				if (lineSuffix.trim().length > 0) {
					completion = completion.replace(/\r?\n.*$/s, '');
				}

				if (!completion.trim()) {
					return undefined;
				}

				const item = new vscode.InlineCompletionItem(
					completion,
					new vscode.Range(position, position)
				);
				return new vscode.InlineCompletionList([item]);
			} catch (err: unknown) {
				if ((err as { name?: string })?.name !== 'AbortError') {
					outputChannel.appendLine(`[AutoTab] Request failed: ${String(err)}`);
				}
				return undefined;
			} finally {
				cancelSub.dispose();
				setStatusBusy(false);
			}
		}
	};

	const providerDisp = vscode.languages.registerInlineCompletionItemProvider(
		selector,
		provider
	);

	context.subscriptions.push(
		outputChannel,
		statusBarItem,
		menuCmd,
		toggleCmd,
		triggerCmd,
		configureCmd,
		configListener,
		providerDisp
	);
}

export function deactivate(): void {
	// Subscriptions are disposed automatically by VS Code
}

function openConfigurePanel(context: vscode.ExtensionContext): void {
	if (configPanel) {
		configPanel.reveal(vscode.ViewColumn.One);
		return;
	}

	configPanel = vscode.window.createWebviewPanel(
		'autotabConfigure',
		'AutoTab: Configure Server',
		vscode.ViewColumn.One,
		{ enableScripts: true }
	);

	const cfg = vscode.workspace.getConfiguration('autotab');
	configPanel.webview.html = getConfigureHtml({
		backend: cfg.get<string>('backend', 'auto'),
		endpoint: cfg.get<string>('endpoint', 'http://127.0.0.1:1234/v1'),
		model: cfg.get<string>('model', 'granite-4.0-h-micro'),
		apiKey: cfg.get<string>('apiKey', '1234'),
		fimPrefixTag: cfg.get<string>('fimPrefixTag', ''),
		fimSuffixTag: cfg.get<string>('fimSuffixTag', ''),
		fimMiddleTag: cfg.get<string>('fimMiddleTag', '')
	});

	configPanel.webview.onDidReceiveMessage(
		async (msg: {
			command: string;
			backend: string;
			endpoint: string;
			model: string;
			apiKey: string;
			fimPrefixTag: string;
			fimSuffixTag: string;
			fimMiddleTag: string;
		}) => {
			if (msg.command === 'save' || msg.command === 'test') {
				const target = vscode.ConfigurationTarget.Global;
				const c = vscode.workspace.getConfiguration('autotab');
				await c.update('backend', msg.backend, target);
				await c.update('endpoint', msg.endpoint.trim(), target);
				await c.update('model', msg.model.trim(), target);
				await c.update('apiKey', msg.apiKey.trim(), target);
				await c.update('fimPrefixTag', msg.fimPrefixTag.trim() || undefined, target);
				await c.update('fimSuffixTag', msg.fimSuffixTag.trim() || undefined, target);
				await c.update('fimMiddleTag', msg.fimMiddleTag.trim() || undefined, target);

				if (msg.command === 'save') {
					void configPanel?.webview.postMessage({
						type: 'status',
						ok: true,
						text: 'Settings saved globally.'
					});
				} else {
					const result = await testServerConnection(
						msg.backend,
						msg.endpoint.trim(),
						msg.apiKey.trim()
					);
					void configPanel?.webview.postMessage({
						type: 'status',
						ok: result.ok,
						text: result.message
					});
				}
			}
		},
		undefined,
		context.subscriptions
	);

	configPanel.onDidDispose(() => {
		configPanel = undefined;
	});
}

async function testServerConnection(
	backend: string,
	rawEndpoint: string,
	apiKey: string
): Promise<{ ok: boolean; message: string }> {
	const clean = rawEndpoint.replace(/\/+$/, '');
	const isInfill = backend === 'llama-infill' || (backend === 'auto' && clean.endsWith('/infill'));
	const probeUrl = isInfill
		? clean.replace(/\/infill$/, '/v1/models')
		: clean.endsWith('/completions')
			? clean.replace(/\/completions$/, '/models')
			: `${clean}/models`;

	try {
		const headers: Record<string, string> = {};
		if (apiKey) {
			headers['Authorization'] = `Bearer ${apiKey}`;
		}
		const res = await fetch(probeUrl, { headers, signal: AbortSignal.timeout(5000) });
		if (!res.ok) {
			return { ok: false, message: `Server responded with HTTP ${res.status} at ${probeUrl}` };
		}
		const body = (await res.json()) as { data?: Array<{ id?: string }> };
		const ids = (body.data ?? []).map((m) => m.id).filter(Boolean);
		const list = ids.length > 0 ? `Loaded models: ${ids.join(', ')}` : 'Endpoint reachable.';
		return { ok: true, message: `Connected! ${list}` };
	} catch (err: unknown) {
		return { ok: false, message: `Connection failed (${probeUrl}): ${String(err)}` };
	}
}

function getConfigureHtml(values: {
	backend: string;
	endpoint: string;
	model: string;
	apiKey: string;
	fimPrefixTag: string;
	fimSuffixTag: string;
	fimMiddleTag: string;
}): string {
	const esc = (s: string) =>
		s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
	body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 24px; max-width: 620px; margin: 0 auto; }
	h1 { font-size: 1.4rem; margin-bottom: 4px; }
	p.sub { color: var(--vscode-descriptionForeground); margin-top: 0; margin-bottom: 20px; }
	.presets { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 20px; }
	button.preset { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 6px 12px; border-radius: 4px; cursor: pointer; }
	button.preset:hover { background: var(--vscode-button-secondaryHoverBackground); }
	label { display: block; font-weight: 600; margin-top: 14px; margin-bottom: 4px; }
	.hint { font-size: 0.85rem; color: var(--vscode-descriptionForeground); margin-bottom: 6px; }
	input, select { width: 100%; box-sizing: border-box; padding: 7px 10px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px; }
	.row { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 10px; }
	.actions { display: flex; gap: 10px; margin-top: 22px; }
	button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; font-weight: 600; }
	button.primary:hover { background: var(--vscode-button-hoverBackground); }
	#status { margin-top: 16px; padding: 10px 12px; border-radius: 4px; display: none; }
	#status.ok { display: block; background: rgba(40, 167, 69, 0.18); border: 1px solid #28a745; }
	#status.err { display: block; background: rgba(220, 53, 69, 0.18); border: 1px solid #dc3545; }
</style>
</head>
<body>
	<h1>AutoTab Server Setup</h1>
	<p class="sub">Connect AutoTab to your local or self-hosted FIM model for inline code and comment completions.</p>

	<div class="presets">
		<button class="preset" onclick="applyPreset('lmstudio')">Preset: LM Studio</button>
		<button class="preset" onclick="applyPreset('llamacpp')">Preset: llama.cpp (/infill)</button>
		<button class="preset" onclick="applyPreset('ollama')">Preset: Ollama</button>
	</div>

	<label for="backend">Backend Protocol</label>
	<select id="backend">
		<option value="auto" ${values.backend === 'auto' ? 'selected' : ''}>Auto-detect from URL</option>
		<option value="openai-v1" ${values.backend === 'openai-v1' ? 'selected' : ''}>OpenAI-compatible (/v1/completions)</option>
		<option value="llama-infill" ${values.backend === 'llama-infill' ? 'selected' : ''}>llama.cpp native (/infill)</option>
	</select>

	<label for="endpoint">Server Endpoint URL</label>
	<div class="hint">LM Studio: http://127.0.0.1:1234/v1 &nbsp;|&nbsp; llama.cpp: http://localhost:8080/infill</div>
	<input id="endpoint" type="text" value="${esc(values.endpoint)}" />

	<label for="model">Model Name</label>
	<div class="hint">Required for LM Studio / Ollama / v1 servers (ignored by llama.cpp /infill)</div>
	<input id="model" type="text" value="${esc(values.model)}" />

	<label for="apiKey">API Key (Optional)</label>
	<input id="apiKey" type="password" value="${esc(values.apiKey)}" placeholder="Leave blank if not required" />

	<label>FIM Tokens <span style="font-weight:400; color:var(--vscode-descriptionForeground);">(Optional — /v1/completions only)</span></label>
	<div class="hint">Leave blank to use the default Granite / Qwen tokens shown in ghost text. Ignored by llama.cpp /infill.</div>
	<div class="row">
		<input id="fimPrefixTag" type="text" value="${esc(values.fimPrefixTag)}" placeholder="<|fim_prefix|>" title="Prefix Tag (optional)" />
		<input id="fimSuffixTag" type="text" value="${esc(values.fimSuffixTag)}" placeholder="<|fim_suffix|>" title="Suffix Tag (optional)" />
		<input id="fimMiddleTag" type="text" value="${esc(values.fimMiddleTag)}" placeholder="<|fim_middle|>" title="Middle Tag (optional)" />
	</div>

	<div class="actions">
		<button class="primary" onclick="send('save')">Save Settings</button>
		<button class="preset" onclick="send('test')">Save &amp; Test Connection</button>
	</div>

	<div id="status"></div>

	<script>
		const vscode = acquireVsCodeApi();
		function applyPreset(name) {
			document.getElementById('fimPrefixTag').value = '';
			document.getElementById('fimSuffixTag').value = '';
			document.getElementById('fimMiddleTag').value = '';
			if (name === 'lmstudio') {
				document.getElementById('backend').value = 'openai-v1';
				document.getElementById('endpoint').value = 'http://127.0.0.1:1234/v1';
				document.getElementById('model').value = 'granite-4.0-h-micro';
				document.getElementById('apiKey').value = '1234';
			} else if (name === 'llamacpp') {
				document.getElementById('backend').value = 'llama-infill';
				document.getElementById('endpoint').value = 'http://localhost:8080/infill';
				document.getElementById('model').value = '';
				document.getElementById('apiKey').value = '';
			} else if (name === 'ollama') {
				document.getElementById('backend').value = 'openai-v1';
				document.getElementById('endpoint').value = 'http://127.0.0.1:11434/v1';
				document.getElementById('model').value = 'qwen2.5-coder:7b';
				document.getElementById('apiKey').value = 'ollama';
			}
		}
		function send(command) {
			vscode.postMessage({
				command,
				backend: document.getElementById('backend').value,
				endpoint: document.getElementById('endpoint').value,
				model: document.getElementById('model').value,
				apiKey: document.getElementById('apiKey').value,
				fimPrefixTag: document.getElementById('fimPrefixTag').value,
				fimSuffixTag: document.getElementById('fimSuffixTag').value,
				fimMiddleTag: document.getElementById('fimMiddleTag').value
			});
		}
		window.addEventListener('message', (event) => {
			const msg = event.data;
			if (msg.type === 'status') {
				const el = document.getElementById('status');
				el.textContent = msg.text;
				el.className = msg.ok ? 'ok' : 'err';
			}
		});
	</script>
</body>
</html>`;
}

function updateStatusBar(): void {
	const enabled = vscode.workspace
		.getConfiguration('autotab')
		.get<boolean>('enabled', true);

	if (enabled) {
		statusBarItem.text = '$(sparkle) AutoTab';
		statusBarItem.tooltip = 'AutoTab FIM is ON (click for options)';
	} else {
		statusBarItem.text = '$(circle-slash) AutoTab Off';
		statusBarItem.tooltip = 'AutoTab FIM is OFF (click for options)';
	}
}

function setStatusBusy(busy: boolean): void {
	const enabled = vscode.workspace
		.getConfiguration('autotab')
		.get<boolean>('enabled', true);
	if (!enabled) {
		return;
	}
	statusBarItem.text = busy ? '$(sync~spin) AutoTab' : '$(sparkle) AutoTab';
}

function isExcluded(document: vscode.TextDocument, patterns: string[]): boolean {
	if (document.uri.scheme !== 'file' || patterns.length === 0) {
		return false;
	}
	return patterns.some((pattern) =>
		vscode.languages.match({ scheme: 'file', pattern }, document) > 0
	);
}

function collectOpenTabContext(activeDoc: vscode.TextDocument): InfillExtraFile[] {
	const extras: InfillExtraFile[] = [];
	for (const editor of vscode.window.visibleTextEditors) {
		const doc = editor.document;
		if (doc === activeDoc || doc.uri.scheme !== 'file') {
			continue;
		}
		const text = doc.getText().slice(0, 3000);
		if (text.trim().length > 0) {
			extras.push({
				filename: path.basename(doc.fileName),
				text
			});
		}
		if (extras.length >= 2) {
			break;
		}
	}
	return extras;
}

function sleepWithCancel(ms: number, token: vscode.CancellationToken): Promise<boolean> {
	return new Promise((resolve) => {
		if (token.isCancellationRequested) {
			resolve(true);
			return;
		}
		const timer = setTimeout(() => {
			sub.dispose();
			resolve(false);
		}, ms);
		const sub = token.onCancellationRequested(() => {
			clearTimeout(timer);
			sub.dispose();
			resolve(true);
		});
	});
}