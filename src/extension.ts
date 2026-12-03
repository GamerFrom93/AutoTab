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

export function activate(context: vscode.ExtensionContext): void {
    outputChannel = vscode.window.createOutputChannel('AutoTab');

    statusBarItem = vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Right,
        100
    );
    statusBarItem.command = 'autotab.toggle';
    updateStatusBar();
    statusBarItem.show();

    const toggleCmd = vscode.commands.registerCommand('autotab.toggle', async () => {
        const cfg = vscode.workspace.getConfiguration('autotab');
        const current = cfg.get<boolean>('enabled', true);
        await cfg.update('enabled', !current, vscode.ConfigurationTarget.Global);
        updateStatusBar();
    });

    const triggerCmd = vscode.commands.registerCommand('autotab.trigger', async () => {
        await vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
    });

    const configListener = vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('autotab.enabled')) {
            updateStatusBar();
        }
    });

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
            const rawEndpoint = cfg.get<string>('endpoint', 'http://127.0.0.1:1234/v1').trim().replace(/\/+$/, '');
            const apiKey = cfg.get<string>('apiKey', '1234').trim();
            const extraFiles = cfg.get<boolean>('includeOpenTabs', true)
                ? collectOpenTabContext(document)
                : [];

            const isNativeInfill = rawEndpoint.endsWith('/infill');
            const targetUrl = isNativeInfill
                ? rawEndpoint
                : rawEndpoint.endsWith('/completions')
                    ? rawEndpoint
                    : `${rawEndpoint}/completions`;  const baseStopTokens = lineSuffix.trim().length > 0 ? ['\n'] : isComment ? ['\n\n'] : ['\n\n', '\nclass ', '\ndef ', '\nfunction '];  let payload: Record<string, unknown>;  if (isNativeInfill) { payload = { input_prefix: prefix, input_suffix: suffix, ...(extraFiles.length > 0 ? { input_extra: extraFiles } : {}), prompt: '', n_predict: maxTokens, temperature, top_p: 0.95, stop: baseStopTokens, cache_prompt: true }; } else { const preTag = cfg.get<string>('fimPrefixTag', '<\vert{}fim_prefix\vert{}>'); const sufTag = cfg.get<string>('fimSuffixTag', '<\vert{}fim_suffix\vert{}>'); const midTag = cfg.get<string>('fimMiddleTag', '<\vert{}fim_middle\vert{}>'); const model = cfg.get<string>('model', 'granite-4.0-h-micro').trim();  const extraContext = extraFiles .map((f) => `// File: ${f.filename}\n${f.text}`) .join('\n\n'); const fullPrefix = extraContext ? `${extraContext}\n\n${prefix}` : prefix; const fimPrompt = `${preTag}${fullPrefix}${sufTag}${suffix}${midTag}`;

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
                    headers['Authorization'] = `Bearer ${apiKey}`; }  const res = await fetch(targetUrl, { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal });  if (!res.ok) { const errText = await res.text().catch(() => ''); outputChannel.appendLine(`[AutoTab] HTTP ${res.status} from ${targetUrl}:${errText}`);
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
        toggleCmd,
        triggerCmd,
        configListener,
        providerDisp
    );
}

export function deactivate(): void {
    // Subscriptions are disposed automatically by VS Code
}

function updateStatusBar(): void {
    const enabled = vscode.workspace
        .getConfiguration('autotab')
        .get<boolean>('enabled', true);

    if (enabled) {
        statusBarItem.text = '$(sparkle) AutoTab';
        statusBarItem.tooltip = 'AutoTab FIM is ON (click to disable)';
    } else {
        statusBarItem.text = '$(circle-slash) AutoTab Off';
        statusBarItem.tooltip = 'AutoTab FIM is OFF (click to enable)';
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