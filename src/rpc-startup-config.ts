export interface RpcStartupNumbers {
  chainId: number;
  confirmations: number;
  port: number;
  rpcTimeoutMs: number;
}

/** Validate a numeric startup snapshot before opening RPC or financial resources. */
export function rpcStartupNumbers(env: Record<string, string | undefined>): RpcStartupNumbers {
  const chainValue = env.CHAIN_ID;
  if (!chainValue) throw new Error('Set environment variable CHAIN_ID');
  const chainId = Number(chainValue);
  if (!Number.isSafeInteger(chainId) || chainId < 1) throw new Error('Invalid chain ID');

  // Keep the server's existing Number conversion semantics and defaults.
  const confirmations = Number(env.CONFIRMATIONS ?? '2');
  if (!Number.isSafeInteger(confirmations) || confirmations < 1)
    throw new Error('Invalid confirmation count');
  const port = Number(env.PORT ?? '4317');
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
    throw new Error('PORT must be an integer from 0 to 65535');
  const rpcTimeoutMs = Number(env.RPC_TIMEOUT_MS ?? '5000');
  if (!Number.isSafeInteger(rpcTimeoutMs) || rpcTimeoutMs < 1 || rpcTimeoutMs > 60000)
    throw new Error('RPC_TIMEOUT_MS must be an integer from 1 to 60000');

  return { chainId, confirmations, port, rpcTimeoutMs };
}
