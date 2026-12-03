/** Loading @microsoft/copilot-sdk once, on first use. */

export type CopilotSdkModule = typeof import('@microsoft/copilot-sdk');
export let copilotSdkPromise: Promise<CopilotSdkModule> | null = null;

// SDK 1.x imported `vscode-jsonrpc/node` from a vscode-jsonrpc 8 without an
// exports map and needed an ESM resolve hook here. SDK 2 ships vscode-jsonrpc 10,
// whose exports map defines `./node`, so the import resolves as is.
export async function loadCopilotSdk(): Promise<CopilotSdkModule> {
  if (!copilotSdkPromise) {
    copilotSdkPromise = import('@microsoft/copilot-sdk').catch((err: unknown) => {
      copilotSdkPromise = null;
      throw err;
    });
  }
  return copilotSdkPromise;
}
