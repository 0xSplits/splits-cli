#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Cli, z } from "incur";
import { toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import {
  type AgentLoginGrant,
  type FinishedAgentLogin,
  type CreateWorkspacePrefill,
  type CreatedWorkspace,
  type TreasuryConfig,
  createAutonomousWorkspace,
  describeCreatedWorkspace,
  describeOtherTreasurySigners,
  openInBrowser,
  pollAgentLogin,
  resolveLoginInput,
  startAgentLogin,
  waitForAgentLogin,
} from "./agent-login.js";
import { IS_PROD_BUILD } from "./build-target.js";
import {
  assertWorkspaceAlias,
  CONFIG_FILE_PATH,
  type ResolvedCredentials,
  DEFAULT_API_URL,
  defaultKeyName,
  listKeys,
  listWorkspaces,
  loadLocalKey,
  loadPendingLogin,
  refreshWorkspaceOrg,
  removeKey,
  removePendingLogin,
  removeWorkspace,
  resolveApiUrl,
  resolveCredentials,
  saveKey,
  savePendingLogin,
  saveWorkspace,
  useWorkspace,
} from "./config.js";
import { downloadToFile, httpRequest, SplitsApiError } from "./http.js";
import { PERIODS, resolvePeriod, type Period } from "./periods.js";
import { bytes32Hash, evmAddress, transactionId } from "./schemas.js";
import { signMessageLocally, signTransactionLocally } from "./signing.js";

const AMOUNT_REGEX = /^(0|[1-9]\d*)(\.\d+)?$/;

const packageJsonPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "package.json",
);
const { version: cliVersion } = JSON.parse(
  readFileSync(packageJsonPath, "utf8"),
) as { version: string };

const cli = Cli.create("splits", {
  version: cliVersion,
  description: "Splits CLI — programmatic access to the Splits platform",
  // incur defaults to progressive discovery (4 meta tools); list every command as its own tool instead.
  mcp: { tools: { discovery: "direct" } },
  // incur checks npm for a newer version by default; keep the CLI from making that call.
  update: false,
});

// MCP tool annotations. A write is destructive when it changes or removes state that already
// exists: it deletes, archives, revokes, cancels, removes, clears, or overwrites something
// (including switching the active workspace), or when it can execute a transaction onchain or
// sign something that authorizes a payment. Any other write is additive, such as creating a
// record, a proposal, a job, or a key, or restoring an archived account.
const readOnlyTool = { annotations: { readOnlyHint: true } };
const additiveTool = {
  annotations: { readOnlyHint: false, destructiveHint: false },
};
const destructiveTool = {
  annotations: { readOnlyHint: false, destructiveHint: true },
};

const nonProdOnly = <Shape extends z.ZodRawShape>(shape: Shape): Shape =>
  (IS_PROD_BUILD ? {} : shape) as Shape;

// Auth config (reads from env; both values also resolvable from a workspace
// in ~/.splits/config.json saved by `splits auth login`). Env takes precedence.
const authEnv = z.object({
  SPLITS_API_KEY: z
    .string()
    .optional()
    .describe(
      "Splits API key (sk_read_... or legacy hex key). " +
        "Falls back to the selected workspace's key saved by `splits auth login` when unset.",
    ),
  ...nonProdOnly({
    SPLITS_API_URL: z
      .string()
      .optional()
      .describe(
        "Splits API base URL. " +
          "Falls back to the selected workspace's URL saved by `splits auth login`, then to the production URL.",
      ),
  }),
  SPLITS_WORKSPACE: z
    .string()
    .optional()
    .describe(
      "Workspace alias from `splits auth workspaces`. Overrides the active workspace; " +
        "--workspace overrides it. Cannot be combined with SPLITS_API_KEY.",
    ),
});

const workspaceOption = z.object({
  workspace: z
    .string()
    .optional()
    .describe(
      "Workspace alias to run this command in (see `splits auth workspaces`). " +
        "Overrides SPLITS_WORKSPACE and the active workspace.",
    ),
});

type AuthEnv = ResolvedCredentials;

const withWorkspace = (
  env: z.infer<typeof authEnv>,
  options: z.infer<typeof workspaceOption>,
): Promise<AuthEnv> =>
  resolveCredentials({ ...env, workspace: options.workspace });

// Shortcut: forward to the shared http helper with auth required.
const apiRequest = <T = unknown>(
  env: AuthEnv,
  path: string,
  options?: {
    method?: "GET" | "PUT" | "POST" | "DELETE";
    body?: Record<string, unknown>;
  },
): Promise<T> => httpRequest<T>(env, path, { ...options, requireAuth: true });

// MCP mode covers both invocations the harness might use: the explicit
// SPLITS_MCP_MODE=1 env (used in tests) and the documented `npx
// @splits/splits-cli --mcp` entrypoint that incur's stdio transport uses.
// Either one gates the secret-flag refusals and stdin-fast-fail.
const mcpMode = (): boolean =>
  process.env.SPLITS_MCP_MODE === "1" || process.argv.includes("--mcp");

const STDIN_TIMEOUT_MS = 5_000;

// Read stdin until EOF. Used by `auth login` and `auth import-key` so secrets
// never appear on the command line. Under MCP, stdin is closed — refuse fast
// rather than hanging. Under a non-TTY non-MCP path (cron, CI with stdin from
// /dev/null, orphaned subprocess), time out after STDIN_TIMEOUT_MS so a wedged
// parent can't hang the CLI indefinitely.
const readStdin = async ({
  emptyOnTimeout = false,
}: { emptyOnTimeout?: boolean } = {}): Promise<string> => {
  if (process.stdin.isTTY) return "";
  if (mcpMode()) {
    throw new Error(
      "Secrets cannot be piped into an MCP tool call. " +
        "Run `auth login` / `auth import-key` outside MCP, or set SPLITS_API_KEY in the MCP server's environment.",
    );
  }

  const read = (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(
        Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string),
      );
    }
    return Buffer.concat(chunks).toString("utf-8");
  })();

  const timeout = new Promise<string>((resolve, reject) =>
    setTimeout(
      () => {
        if (emptyOnTimeout) {
          process.stdin.destroy();
          resolve("");
          return;
        }
        reject(
          new Error(
            `No input on stdin after ${STDIN_TIMEOUT_MS / 1000}s. ` +
              `Pipe a value (e.g. \`echo "$SECRET" | splits auth login\`).`,
          ),
        );
      },
      STDIN_TIMEOUT_MS,
    ).unref(),
  );

  return Promise.race([read, timeout]);
};

// Helper: split a CSV string into trimmed, non-empty tokens.
const splitCsv = (s: string | undefined): string[] =>
  s
    ? s
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean)
    : [];

const parseChainIds = (csv: string): number[] => {
  const chainIds = splitCsv(csv).map((id) => {
    const parsed = Number(id);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error(`Invalid chain id: ${id}`);
    }
    return parsed;
  });
  if (chainIds.length === 0) {
    throw new Error("--chain-ids must name at least one chain.");
  }
  return chainIds;
};

// Helper: refine a CSV string so each comma-separated token is a valid EVM
// address. Fails client-side before the HTTP call. Uses superRefine so the
// error message can name the offending token.
const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const csvEvmAddresses = (fieldHint: string) =>
  z
    .string()
    .optional()
    .superRefine((s, ctx) => {
      if (!s) return;
      const bad = splitCsv(s).find((t) => !EVM_ADDRESS_RE.test(t));
      if (bad !== undefined) {
        ctx.addIssue({
          code: "custom",
          message:
            `${fieldHint} must be a comma-separated list of 0x-prefixed ` +
            `40-hex-char EVM addresses (invalid: ${bad})`,
        });
      }
    });

// Helper: build query string from params object
function buildQuery(
  params: Record<string, string | number | boolean | undefined>,
): string {
  const searchParams = new URLSearchParams();
  // Skip undefined and false — boolean flags are only sent when truthy
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== false) {
      searchParams.set(key, String(value));
    }
  }
  const query = searchParams.toString();
  return query ? `?${query}` : "";
}

// Day-only YYYY-MM-DD inputs are interpreted as local midnight; anything else
// passes through for the API to validate as ISO 8601.
const normalizeDateInput = (value: string | undefined) => {
  if (!value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split("-").map(Number);
    return new Date(y, m - 1, d).toISOString();
  }
  return value;
};

// --period is shorthand for a start/end pair, so it cannot be combined with
// explicit bounds.
const resolveDateRange = (options: {
  startDate?: string;
  endDate?: string;
  period?: string;
}): { startDate?: string; endDate?: string } => {
  if (options.period && (options.startDate || options.endDate)) {
    throw new Error(
      `Cannot use --period together with --startDate or --endDate. Use one or the other. Valid --period values: ${PERIODS.join(", ")}.`,
    );
  }

  if (options.period) return resolvePeriod(options.period as Period);

  return {
    startDate: normalizeDateInput(options.startDate),
    endDate: normalizeDateInput(options.endDate),
  };
};

// =============================================================================
// auth
// =============================================================================

const auth = Cli.create("auth", {
  description: "Authentication and identity",
});

auth.command("whoami", {
  mcp: readOnlyTool,
  description:
    "Show the current org, the API key name and scopes, and the user the key acts as. " +
    "`user.kind` is AGENT when the key belongs to an agent. " +
    "Also reports the workspace the credentials came from (null when SPLITS_API_KEY is set or the key came with the request), " +
    "whether they came from the environment, the local keystore, or the request to the hosted MCP server, and the local EOA signing " +
    "keys saved by browser login, `splits auth create-key`, or `import-key`. For each local key registered " +
    "with the backend, `localKeys[].signerId` is the id needed by " +
    "`accounts update-signers --add-eoa-signer-ids`. This registration id differs from " +
    "the account-specific id in `accounts signers`, which is used for removals. " +
    "A null id means the key is unregistered or the signer lookup failed; " +
    "check `auth signers` before registering it again. " +
    "Also updates the org id and name saved for the workspace, which `auth workspaces` shows.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const [response, localKeys] = await Promise.all([
      apiRequest<{
        data: { orgId: string; orgName: string | null } & Record<
          string,
          unknown
        >;
      }>(env, "/auth/whoami"),
      listKeys(),
    ]);

    if (env.workspace !== null && env.apiKey !== null) {
      try {
        await refreshWorkspaceOrg(env.workspace, env.apiKey, {
          orgId: response.data.orgId,
          orgName: response.data.orgName,
        });
      } catch {
      }
    }

    // Look up the registered signer ids for the local addresses. One extra
    // GET per whoami, tolerant of failure: whoami is meant to be cheap and
    // machine-parseable, not a hard correctness boundary.
    let signerIdsByAddress = new Map<string, string>();
    if (localKeys.length > 0) {
      try {
        const signers = await apiRequest<{
          data: Array<{ id: string; address: string }>;
        }>(env, "/eoa_signers");
        signerIdsByAddress = new Map(
          signers.data.map((s) => [s.address.toLowerCase(), s.id]),
        );
      } catch (error) {
        // Keep local keys visible when the lookup fails, but distinguish a
        // failed lookup from a key that has not been registered.
        process.stderr.write(
          `Warning: could not look up signer IDs: ${error instanceof Error ? error.message : String(error)}. Run \`splits auth signers\` to check registration.\n`,
        );
      }
    }

    return {
      ...response,
      data: {
        ...response.data,
        workspace: env.workspace,
        apiKeySource: env.apiKeySource,
        localKeys: localKeys.map((key) => ({
          ...key,
          signerId: signerIdsByAddress.get(key.address.toLowerCase()) ?? null,
        })),
      },
    };
  },
});

const resolveLoginApiUrl = (
  env: z.infer<typeof authEnv>,
  apiUrl: string | undefined,
): string | undefined =>
  apiUrl ??
  (env.SPLITS_API_URL !== undefined && env.SPLITS_API_URL.length > 0
    ? env.SPLITS_API_URL
    : undefined);

const warnIfEnvKeySet = (env: z.infer<typeof authEnv>): void => {
  if (env.SPLITS_API_KEY !== undefined && env.SPLITS_API_KEY.length > 0) {
    process.stderr.write(
      "Warning: SPLITS_API_KEY env var is set and will take precedence. " +
        "Saved workspaces are used only when the env var is unset.\n",
    );
  }
};

const loginSigner = async (address: string | undefined) => {
  if (address !== undefined) {
    const saved = await loadLocalKey(address);
    if (saved === null) throw new Error(`No local key with address ${address}.`);
    return { account: privateKeyToAccount(saved.privateKey), freshPrivateKey: null };
  }
  const freshPrivateKey = generatePrivateKey();
  return { account: privateKeyToAccount(freshPrivateKey), freshPrivateKey };
};

const WRONG_CODE_DENIAL_MESSAGE =
  "The code was entered wrong too many times in the browser. Start a new login with `splits auth login`.";

const LOGIN_OUTCOME_MESSAGE_BY_STATUS = {
  denied: "The login request was denied in the browser.",
  expired:
    "The login request expired or was not found. Start a new one with `splits auth login`.",
  consumed:
    "The API key for this login was already collected, possibly by this command after a network error. " +
      "Start a new one with `splits auth login`.",
} as const;

const loginOutcomeMessage = (
  result: Exclude<FinishedAgentLogin, { status: "approved" }>,
): string =>
  result.status === "denied" && result.reason === "wrong_code"
    ? WRONG_CODE_DENIAL_MESSAGE
    : LOGIN_OUTCOME_MESSAGE_BY_STATUS[result.status];

type WhoamiUser = {
  id: string;
  kind: "HUMAN" | "AGENT";
  displayName: string | null;
};

const saveApprovedLogin = async ({
  grant,
  apiUrl,
  name,
  signerAddress,
  freshPrivateKey,
}: {
  grant: AgentLoginGrant;
  apiUrl: string | undefined;
  name: string | undefined;
  signerAddress: `0x${string}`;
  freshPrivateKey: `0x${string}` | null;
}) => {
  if (freshPrivateKey !== null) {
    await saveKey({ name: grant.orgName, address: signerAddress, privateKey: freshPrivateKey });
  }
  const keySaved = (await loadLocalKey(signerAddress)) !== null;
  const { alias, replaced } = await saveWorkspace({
    name,
    orgId: grant.orgId,
    orgName: grant.orgName,
    apiKey: grant.apiKey,
    apiUrl,
  });
  const whoami = await httpRequest<{ data: { user: WhoamiUser | null } }>(
    { apiKey: grant.apiKey, apiUrl: apiUrl ?? DEFAULT_API_URL },
    "/auth/whoami",
    { requireAuth: true },
  ).then(
    (response) => ({ verified: true, user: response.data.user ?? null }),
    (error: unknown) => {
      process.stderr.write(
        `Warning: the workspace was saved, but checking its key failed: ${error instanceof Error ? error.message : String(error)}. Run \`splits auth whoami\` to retry.\n`,
      );
      return { verified: false, user: null };
    },
  );
  return {
    saved: true,
    verified: whoami.verified,
    user: whoami.user,
    workspace: alias,
    replaced,
    orgId: grant.orgId,
    orgName: grant.orgName,
    scopes: grant.scopes,
    created: grant.created,
    keySaved,
    diagram:
      grant.created === null
        ? null
        : describeCreatedWorkspace({
            orgName: grant.orgName,
            created: grant.created,
            signerAddress,
          }),
    apiUrl: apiUrl ?? null,
    path: CONFIG_FILE_PATH,
  };
};

const runBrowserLogin = async ({
  env,
  apiUrl,
  key,
  clientName,
  name,
  createWorkspace,
}: {
  env: z.infer<typeof authEnv>;
  apiUrl: string | undefined;
  key: string | undefined;
  clientName: string;
  name: string | undefined;
  createWorkspace?: CreateWorkspacePrefill;
}) => {
  const { account, freshPrivateKey } = await loginSigner(key);
  const started = await startAgentLogin({
    apiUrl: apiUrl ?? DEFAULT_API_URL,
    signer: account,
    clientName,
    createWorkspace,
  });
  process.stderr.write(
    `Approve this login in your browser:\n  ${started.url}\n` +
      `Enter this code on the page: ${started.code}\n` +
      `Waiting for approval until ${started.expiresAt}...\n`,
  );
  openInBrowser(started.url);

  const result = await waitForAgentLogin({
    poll: () =>
      pollAgentLogin({
        apiUrl: apiUrl ?? DEFAULT_API_URL,
        requestId: started.requestId,
        codeVerifier: started.codeVerifier,
      }),
    expiresAt: started.expiresAt,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  if (result.status !== "approved") {
    throw new Error(loginOutcomeMessage(result));
  }

  const saved = await saveApprovedLogin({
    grant: result,
    apiUrl,
    name,
    signerAddress: account.address,
    freshPrivateKey,
  });
  const next = browserCreateNext({
    created: saved.created,
    signerAddress: account.address,
  });
  if (saved.diagram !== null) process.stderr.write(`${saved.diagram}\n`);
  if (next !== null) process.stderr.write(`Warning: ${next}\n`);
  warnIfEnvKeySet(env);
  return { ...saved, signerAddress: account.address, ...(next !== null && { next }) };
};

const agentOwnedNext = ({
  created,
  signerAddress,
}: {
  created: CreatedWorkspace;
  signerAddress: string;
}): string => {
  const otherSigners = describeOtherTreasurySigners({
    created,
    signerAddress,
    approver: "the person at the recovery email, after logging in to Splits with it,",
  });
  return (
    `Tell the person the recovery email is ${created.recoveryEmail} and ask them to check it. Splits never ` +
    "checks it, and a wrong address gives a stranger control of the root account. Logging in to Splits " +
    "with it makes them an owner of the workspace. " +
    (otherSigners === null
      ? `The local key ${signerAddress} in ${CONFIG_FILE_PATH} is the only signer of the treasury. Never print, ` +
        "paste or move it. If it is lost, only the recovery email can recover the funds. "
      : `The local key ${signerAddress} in ${CONFIG_FILE_PATH} is one of the treasury signers. Never print, ` +
        "paste or move it. If it is lost and the other signers cannot meet the threshold, only the recovery " +
        `email can recover the funds. ${otherSigners} `) +
    "Suggest that the person logs in with the recovery email before anyone deposits funds."
  );
};

const browserCreateNext = ({
  created,
  signerAddress,
}: {
  created: CreatedWorkspace | null;
  signerAddress: string;
}): string | null =>
  created === null
    ? null
    : describeOtherTreasurySigners({
        created,
        signerAddress,
        approver: "the person, as an owner,",
      });

const runAutonomousCreate = async ({
  env,
  apiUrl,
  key,
  clientName,
  recoveryEmail,
  workspace,
}: {
  env: z.infer<typeof authEnv>;
  apiUrl: string | undefined;
  key: string | undefined;
  clientName: string;
  recoveryEmail: string;
  workspace: CreateWorkspacePrefill;
}) => {
  const { account, freshPrivateKey } = await loginSigner(key);
  if (freshPrivateKey !== null) {
    await saveKey({
      name: workspace.name,
      address: account.address,
      privateKey: freshPrivateKey,
    });
  }
  const grant = await createAutonomousWorkspace({
    apiUrl: apiUrl ?? DEFAULT_API_URL,
    signer: account,
    clientName,
    recoveryEmail,
    workspace,
  }).catch((error: unknown) => {
    if (freshPrivateKey === null) throw error;
    throw new Error(
      `${error instanceof Error ? error.message : String(error)} The new key ${account.address} is saved. ` +
        `Retry with --key ${account.address}. If the retry says the key already created a workspace, the ` +
        "person at the recovery email logs in to Splits and approves a browser login started with " +
        `\`auth login-start --key ${account.address}\`.`,
    );
  });
  const saved = await saveApprovedLogin({
    grant,
    apiUrl,
    name: undefined,
    signerAddress: account.address,
    freshPrivateKey: null,
  });
  const next = agentOwnedNext({
    created: grant.created,
    signerAddress: account.address,
  });
  if (!mcpMode()) {
    if (saved.diagram !== null) process.stderr.write(`${saved.diagram}\n`);
    process.stderr.write(`Warning: ${next}\n`);
  }
  warnIfEnvKeySet(env);
  return {
    ...saved,
    signerAddress: account.address,
    next,
  };
};

const startPendingLogin = async ({
  apiUrl,
  key,
  clientName,
  name,
  createWorkspace,
}: {
  apiUrl: string | undefined;
  key: string | undefined;
  clientName: string;
  name: string | undefined;
  createWorkspace?: CreateWorkspacePrefill;
}) => {
  const { account, freshPrivateKey } = await loginSigner(key);
  const started = await startAgentLogin({
    apiUrl: apiUrl ?? DEFAULT_API_URL,
    signer: account,
    clientName,
    createWorkspace,
  });
  await savePendingLogin({
    requestId: started.requestId,
    codeVerifier: started.codeVerifier,
    url: started.url,
    apiUrl: apiUrl ?? null,
    expiresAt: started.expiresAt,
    name: name ?? null,
    signerAddress: account.address,
    freshPrivateKey,
    startedAt: new Date().toISOString(),
  });
  openInBrowser(started.url);
  return {
    requestId: started.requestId,
    url: started.url,
    code: started.code,
    expiresAt: started.expiresAt,
    signerAddress: account.address,
    next:
      `Show the person the URL and the code ${started.code}, and ask them to enter the code on the page ` +
      "and approve. Then run `splits auth login-status` right away: it waits for the approval.",
  };
};

const loginOptions = z.object({
  ...nonProdOnly({
    apiUrl: z
      .string()
      .url()
      .optional()
      .describe(
        "Optional API base URL override to persist alongside the key (e.g. staging). " +
          "Defaults to SPLITS_API_URL when that is set, so the saved URL is the one the key was checked against.",
      ),
  }),
  name: z
    .string()
    .optional()
    .describe(
      "Workspace alias. Defaults to the org name in lowercase with dashes. " +
        "An existing workspace with this alias is replaced.",
    ),
});

const CLIENT_NAME_DESCRIPTION =
  "The name of the app the person is using to talk to you, as they would recognise it: " +
  "for example `Claude Code`, `Claude Desktop`, `Codex`, `Cursor` or `ChatGPT`. " +
  "Use the product name, not the model name (not \"Claude Opus\"), not the person's name, " +
  "and not \"Splits CLI\". The person sees it on the approval page before approving, " +
  "and the API key is named after it.";

const browserLoginOptions = loginOptions.extend({
  key: z
    .string()
    .regex(/^0x[a-fA-F0-9]{40}$/)
    .optional()
    .describe(
      "Saved local key that proves this agent in a browser login, and becomes the treasury signer " +
        "if the person creates a workspace. Without it, the login uses a new key, which is saved " +
        "under the workspace's name after approval, whether the person connects or creates a workspace.",
    ),
  clientName: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe(
      CLIENT_NAME_DESCRIPTION,
    ),
});

auth.command("login", {
  mcp: destructiveTool,
  description:
    "Save a Splits API key as a workspace in the local config (~/.splits/config.json, mode 0600) " +
    "and make it the active workspace. Without --api-key or stdin, starts a browser login: " +
    "it opens an approval page where the person connects an existing workspace or creates a new one, " +
    "waits up to 10 minutes for the approval, and saves the key it receives. The key never appears " +
    "in the output. With a key, the key is checked against the API first. The workspace is named " +
    "after its org unless --name is given; logging in again to the same org refreshes that workspace. " +
    "Other workspaces and local keys are never removed. The browser login prints a code that the person " +
    "must type on the page, so an agent that cannot show the person this command's output while it waits " +
    "(under MCP, or running it in a shell tool) uses `auth login-start` and `auth login-status` instead. " +
    "Saved keys are only used when the SPLITS_API_KEY env var is not set — env always wins.",
  env: authEnv,
  options: browserLoginOptions.extend({
    clientName: browserLoginOptions.shape.clientName
      .optional()
      .describe(
        "Required for a browser login, ignored when an API key is given. " +
          CLIENT_NAME_DESCRIPTION,
      ),
    apiKey: z
      .string()
      .optional()
      .describe(
        "API key value. Refused under MCP mode; prefer stdin for secrets.",
      ),
  }),
  async run({ env, options }) {
    if (mcpMode()) {
      throw new Error(
        "`auth login` does not run in MCP mode (`--mcp` or SPLITS_MCP_MODE=1), and API keys are never " +
          "passed to MCP tools. Log in through the browser with `auth login-start` and `auth login-status`, " +
          "or set SPLITS_API_KEY in the MCP server's environment.",
      );
    }
    if (options.name !== undefined) assertWorkspaceAlias(options.name);

    const apiUrl = resolveLoginApiUrl(env, options.apiUrl);
    const input = resolveLoginInput({
      flag: options.apiKey,
      stdin:
        options.apiKey === undefined
          ? await readStdin({ emptyOnTimeout: true })
          : "",
    });

    if (input.kind === "browser") {
      if (options.clientName === undefined) {
        throw new Error(
          "A browser login needs --client-name with the name of the agent asking for access, " +
            'for example `splits auth login --client-name "Claude Code"`. The person sees it on the approval page.',
        );
      }
      return runBrowserLogin({
        env,
        apiUrl,
        key: options.key,
        clientName: options.clientName,
        name: options.name,
      });
    }

    const value = input.apiKey;
    const { data: org } = await httpRequest<{
      data: { orgId: string; orgName: string | null };
    }>(
      { apiKey: value, apiUrl: apiUrl ?? DEFAULT_API_URL },
      "/auth/whoami",
      { requireAuth: true },
    );

    const { alias, replaced } = await saveWorkspace({
      name: options.name,
      orgId: org.orgId,
      orgName: org.orgName,
      apiKey: value,
      apiUrl,
    });

    warnIfEnvKeySet(env);

    return {
      saved: true,
      workspace: alias,
      replaced,
      orgId: org.orgId,
      orgName: org.orgName,
      apiUrl: apiUrl ?? null,
      path: CONFIG_FILE_PATH,
    };
  },
});

auth.command("login-start", {
  mcp: additiveTool,
  description:
    "Start a browser login without waiting for it, for MCP clients and agents that cannot block. " +
    "Pass clientName with the product name of the app the person is using to talk to you " +
    "(for example Claude Code), not the model name. " +
    "Proves a new local key (or the one given with key), opens the approval page, and returns " +
    "its URL and a code. Show the person the URL and the code, which they enter on the page, then call " +
    "`auth login-status` right away without waiting for " +
    "them to reply: it waits while they log in and approve (connect a workspace or create one). " +
    "The request expires after 10 minutes.",
  env: authEnv,
  options: browserLoginOptions,
  async run({ env, options }) {
    if (options.name !== undefined) assertWorkspaceAlias(options.name);
    return startPendingLogin({
      apiUrl: resolveLoginApiUrl(env, options.apiUrl),
      key: options.key,
      clientName: options.clientName,
      name: options.name,
    });
  },
});

auth.command("login-status", {
  mcp: destructiveTool,
  description:
    "Wait for a browser login started by `auth login-start` or `workspace create` until the person " +
    "approves or denies it, or it expires (10 minutes after it started). Once approved, saves the API key " +
    "as a workspace, saves the signing key, makes it active, and returns the workspace (never the key). Denied and expired " +
    "logins are returned as such and forgotten. If this call is cut off, call it again to keep waiting.",
  env: authEnv,
  options: z.object({
    requestId: z
      .string()
      .optional()
      .describe("Login to check. Defaults to the most recent pending login."),
  }),
  async run({ env, options }) {
    const pending = await loadPendingLogin(options.requestId);
    if (pending === null) {
      throw new Error(
        "No pending browser login. Start one with `splits auth login-start`.",
      );
    }

    const apiUrl = resolveApiUrl({
      envUrl: undefined,
      saved:
        pending.apiUrl === null
          ? null
          : {
              url: pending.apiUrl,
              label: `Pending login ${pending.requestId}`,
              fix: "Start a new login with `splits auth login-start`.",
            },
    });
    const result = await waitForAgentLogin({
      poll: () =>
        pollAgentLogin({
          apiUrl,
          requestId: pending.requestId,
          codeVerifier: pending.codeVerifier,
        }),
      expiresAt: pending.expiresAt,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    if (result.status !== "approved") {
      await removePendingLogin(pending.requestId);
      return {
        status: result.status,
        requestId: pending.requestId,
        message: loginOutcomeMessage(result),
      };
    }

    const saved = await saveApprovedLogin({
      grant: result,
      apiUrl: pending.apiUrl ?? undefined,
      name: pending.name ?? undefined,
      signerAddress: pending.signerAddress,
      freshPrivateKey: pending.freshPrivateKey,
    });
    await removePendingLogin(pending.requestId);
    warnIfEnvKeySet(env);
    const next = browserCreateNext({
      created: saved.created,
      signerAddress: pending.signerAddress,
    });
    return {
      status: result.status,
      requestId: pending.requestId,
      ...saved,
      ...(next !== null && { next }),
    };
  },
});

auth.command("workspaces", {
  mcp: readOnlyTool,
  description:
    "List the workspaces saved by `splits auth login`, with the org each one belongs to " +
    "and which one is active. API keys are never returned.",
  async run() {
    return { workspaces: await listWorkspaces() };
  },
});

auth.command("use", {
  mcp: destructiveTool,
  description:
    "Make a saved workspace the active one. Commands run in the active workspace unless " +
    "--workspace or SPLITS_WORKSPACE names another, or SPLITS_API_KEY is set.",
  args: z.object({
    alias: z.string().describe("Workspace alias (see `splits auth workspaces`)"),
  }),
  async run({ args }) {
    return useWorkspace(args.alias);
  },
});

auth.command("logout", {
  mcp: destructiveTool,
  description:
    "Remove a saved workspace (its API key and API URL override) from the local config. " +
    "Without an alias, removes the active workspace. When the active workspace is removed " +
    "and exactly one other remains, that one becomes active. " +
    "Does not affect the SPLITS_API_KEY env var or any saved local EOA key — " +
    "use `splits auth delete-key` to remove a local EOA.",
  args: z.object({
    alias: z
      .string()
      .optional()
      .describe("Workspace alias to remove. Defaults to the active workspace."),
  }),
  async run({ args }) {
    const { removed, activeWorkspace } = await removeWorkspace(args.alias);
    return {
      loggedOut: removed !== null,
      workspace: removed,
      activeWorkspace,
    };
  },
});

auth.command("create-key", {
  mcp: additiveTool,
  description:
    "Generate a new local Ethereum EOA and add it to ~/.splits/config.json (mode 0600). " +
    "The key is used by `splits transactions sign` to approve multisig transactions locally. " +
    "Several keys can be saved; they are not tied to a workspace. " +
    "By default creates the key only; pass --register to also register the address with the " +
    "backend in one call (equivalent to `create-key` + `register-signer <address>`). On " +
    "registration failure the new local key is removed so the next attempt starts fresh.",
  env: authEnv,
  options: workspaceOption.extend({
    name: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Optional human-readable label. Defaults to a short form of the address.",
      ),
    register: z
      .boolean()
      .default(false)
      .describe(
        "Also register the new address with the backend so it can be attached " +
          "as a signer. On backend failure the local key is rolled back.",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const privateKey = generatePrivateKey();
    const account = privateKeyToAccount(privateKey);
    const name = options.name ?? defaultKeyName(account.address);

    await saveKey({
      name,
      address: account.address,
      privateKey,
    });

    type RegisterResponse = {
      data: {
        id: string;
        address: string;
        name: string | null;
        email: string | null;
        lastVerifiedAt: string | null;
      };
    };

    let registered: RegisterResponse["data"] | null = null;
    if (options.register) {
      try {
        const result = await apiRequest<RegisterResponse>(env, "/eoa_signers", {
          method: "POST",
          body: {
            address: account.address,
            ...(options.name !== undefined && { name: options.name }),
          },
        });
        registered = result.data;
      } catch (err) {
        // Rollback: the local key is only useful once registered; leaving a
        // dangling local key with no backend record would add an unusable
        // entry to the keystore on every failed attempt.
        await removeKey(account.address).catch(() => {
          // If rollback fails the address is already in the user's
          // terminal; the re-thrown error below tells them how to recover.
        });
        if (err instanceof SplitsApiError) {
          throw new SplitsApiError(
            err.splitsCode,
            err.status,
            `Registration failed for ${account.address}; local key removed. ` +
              `Original error: ${err.message}`,
          );
        }
        throw err;
      }
    }

    return {
      name,
      address: account.address,
      ...(registered ? { signerId: registered.id } : {}),
      warning:
        "This key is the only copy. Back up ~/.splits/config.json. Any CLI dependency can read this file.",
      path: CONFIG_FILE_PATH,
    };
  },
});

auth.command("delete-key", {
  mcp: destructiveTool,
  description:
    "Remove a local EOA signing key from ~/.splits/config.json. The address can be omitted " +
    "when only one key is saved. " +
    "Does NOT revoke the signer on-chain — if the key was registered via " +
    "`update-signers`, run that command again (or the web app) to remove it.",
  args: z.object({
    address: evmAddress
      .optional()
      .describe("Address of the local key to remove. Required when several are saved."),
  }),
  async run({ args }) {
    const { previousAddress } = await removeKey(args.address);
    return {
      deleted: previousAddress !== null,
      previousAddress,
    };
  },
});

auth.command("import-key", {
  mcp: additiveTool,
  description:
    "Import an existing Ethereum private key into the local config, next to any keys already saved. " +
    "Importing an address that is already saved changes nothing. " +
    "Prefer stdin to avoid leaking the key to shell history or tool-call transcripts: " +
    "  `echo $PRIVATE_KEY | splits auth import-key`. " +
    "The derived address is echoed to stderr before writing; the key itself is never returned.",
  options: z.object({
    privateKey: z
      .string()
      .optional()
      .describe(
        "Private key (0x-prefixed or raw hex). Refused under MCP mode; prefer stdin.",
      ),
    name: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Optional human-readable label. Defaults to a short form of the address.",
      ),
  }),
  async run({ options }) {
    if (options.privateKey !== undefined && mcpMode()) {
      throw new Error(
        "--private-key flag is refused in MCP mode (`--mcp` or SPLITS_MCP_MODE=1). " +
          "Run `auth import-key` outside MCP so the key doesn't land in the tool-call transcript.",
      );
    }

    let raw = options.privateKey ?? (await readStdin());
    raw = raw.trim();
    if (raw.length === 0) {
      throw new Error(
        "No private key provided. Pass --private-key or pipe via stdin.",
      );
    }
    const normalized = (
      raw.startsWith("0x") || raw.startsWith("0X")
        ? `0x${raw.slice(2)}`
        : `0x${raw}`
    ) as `0x${string}`;

    // viem validates length, hex shape, and curve-order internally.
    const account = privateKeyToAccount(normalized);
    const name = options.name ?? defaultKeyName(account.address);

    process.stderr.write(`Imported address: ${account.address}\n`);

    const { added } = await saveKey({
      name,
      address: account.address,
      privateKey: normalized,
    });

    return {
      name,
      address: account.address,
      alreadySaved: !added,
      path: CONFIG_FILE_PATH,
    };
  },
});

auth.command("register-signer", {
  mcp: additiveTool,
  description:
    "Register an EOA address with the Splits backend so it can be attached " +
    "to smart accounts as a signer. Idempotent — re-running with the same " +
    "address returns the same id (and preserves the first name). The " +
    "returned id is what `splits accounts update-signers --add-eoa-signer-ids` " +
    "expects. The address is attributed to the user that owns the API key; " +
    "you cannot register an address on behalf of another user. " +
    "A registered EOA counts toward threshold identically to a passkey.",
  env: authEnv,
  args: z.object({
    address: evmAddress.describe("EOA address to register (0x...)"),
  }),
  options: workspaceOption.extend({
    name: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Optional human-readable name for this signer. First name wins — " +
          "re-registering with a different name keeps the original.",
      ),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    const body = {
      address: args.address,
      ...(options.name !== undefined && { name: options.name }),
    };
    const result = await apiRequest<{
      data: {
        id: string;
        address: string;
        name: string | null;
        email: string | null;
        lastVerifiedAt: string | null;
      };
    }>(env, "/eoa_signers", { method: "POST", body });
    return result;
  },
});

auth.command("signers", {
  mcp: readOnlyTool,
  description:
    "List EOA signers registered under the acting user. Returns the ids " +
    "needed by `splits accounts update-signers --add-eoa-signer-ids` plus " +
    "each signer's address, display name, and last verification timestamp.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest<{
      data: Array<{
        id: string;
        address: string;
        name: string | null;
        email: string | null;
        lastVerifiedAt: string | null;
      }>;
    }>(env, "/eoa_signers");
  },
});

cli.command(auth);

// =============================================================================
// Workspace
// =============================================================================

const workspace = Cli.create("workspace", {
  description: "Create Splits workspaces.",
});

const workspaceInputOptions = z.object({
  name: z.string().trim().min(1).max(255),
  chainIds: z
    .string()
    .optional()
    .describe(
      "Comma-separated chain ids to prefill (e.g. '8453,1'). Defaults to the chains a new workspace gets in the app.",
    ),
  treasurySigners: z
    .string()
    .optional()
    .describe(
      "Other treasury signers next to this agent's key, as comma-separated address:name pairs " +
        "(e.g. '0xabc...:Judge bot,0xdef...:Ledger'). Only addresses the person gave you; never make one up. " +
        "Splits does not check who controls them. Requires --treasury-threshold. Without it, this agent's key " +
        "is the only treasury signer.",
    ),
  treasuryThreshold: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Treasury signatures needed to move funds, counting this agent's key. Only with --treasury-signers.",
    ),
});

const parseTreasurySigners = (csv: string): TreasuryConfig["additionalSigners"] => {
  const signers = splitCsv(csv).map((pair) => {
    const separator = pair.indexOf(":");
    const address = separator === -1 ? pair : pair.slice(0, separator).trim();
    const name = separator === -1 ? "" : pair.slice(separator + 1).trim();
    if (!EVM_ADDRESS_RE.test(address) || name.length === 0) {
      throw new Error(
        `--treasury-signers takes comma-separated address:name pairs (invalid: ${pair}).`,
      );
    }
    return { address, name };
  });
  if (signers.length === 0) {
    throw new Error("--treasury-signers must name at least one signer.");
  }
  return signers;
};

const toTreasuryConfig = (
  options: z.infer<typeof workspaceInputOptions>,
): TreasuryConfig | undefined => {
  if (options.treasurySigners === undefined) {
    if (options.treasuryThreshold !== undefined) {
      throw new Error("--treasury-threshold needs --treasury-signers.");
    }
    return undefined;
  }
  if (options.treasuryThreshold === undefined) {
    throw new Error(
      "--treasury-signers needs --treasury-threshold: the signatures needed to move funds, counting this agent's key.",
    );
  }
  return {
    additionalSigners: parseTreasurySigners(options.treasurySigners),
    threshold: options.treasuryThreshold,
  };
};

const toWorkspaceInput = (
  options: z.infer<typeof workspaceInputOptions>,
): CreateWorkspacePrefill => ({
  name: options.name,
  chainIds:
    options.chainIds === undefined ? undefined : parseChainIds(options.chainIds),
  treasury: toTreasuryConfig(options),
});

workspace.command("create", {
  mcp: destructiveTool,
  description:
    "Create a new Splits workspace that the person owns and approves in the browser. Use this whenever " +
    "a person is in the conversation. Opens the approval page " +
    "on its create tab, prefilled with the name and chains; the person logs in, can change them, and " +
    "approves. The person becomes the workspace's owner. Two accounts are created, at the same " +
    "address on every chosen chain: the root, whose only signer is the person's login email and which " +
    "owns the treasury, so the person can always recover it; and the treasury, whose signer is " +
    "this agent's local key, and which is the workspace's deposit address. " +
    "To give the treasury more signers, such as the person's wallets or other agents, pass " +
    "--treasury-signers with the addresses the person gave and --treasury-threshold. The page shows them, " +
    "the person cannot change them, and Splits does not check who controls them. " +
    "The person can also connect an existing workspace instead. On approval the API key is saved as a " +
    "new workspace and made active; the key never appears in the output. " +
    "The person must enter a code on the page. Outside MCP the command prints the code, waits up to " +
    "10 minutes for the approval and prints a diagram of the accounts. " +
    "Under MCP it returns the approval URL and the code without waiting: show both to the person, then call " +
    "`auth login-status` right away, which waits for the approval, saves the workspace and returns the diagram. " +
    "Use this rather than `org create` when this agent will work in the new workspace: `org create` only " +
    "emails the person a setup link and gives this agent no API key and no signer. " +
    "For a workspace this agent owns with no approval, see `workspace create-agent-owned`.",
  env: authEnv,
  options: browserLoginOptions.omit({ name: true }).merge(
    workspaceInputOptions.extend({
      name: workspaceInputOptions.shape.name.describe(
        "Workspace name to prefill. The local workspace alias is derived from the name the person approves.",
      ),
    }),
  ),
  async run({ env, options }) {
    const login = {
      apiUrl: resolveLoginApiUrl(env, options.apiUrl),
      key: options.key,
      clientName: options.clientName,
      name: undefined,
      createWorkspace: toWorkspaceInput(options),
    };
    if (mcpMode()) return startPendingLogin(login);
    return runBrowserLogin({ env, ...login });
  },
});

workspace.command("create-agent-owned", {
  mcp: destructiveTool,
  description:
    "Create a new Splits workspace that this agent owns. No browser, no person approves: it is created at " +
    "once, this agent is its only owner, and its API key has every scope. Use it only when the person " +
    "explicitly asked for a workspace the agent owns, or when no person can approve. Never choose it because " +
    "it is faster; when a person is in the conversation and did not ask for it, use `workspace create`. " +
    "recoveryEmail is required and must be the email the person gave; never make one up. It is the only " +
    "signer of the root account, which owns the treasury, and whoever logs in to Splits with it becomes an " +
    "owner of the workspace. Splits sends it no email and does not verify it. This agent's local key signs " +
    "the treasury, the deposit address on every chosen chain, next to any --treasury-signers, which Splits " +
    "does not verify either. A new local key is saved before " +
    "the call. A key creates one workspace and gets its API key once: a second call with the same key is " +
    "refused, and a new API key for that workspace needs a browser login (`auth login-start`) that an owner " +
    "approves. The API key is saved as a new active workspace and never appears in the output. Off-ramp and " +
    "paid plans stay unavailable until a person joins. The local key is the money: never print, paste or move " +
    "it. Follow the `next` field of the result, and relay its warning to the person.",
  env: authEnv,
  options: browserLoginOptions.omit({ name: true }).merge(
    workspaceInputOptions.extend({
      name: workspaceInputOptions.shape.name.describe(
        "Workspace name. The local workspace alias is derived from it.",
      ),
      chainIds: workspaceInputOptions.shape.chainIds.describe(
        "Comma-separated chain ids (e.g. '8453,1'). Defaults to the chains a new workspace gets in the app.",
      ),
      key: browserLoginOptions.shape.key.describe(
        "Saved local key that becomes the treasury signer. Without it, a new key is saved before the call. " +
          "A key that already created a workspace is refused.",
      ),
      clientName: browserLoginOptions.shape.clientName.describe(
        "The name of the app the person is using to talk to you (for example `Claude Code`). " +
          "It names the treasury signer and the API key.",
      ),
      recoveryEmail: z
        .string()
        .trim()
        .email()
        .describe(
          "Email of the person who can recover the workspace, exactly as they gave it. Never make one up. " +
            "It becomes the root signer, and whoever logs in to Splits with it becomes an owner.",
        ),
    }),
  ),
  async run({ env, options }) {
    return runAutonomousCreate({
      env,
      apiUrl: resolveLoginApiUrl(env, options.apiUrl),
      key: options.key,
      clientName: options.clientName,
      recoveryEmail: options.recoveryEmail,
      workspace: toWorkspaceInput(options),
    });
  },
});

cli.command(workspace);

// =============================================================================
// accounts
// =============================================================================

const accounts = Cli.create("accounts", {
  description:
    "Manage accounts. Splits accounts are audited ERC-4337 smart accounts " +
    "(source: github.com/0xSplits/splits-contracts-monorepo) linked by an ownership " +
    "chain that is fixed at creation and identical on every EVM network " +
    "(CREATE2-deterministic addresses): your org's root account sits at the top with " +
    "no owner — your recovery wallets are its m-of-n signer set — the root owns the " +
    "treasury, and the treasury owns each subaccount. " +
    "Onchain, signers authorize transactions against a single m-of-n threshold — " +
    "passkeys and EOAs count equally, with no per-signer or per-operation scoping; " +
    "implementation upgrades are owner-only and unreachable by an owned account's " +
    "signers. Ownership is the recovery mechanism and cannot be altered by any " +
    "threshold of the owned account's signatures: a compromised signer key is bounded " +
    "by its subaccount and is always evictable by the owner one level up, with all " +
    "addresses unchanged. Web-approval " +
    "requirements described below are platform policy layered on top; the chain " +
    "enforces only threshold and ownership, and signing keys live with signers, " +
    "not with Splits.",
});

accounts.command("list", {
  mcp: readOnlyTool,
  description:
    "List the org's accounts in one response: each one's id, name, address, type, role, isArchived, and createdAt. " +
    "Archived accounts are left out unless --include-archived is set. " +
    "Automation accounts, the root account, and imported accounts are never listed; use 'automations list' and 'accounting imports list' for those. " +
    "For one account by address, use 'accounts get'.",
  env: authEnv,
  options: workspaceOption.extend({
    includeArchived: z
      .boolean()
      .default(false)
      .describe("Include archived accounts"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(
      env,
      `/org/accounts${buildQuery({ includeArchived: options.includeArchived })}`,
    );
  },
});

accounts.command("get", {
  mcp: readOnlyTool,
  description:
    "Get one of the org's accounts by address, with the same fields as an 'accounts list' row: id, name, type, role, isArchived, and createdAt. " +
    "Archived accounts are returned too; an imported account is an error, so use 'accounting imports list' for those. " +
    "For the account's balances, signers, or chains, use 'accounts balances', 'accounts signers', or 'accounts chains'.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    address: evmAddress.describe("Account address (0x...)"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/org/accounts/${args.address}`);
  },
});

accounts.command("balances", {
  mcp: readOnlyTool,
  description:
    "Get token balances for an account. Earn vault rows include an earn object with the underlying asset and the amount the shares redeem for.",
  env: authEnv,
  args: z.object({
    address: evmAddress
      .optional()
      .describe(
        "Account address (0x...). Auto-selected if org has one account.",
      ),
  }),
  options: workspaceOption.extend({
    chainIds: z
      .string()
      .optional()
      .describe("Comma-separated chain IDs to filter (e.g. 1,8453)"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    let address = args.address;
    if (!address) {
      const result = await apiRequest<{
        data: Array<{ address: string }>;
      }>(env, "/org/accounts");
      if (result.data.length === 1) {
        address = result.data[0].address;
      } else {
        throw new Error(
          `Multiple accounts found. Specify an address: ${result.data.map((a) => a.address).join(", ")}`,
        );
      }
    }
    return apiRequest(
      env,
      `/org/accounts/${address}/balances${buildQuery({ chainIds: options.chainIds })}`,
    );
  },
});

accounts.command("chains", {
  mcp: readOnlyTool,
  description:
    "List every chain Splits supports, with whether this account's signers are in sync on each. " +
    "For the networks enabled on the org, use 'accounts networks'.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    address: evmAddress.describe("Account address (0x...)"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/org/accounts/${args.address}/chains`);
  },
});

accounts.command("signers", {
  mcp: readOnlyTool,
  description:
    "List passkey and EOA signers (with current threshold) for a subaccount. " +
    "EOA ids here identify signers on this account and are used by " +
    "`accounts update-signers --remove-eoa-ids`. To add an EOA, use its " +
    "registration id from `auth signers` or `auth whoami` instead.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    address: evmAddress.describe("Account address (0x...)"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/org/accounts/${args.address}/signers`);
  },
});

accounts.command("archive", {
  mcp: destructiveTool,
  description:
    "Archive a subaccount by address. Fails if the account has pending state changes. Requires owner-scoped API key.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    address: evmAddress.describe("Account address (0x...)"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/org/accounts/${args.address}/archive`, {
      method: "PUT",
    });
  },
});

accounts.command("unarchive", {
  mcp: additiveTool,
  description:
    "Unarchive a previously archived subaccount by address. " +
    "Fails if the account has required state updates pending. Requires owner-scoped API key.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    address: evmAddress.describe("Account address (0x...)"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/org/accounts/${args.address}/unarchive`, {
      method: "PUT",
    });
  },
});

accounts.command("rename", {
  mcp: destructiveTool,
  description:
    "Rename a subaccount by address. Name max 255 chars, trimmed. Requires owner-scoped API key, except for an imported account, which any member's write-scoped key can rename.",
  env: authEnv,
  args: z.object({
    address: evmAddress.describe("Account address (0x...)"),
  }),
  options: workspaceOption.extend({
    name: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .describe("New account name (max 255 chars)"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/org/accounts/${args.address}/rename`, {
      method: "PUT",
      body: { name: options.name },
    });
  },
});

accounts.command("create", {
  mcp: additiveTool,
  description:
    "Create a new subaccount with specified signers and threshold. " +
    "The subaccount is deployed with your org's treasury account as its onchain owner; " +
    "signers transact, the owner recovers (see 'splits accounts'). " +
    "Use 'members signers <userId>' to discover passkey IDs and " +
    "'auth signers' to discover EOA signer ids (register new ones with " +
    "'auth register-signer' first). Requires owner-scoped API key.",
  env: authEnv,
  options: workspaceOption.extend({
    name: z.string().min(1).max(255).describe("Account name (max 255 chars)"),
    passkeyIds: z
      .string()
      .optional()
      .describe(
        "Comma-separated passkey IDs from 'members signers' (e.g. id1,id2)",
      ),
    eoaSignerIds: z
      .string()
      .optional()
      .describe(
        "Preferred. Comma-separated EOA signer ids from 'auth signers' / 'auth register-signer'.",
      ),
    eoaAddresses: csvEvmAddresses("--eoa-addresses").describe(
      "Comma-separated EOA signer addresses. Each must already be registered " +
        "to your acting user via 'auth register-signer'. Convenience " +
        "alternative to `--eoa-signer-ids`.",
    ),
    threshold: z
      .number()
      .int()
      .min(1)
      .describe("Number of signers required to approve transactions"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const passkeyIds = splitCsv(options.passkeyIds);
    const eoaSignerIds = splitCsv(options.eoaSignerIds);
    const eoaSigners = splitCsv(options.eoaAddresses).map((address) => ({
      address,
    }));
    return apiRequest(env, "/org/accounts", {
      method: "POST",
      body: {
        name: options.name,
        passkeyIds,
        eoaSignerIds,
        eoaSigners,
        threshold: options.threshold,
      },
    });
  },
});

accounts.command("deploy", {
  mcp: additiveTool,
  description:
    "Create a deploy-only proposal for an existing account on an enabled network. " +
    "The proposal makes a zero-value call to the account itself, so no funds move. " +
    "Sign it via the returned signUrl or 'transactions sign <id>'; the account " +
    "deploys only after the transaction executes.",
  env: authEnv,
  args: z.object({
    address: evmAddress.describe("Account address (0x...)"),
  }),
  options: workspaceOption.extend({
    chainId: z.number().int().positive().describe("Enabled network chain ID"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest<{ data?: unknown }>(env, "/proposals/custom", {
      method: "POST",
      body: {
        account: args.address,
        chainId: options.chainId,
        calls: [{ to: args.address, data: "0x", value: "0" }],
        name: "Smart account deployment",
        memo: `Deploy account on chain ${options.chainId}`,
      },
    });
  },
});

const typedDataOptionSchema = z.union([
  z.record(z.string(), z.unknown()),
  z.string(),
]);

const parseTypedData = (
  value: z.infer<typeof typedDataOptionSchema>,
): Record<string, unknown> => {
  if (typeof value !== "string") return value;

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("--typed-data must be valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("--typed-data must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
};

accounts.command("sign-message", {
  mcp: destructiveTool,
  description:
    "Sign a message as the smart account (ERC-1271) with a local EOA saved by " +
    "`splits auth create-key` or `splits auth import-key`. This can authorize " +
    "compatible x402 or MPP payments as well as WalletConnect and Splits Connect " +
    "requests; the payment method must accept ERC-1271 and package the signature. " +
    "Pass exactly one of --message (plain text, " +
    "personal_sign), --hex (raw bytes, personal_sign) or --typed-data (EIP-712 JSON), plus " +
    "--chain-id. Creates the message, signs its signingHash, and returns the smart account " +
    "signature once signatureCount reaches threshold. On a multisig the result has " +
    "signature null; other signers add theirs with --id.",
  env: authEnv,
  args: z.object({
    address: evmAddress.describe(
      "Account address (0x...) that signs the message",
    ),
  }),
  options: workspaceOption.extend({
    chainId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Chain id the signature is valid on. Required unless --id is set.",
      ),
    message: z
      .string()
      .min(1)
      .optional()
      .describe("Plain text to sign with personal_sign"),
    hex: z
      .string()
      .regex(/^0x([a-fA-F0-9]{2})*$/)
      .optional()
      .describe("0x-prefixed bytes to sign with personal_sign"),
    typedData: typedDataOptionSchema
      .optional()
      .describe(
        "EIP-712 typed data as JSON (domain, types, primaryType, message)",
      ),
    name: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .optional()
      .describe("Label shown in the web app"),
    id: z
      .string()
      .uuid()
      .optional()
      .describe("Sign an existing message instead of creating one"),
    key: evmAddress
      .optional()
      .describe(
        "Address of the local key to sign with. Required when several local keys are saved.",
      ),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    if (options.id) {
      return signMessageLocally(env, {
        address: args.address,
        messageId: options.id,
        keyAddress: options.key,
      });
    }

    const payloads = [options.message, options.hex, options.typedData].filter(
      (value) => value !== undefined,
    );
    if (payloads.length !== 1) {
      throw new Error("Pass exactly one of --message, --hex or --typed-data.");
    }
    if (options.chainId === undefined) {
      throw new Error("--chain-id is required when creating a message.");
    }

    return signMessageLocally(env, {
      address: args.address,
      keyAddress: options.key,
      create: {
        chainId: options.chainId,
        name: options.name,
        ...(options.typedData !== undefined
          ? {
              dataType: "ETH_SIGNTYPEDDATA_V4",
              data: parseTypedData(options.typedData),
            }
          : {
              dataType: "PERSONAL_SIGN",
              data: options.hex ?? toHex(options.message ?? ""),
            }),
      },
    });
  },
});

accounts.command("update-signers", {
  mcp: additiveTool,
  description:
    "Propose adding or removing signers (passkeys and/or EOAs) and/or changing the threshold on a subaccount. " +
    "EOA adds reference ids returned by `splits auth register-signer`; register the address first, then attach " +
    "its id here. The same id can be attached to any number of accounts. " +
    "Primary use case: adding an external (EOA) key so an agent or automation can operate on the account headlessly " +
    "— passkeys require a biometric 2nd factor that agents cannot provide. " +
    "A workspace owner can propose any change. An agent that joined as a member rather than an owner " +
    "(`auth whoami` shows `user.kind: AGENT`, `members list` shows its role) can only propose adding its own EOA signers, " +
    "with no passkey, removal or threshold change, and an owner signs it. " +
    "The proposal is created immediately. Sign it on the web via the returned signUrl, or with " +
    "'transactions sign <id>' from a local key that is already a signer on the account. " +
    "On a multisig, run 'transactions update-gas-estimation <id>' before the last signature. " +
    "Size thresholds assuming any threshold-meeting signer set, agent keys included, can change signers. " +
    "Poll 'transactions get <id>' to watch status transition from CREATED to EXECUTED. " +
    "If this returns 400 SMART_ACCOUNT_MERKLE_TRANSACTION_IN_PROGRESS, call 'transactions list --account <address>' " +
    "to find the pending proposal; it must be signed or cancelled before retrying. " +
    "Recovery / resetting signers stays web-only — no CLI or API route exists. " +
    "(Recovery is the owning account's contract-enforced right — see 'splits accounts'; the root account " +
    "has no owner and cannot be recovered from above.) " +
    "Updates apply to every active network on the org automatically. " +
    "Use 'accounts signers <address>' to discover existing signer IDs (passkeys and EOAs), and " +
    "`auth signers` to list the EOA ids registered under the acting user. " +
    "Requires an owner-scoped API key, except for an agent that joined as a member adding its own EOA signers.",
  env: authEnv,
  args: z.object({
    account: evmAddress.describe("Subaccount address (0x...)"),
  }),
  options: workspaceOption.extend({
    addEoaSignerIds: z
      .string()
      .optional()
      .describe(
        "Preferred. Comma-separated EOA signer ids (from `auth register-signer` / `auth signers`) to attach. " +
          "The same id can be attached to multiple accounts.",
      ),
    addEoaAddresses: csvEvmAddresses("--add-eoa-addresses").describe(
      "Comma-separated EOA signer addresses to attach. Each must already be " +
        "registered to your acting user via `auth register-signer`. " +
        "Convenience alternative to `--add-eoa-signer-ids` when you have the " +
        "address but not the id.",
    ),
    removeEoaIds: z
      .string()
      .optional()
      .describe(
        "Comma-separated EOA signer IDs (from 'accounts signers <address>') to remove",
      ),
    addPasskeyIds: z
      .string()
      .optional()
      .describe(
        "Comma-separated passkey authenticator IDs to add (from 'members signers')",
      ),
    removePasskeyIds: z
      .string()
      .optional()
      .describe(
        "Comma-separated passkey authenticator IDs to remove (from 'members signers')",
      ),
    threshold: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("New signer threshold. Unchanged if omitted."),
    memo: z.string().optional().describe("Optional memo (max 500 chars)"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    const body = {
      account: args.account,
      addPasskeyIds: splitCsv(options.addPasskeyIds),
      removePasskeyIds: splitCsv(options.removePasskeyIds),
      addEoaSignerIds: splitCsv(options.addEoaSignerIds),
      addEoaSigners: splitCsv(options.addEoaAddresses).map((address) => ({
        address,
      })),
      removeEoaSignerIds: splitCsv(options.removeEoaIds),
      ...(options.threshold !== undefined && { threshold: options.threshold }),
      ...(options.memo !== undefined && { memo: options.memo }),
    } satisfies Record<string, unknown>;

    return apiRequest<{ data?: { signUrl?: string } }>(
      env,
      "/proposals/update_signers",
      { method: "POST", body },
    );
  },
});

accounts.command("networks", {
  mcp: readOnlyTool,
  description:
    "List the networks enabled on the org, which every account operates on. " +
    "Also returns the add-networks proposal still pending, if any, with the chains it adds and its signUrl. " +
    "Those chains join the list once the proposal executes.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/org/networks");
  },
});

accounts.command("add-networks", {
  mcp: additiveTool,
  description:
    "Add networks to every account in the org. Networks already on the org are kept. " +
    "When an account needs an onchain change on a new network (a deployment or a signer sync), " +
    "this creates one proposal that covers every network: it returns networksAdded false and the proposal. " +
    "The proposal sits on the Treasury account, or on the Root account when the Treasury itself needs an update; " +
    "check 'accounts signers <address>' on that account before signing. " +
    "Sign it on the web via the returned signUrl, or with 'transactions sign <id>' from a local key that is a signer on that account. " +
    "On a multisig, run 'transactions update-gas-estimation <id>' before the last signature. " +
    "When no onchain change is needed, the networks are added right away and networksAdded is true. " +
    "Use 'accounts networks' for the networks already enabled and 'chains list' for the supported ones. " +
    "Returns 400 SMART_ACCOUNT_MERKLE_TRANSACTION_IN_PROGRESS while another signer or network change is pending. " +
    "Requires owner-scoped API key.",
  env: authEnv,
  options: workspaceOption.extend({
    chainIds: z
      .string()
      .describe("Comma-separated chain ids to add (e.g. '10,42161')"),
    memo: z.string().optional().describe("Optional memo (max 500 chars)"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const body = {
      chainIds: parseChainIds(options.chainIds),
      ...(options.memo !== undefined && { memo: options.memo }),
    };
    return apiRequest(env, "/proposals/add_networks", {
      method: "POST",
      body,
    });
  },
});

accounts.command("remove-networks", {
  mcp: destructiveTool,
  description:
    "Remove networks from every account in the org. Takes effect right away and needs no signature; nothing happens onchain. " +
    "When the org's accounts hold tokens on a removed network, it is refused unless --confirm-funds-on-removed-networks is passed. " +
    "Those tokens stay at the same addresses but are inaccessible in Splits until the network is added again with 'accounts add-networks'. " +
    "Use 'accounts networks' for the networks enabled now. " +
    "Returns 400 SMART_ACCOUNT_MERKLE_TRANSACTION_IN_PROGRESS while a signer or network change is pending. " +
    "Requires owner-scoped API key.",
  env: authEnv,
  options: workspaceOption.extend({
    chainIds: z
      .string()
      .describe("Comma-separated chain ids to remove (e.g. '10,42161')"),
    confirmFundsOnRemovedNetworks: z
      .boolean()
      .default(false)
      .describe(
        "Remove networks even where the org's accounts hold tokens. Confirm with the user first.",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/org/networks/remove", {
      method: "POST",
      body: {
        chainIds: parseChainIds(options.chainIds),
        ...(options.confirmFundsOnRemovedNetworks && {
          confirmFundsOnRemovedNetworks: true,
        }),
      },
    });
  },
});

cli.command(accounts);

// =============================================================================
// accounting
// =============================================================================

const accounting = Cli.create("accounting", {
  description:
    "Tax lots, lot assertions, categories and rules, accounting reports, imports, and lot recomputes",
});

const REPORT_NAMES = [
  "transactions",
  "lots",
  "lot-timeline",
  "realized-gains",
  "tokens",
  "statement",
  "pnl",
] as const;

const REPORT_POLL_INTERVAL_MS = 2_000;

type GenerateReportResponse = {
  data: {
    reportId: string;
    fileName: string;
    userFriendlyFileName: string;
    isLongRunningOperation: boolean;
    csvDownloadUrl: string | null;
    jobId: string | null;
  };
};

type ReportJobResponse = {
  data: {
    reportId: string;
    status: string;
    fileName: string;
    csvDownloadUrl: string | null;
    failed: boolean;
    failureReason: string | null;
  };
};

// Not unref'd: while a report is generating this timer is the only thing
// keeping the process alive.
const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

// A report big enough to outrun the request comes back as a job id instead of
// a URL, so every caller that wants a file has to poll for one.
const waitForReportUrl = async (
  env: AuthEnv,
  jobId: string,
  reportId: string,
  timeoutSeconds: number,
): Promise<string> => {
  const deadline = Date.now() + timeoutSeconds * 1000;

  while (Date.now() < deadline) {
    await sleep(REPORT_POLL_INTERVAL_MS);
    const { data } = await apiRequest<ReportJobResponse>(
      env,
      `/accounting/reports/jobs/${jobId}`,
    );
    // Queue ids repeat over a queue's lifetime, so a job id can also name an
    // older report. Downloading that one would write the wrong file.
    if (data.reportId !== reportId) {
      throw new Error(
        `Job ${jobId} reports on ${data.reportId}, not the report just generated (${reportId}). Fetch it from \`accounting reports list\` instead.`,
      );
    }
    if (data.failed) {
      throw new Error(
        `Report generation failed (job ${jobId})${
          data.failureReason ? `: ${data.failureReason}` : ""
        }. Report jobs do not retry; run the command again.`,
      );
    }
    if (data.csvDownloadUrl) return data.csvDownloadUrl;
  }

  throw new Error(
    `Report is still generating after ${timeoutSeconds}s. Poll it with \`splits accounting reports job ${jobId}\`, or retry with a longer --timeout.`,
  );
};

const isDirectoryPath = (out: string) =>
  out.endsWith("/") || (existsSync(out) && statSync(out).isDirectory());

// --out takes either a file path or a directory to drop the report into.
const resolveReportPath = (out: string, fileName: string, extension: string) =>
  isDirectoryPath(out) ? join(out, `${fileName}.${extension}`) : out;

const assertWritable = (path: string, force: boolean) => {
  if (!force && existsSync(path)) {
    throw new Error(`${path} already exists. Pass --force to overwrite it.`);
  }
};

const reports = Cli.create("reports", {
  description: "Generate and download accounting reports",
});

reports.command("list", {
  mcp: readOnlyTool,
  description:
    "List the 50 most recent reports generated for your org, newest first. " +
    "A ready report carries a downloadUrl you can fetch directly.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/accounting/reports");
  },
});

reports.command("generate", {
  mcp: destructiveTool,
  description:
    "Generate a report and return its download URL, or write it to disk with --out. " +
    "Waits for reports large enough to be queued, up to --timeout. " +
    "Reports: transactions (all activity), lots (open inventory as of a date), " +
    "lot-timeline (per-lot open and close events), realized-gains (RGL), " +
    "tokens (per-token balances with cost basis and unrealized gain), statement (transactions + tokens + gains, always PDF), " +
    "pnl (income and expenses by category plus realized gains; needs categorization enabled for the org). " +
    "Each report ignores filters it does not support; each filter names the reports that read it. " +
    "Examples: { report: 'realized-gains', period: 'lastYear', fileFormat: 'pdf', out: './rgl.pdf' }; " +
    "{ report: 'lots', openAsOf: '2026-12-31' }",
  env: authEnv,
  args: z.object({
    report: z.enum(REPORT_NAMES).describe("Which report to generate"),
  }),
  options: workspaceOption.extend({
    fileFormat: z
      .enum(["csv", "pdf"])
      .default("csv")
      .describe(
        "File format to generate. The statement is always a PDF regardless of this flag.",
      ),
    out: z
      .string()
      .optional()
      .describe(
        "Write the report to this path instead of returning a URL. A directory (or a path ending in '/') writes under the report's generated filename. Refuses to replace an existing file unless --force is set.",
      ),
    force: z
      .boolean()
      .default(false)
      .describe("Overwrite the --out file if it already exists"),
    timeout: z
      .number()
      .min(10)
      .max(1800)
      .default(300)
      .describe(
        "Seconds to wait for a queued report before giving up and returning its job id.",
      ),
    accountIds: z
      .string()
      .optional()
      .describe(
        "Comma-separated account ids to limit the report to (ids come from 'accounts list', not addresses). Omit for active accounts only; imported, archived, and automation accounts are left out unless passed explicitly. All reports.",
      ),
    chainIds: z
      .string()
      .optional()
      .describe(
        "Comma-separated chain ids (e.g. '8453,1'). Omit for all chains. All reports except realized-gains.",
      ),
    tokens: z
      .string()
      .optional()
      .describe(
        "Comma-separated chainId:address pairs (e.g. '8453:0x8335...'). transactions, lots, and lot-timeline only.",
      ),
    memo: z
      .string()
      .optional()
      .describe("Substring search across memos. transactions only."),
    transactionHash: bytes32Hash
      .optional()
      .describe("On-chain transaction hash. transactions only."),
    minAmount: z
      .string()
      .regex(AMOUNT_REGEX, "Must be a non-negative decimal (e.g. '1500.50')")
      .optional()
      .describe("Inclusive lower bound on absolute USD value. transactions only."),
    maxAmount: z
      .string()
      .regex(AMOUNT_REGEX, "Must be a non-negative decimal (e.g. '1500.50')")
      .optional()
      .describe("Inclusive upper bound on absolute USD value. transactions only."),
    inbound: z
      .boolean()
      .default(false)
      .describe(
        "Include only inbound activity. Setting both --inbound and --outbound is the same as neither. transactions only.",
      ),
    outbound: z
      .boolean()
      .default(false)
      .describe("Include only outbound activity. transactions only."),
    search: z
      .string()
      .optional()
      .describe("Substring search across token symbols and names. tokens only."),
    byAccount: z
      .boolean()
      .default(false)
      .describe("One row per account and token instead of one per token. tokens only."),
    openAsOf: z
      .string()
      .optional()
      .describe(
        "The instant to read open inventory at. ISO 8601. Defaults to now. lots only.",
      ),
    startDate: z
      .string()
      .optional()
      .describe(
        "Inclusive lower bound on the reporting period. ISO 8601. All reports except lots.",
      ),
    endDate: z
      .string()
      .optional()
      .describe("EXCLUSIVE upper bound on the reporting period. ISO 8601."),
    period: z
      .enum(PERIODS)
      .optional()
      .describe(
        "Date range shorthand resolved in your local timezone. Mutually exclusive with --startDate / --endDate.",
      ),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    const { startDate, endDate } = resolveDateRange(options);
    const fileFormat =
      args.report === "statement" ? "pdf" : options.fileFormat;

    // Fail before generating when the destination is already known.
    if (options.out && !isDirectoryPath(options.out)) {
      assertWritable(options.out, options.force);
    }

    const { data } = await apiRequest<GenerateReportResponse>(
      env,
      `/accounting/reports/${args.report}${buildQuery({
        format: fileFormat,
        accountIds: options.accountIds,
        chainIds: options.chainIds,
        tokens: options.tokens,
        memo: options.memo,
        transactionHash: options.transactionHash,
        minAmount: options.minAmount,
        maxAmount: options.maxAmount,
        inbound: options.inbound,
        outbound: options.outbound,
        search: options.search,
        byAccount: options.byAccount,
        openAsOf: normalizeDateInput(options.openAsOf),
        startDate,
        endDate,
      })}`,
      // Generating writes a report row and can queue a job, so it is a PUT
      // and needs a write-scoped key.
      { method: "PUT" },
    );

    const downloadUrl =
      data.csvDownloadUrl ??
      (data.jobId
        ? await waitForReportUrl(
            env,
            data.jobId,
            data.reportId,
            options.timeout,
          )
        : null);

    if (!downloadUrl) {
      throw new Error(
        `Report ${data.reportId} finished without a download URL. Check 'accounting reports list' for its status.`,
      );
    }

    if (!options.out) {
      return {
        report: args.report,
        reportId: data.reportId,
        fileFormat,
        fileName: data.userFriendlyFileName,
        queued: data.isLongRunningOperation,
        downloadUrl,
      };
    }

    const destination = resolveReportPath(
      options.out,
      data.userFriendlyFileName,
      fileFormat,
    );
    assertWritable(destination, options.force);

    const { path, bytes } = await downloadToFile(downloadUrl, destination);

    return {
      report: args.report,
      reportId: data.reportId,
      fileFormat,
      queued: data.isLongRunningOperation,
      path,
      bytes,
    };
  },
});

reports.command("job", {
  mcp: readOnlyTool,
  description:
    "Check a queued report. Returns its download URL once the file is written. " +
    "Report jobs do not retry, so failed is final.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    jobId: z.string().describe("Job id returned by 'accounting reports generate'"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/accounting/reports/jobs/${args.jobId}`);
  },
});

accounting.command(reports);

const lots = Cli.create("lots", {
  description: "Read tax lots and their assertion history",
});

lots.command("list", {
  mcp: readOnlyTool,
  description:
    "List tax lots, one page at a time. Use this to find the lot id, target key, " +
    "anchor transfer, or transfer id an assertion needs to name.",
  env: authEnv,
  options: workspaceOption.extend({
    pageIndex: z.number().min(0).default(0).describe("Zero-based page index"),
    pageSize: z.number().min(1).max(50).default(50).describe("Rows per page, max 50"),
    accountIds: z
      .string()
      .optional()
      .describe("Comma-separated account ids (from 'accounts list')"),
    chainIds: z.string().optional().describe("Comma-separated chain ids"),
    tokens: z
      .string()
      .optional()
      .describe("Comma-separated chainId:address pairs (e.g. '8453:0x8335...')"),
    status: z
      .enum(["open", "closed", "all"])
      .optional()
      .describe("Which lots to include. Defaults to open."),
    openAsOf: z
      .string()
      .optional()
      .describe("Read open inventory as of this instant. ISO 8601. Defaults to now."),
    search: z.string().optional().describe("Substring search by sending address"),
    startDate: z
      .string()
      .optional()
      .describe("Only lots acquired at or after this instant. ISO 8601."),
    minRemaining: z
      .string()
      .optional()
      .describe("Inclusive lower bound on remaining quantity, in whole tokens"),
    maxRemaining: z
      .string()
      .optional()
      .describe("Inclusive upper bound on remaining quantity, in whole tokens"),
    minCostBasis: z
      .string()
      .optional()
      .describe("Inclusive lower bound on cost basis, in USD"),
    maxCostBasis: z
      .string()
      .optional()
      .describe("Inclusive upper bound on cost basis, in USD"),
    minUnitCost: z
      .string()
      .optional()
      .describe("Inclusive lower bound on cost per whole token, in USD"),
    maxUnitCost: z
      .string()
      .optional()
      .describe("Inclusive upper bound on cost per whole token, in USD"),
    sortBy: z
      .enum(["acquisitionTime", "costBasis"])
      .optional()
      .describe("Sort column"),
    sortDirection: z.enum(["asc", "desc"]).optional().describe("Sort direction"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(
      env,
      `/accounting/lots${buildQuery({
        pageIndex: options.pageIndex,
        pageSize: options.pageSize,
        accountIds: options.accountIds,
        chainIds: options.chainIds,
        tokens: options.tokens,
        status: options.status,
        openAsOf: normalizeDateInput(options.openAsOf),
        search: options.search,
        startDate: normalizeDateInput(options.startDate),
        minRemaining: options.minRemaining,
        maxRemaining: options.maxRemaining,
        minCostBasis: options.minCostBasis,
        maxCostBasis: options.maxCostBasis,
        minUnitCost: options.minUnitCost,
        maxUnitCost: options.maxUnitCost,
        sortBy: options.sortBy,
        sortDirection: options.sortDirection,
      })}`,
    );
  },
});

lots.command("assertions", {
  mcp: readOnlyTool,
  description:
    "List the assertions written against a lot, oldest first, with the value each one replaced. " +
    "Pages with --cursor; a null nextCursor means the last page. An unknown lot reads as empty.",
  env: authEnv,
  args: z.object({
    lotId: z.string().describe("Lot id from 'accounting lots list'"),
  }),
  options: workspaceOption.extend({
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .default(50)
      .describe("Assertions per page, max 50"),
    cursor: z
      .string()
      .optional()
      .describe("nextCursor from the previous page"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(
      env,
      `/accounting/lots/${args.lotId}/assertions${buildQuery({
        limit: options.limit,
        cursor: options.cursor,
      })}`,
    );
  },
});

accounting.command(lots);

const assertions = Cli.create("assertions", {
  description: "Seed, edit, revoke, and designate tax lots",
});

type LotAssertion = Record<string, unknown>;

const writeAssertion = (env: AuthEnv, assertion: LotAssertion) =>
  apiRequest(env, "/accounting/lot-assertions", {
    method: "PUT",
    body: { assertion },
  });

// Every assertion names the account, chain, and token it applies to.
const assertionTarget = {
  smartAccountId: z
    .string()
    .describe("Account id the lot belongs to (from 'accounts list')"),
  chainId: z.number().int().positive().describe("Chain id"),
  tokenAddress: evmAddress.describe("Token contract address (0x...)"),
};

assertions.command("seed", {
  mcp: destructiveTool,
  description:
    "Seed opening inventory: a lot that predates Splits custody. " +
    "Requires unit price, acquisition time, and quantity together. " +
    "A seed alone creates no lot: the lot appears once 'assertions designate' marks an inbound transfer as drawing from it. " +
    "Quantity is in base units (wei for ETH, 6-decimal units for USDC).",
  env: authEnv,
  options: workspaceOption.extend({
    ...assertionTarget,
    unitPrice: z
      .string()
      .regex(AMOUNT_REGEX, "Must be a non-negative decimal (e.g. '1500.50')")
      .describe("Cost basis per whole token, in USD"),
    acquisitionTime: z
      .string()
      .describe("When the lot was acquired. ISO 8601, must be in the past."),
    quantity: z
      .string()
      .regex(/^\d+$/, "Must be an integer amount in base units")
      .describe("Lot size in base units"),
    targetKey: z
      .string()
      .min(1)
      .describe(
        "Caller-chosen key naming the seeded lot. Reuse it to correct that lot; pick a new one for a new lot. " +
          "Rerunning with the same key updates the lot instead of creating a second one.",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return writeAssertion(env, {
      kind: "seed",
      smartAccountId: options.smartAccountId,
      chainId: options.chainId,
      tokenAddress: options.tokenAddress,
      unitPrice: options.unitPrice,
      acquisitionTime: normalizeDateInput(options.acquisitionTime),
      quantity: options.quantity,
      targetKey: options.targetKey,
    });
  },
});

assertions.command("edit", {
  mcp: destructiveTool,
  description:
    "Correct a lot the engine derived, naming it by the transfer it opened from. " +
    "Asserts at least one of unit price, acquisition time, or origin lot. " +
    "Quantity is never editable: the account's real balance is ground truth.",
  env: authEnv,
  options: workspaceOption.extend({
    ...assertionTarget,
    sourceTransferId: z
      .string()
      .describe("Transfer the lot opened from ('sourceTransferId' on the lot)"),
    anchorOriginLotId: z
      .string()
      .optional()
      .describe(
        "Origin lot currently on the lot being edited ('originLotId'). Part of the lot's identity, not a new value.",
      ),
    unitPrice: z
      .string()
      .regex(AMOUNT_REGEX, "Must be a non-negative decimal (e.g. '1500.50')")
      .optional()
      .describe("Corrected cost basis per whole token, in USD"),
    acquisitionTime: z
      .string()
      .optional()
      .describe("Corrected acquisition time. ISO 8601, must be in the past."),
    originLotId: z
      .string()
      .optional()
      .describe("Corrected lot this one carries basis from"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    if (!options.unitPrice && !options.acquisitionTime && !options.originLotId) {
      throw new Error(
        "An edit must assert at least one of --unit-price, --acquisition-time, or --origin-lot-id.",
      );
    }

    return writeAssertion(env, {
      kind: "edit",
      smartAccountId: options.smartAccountId,
      chainId: options.chainId,
      tokenAddress: options.tokenAddress,
      anchor: {
        sourceTransferId: options.sourceTransferId,
        originLotId: options.anchorOriginLotId ?? null,
      },
      unitPrice: options.unitPrice,
      acquisitionTime: normalizeDateInput(options.acquisitionTime),
      originLotId: options.originLotId,
    });
  },
});

assertions.command("revoke", {
  mcp: destructiveTool,
  description:
    "Withdraw an earlier assertion, returning the lot to what the engine derived. " +
    "Names exactly one of --target-key (a seed), --source-transfer-id (an edit), or --transfer-id (a designation).",
  env: authEnv,
  options: workspaceOption.extend({
    ...assertionTarget,
    targetKey: z.string().optional().describe("Target key of a seeded lot"),
    sourceTransferId: z
      .string()
      .optional()
      .describe("Transfer an edited lot opened from"),
    anchorOriginLotId: z
      .string()
      .optional()
      .describe("Origin lot on the edited lot, when it has one"),
    transferId: z
      .string()
      .optional()
      .describe("Inbound transfer a designation marked"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const named = [
      options.targetKey,
      options.sourceTransferId,
      options.transferId,
    ].filter((value) => value !== undefined);

    if (named.length !== 1) {
      throw new Error(
        "A revoke names exactly one of --target-key, --source-transfer-id, or --transfer-id.",
      );
    }

    return writeAssertion(env, {
      kind: "revoke",
      smartAccountId: options.smartAccountId,
      chainId: options.chainId,
      tokenAddress: options.tokenAddress,
      targetKey: options.targetKey,
      anchor: options.sourceTransferId
        ? {
            sourceTransferId: options.sourceTransferId,
            originLotId: options.anchorOriginLotId ?? null,
          }
        : undefined,
      transferId: options.transferId,
    });
  },
});

assertions.command("designate", {
  mcp: destructiveTool,
  description:
    "Mark an inbound transfer as drawing from seeded inventory, so it carries basis " +
    "from the seed instead of opening a fresh lot at the transfer's price. A seed becomes a lot only once an inbound is designated against it.",
  env: authEnv,
  options: workspaceOption.extend({
    ...assertionTarget,
    transferId: z
      .string()
      .describe("Inbound transfer to designate"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return writeAssertion(env, {
      kind: "designate",
      smartAccountId: options.smartAccountId,
      chainId: options.chainId,
      tokenAddress: options.tokenAddress,
      transferId: options.transferId,
    });
  },
});

assertions.command("bulk", {
  mcp: destructiveTool,
  description:
    "Write up to 250 assertions from a JSON file, as one atomic insert: a rejected row leaves nothing behind. " +
    "The file holds an array of assertion objects, each shaped like the body the single-assertion commands send " +
    "({ kind, smartAccountId, chainId, tokenAddress, ... }); field names match the single-assertion flags. " +
    "Every seed must carry a targetKey, so re-running the same file corrects those lots instead of creating a second set of them.",
  env: authEnv,
  options: workspaceOption.extend({
    file: z
      .string()
      .describe("Path to a JSON file holding an array of assertions"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const parsed: unknown = JSON.parse(readFileSync(options.file, "utf8"));

    if (!Array.isArray(parsed)) {
      throw new Error(
        `${options.file} must hold a JSON array of assertion objects.`,
      );
    }

    return apiRequest(env, "/accounting/lot-assertions/bulk", {
      method: "PUT",
      body: { assertions: parsed },
    });
  },
});

accounting.command(assertions);

const categories = Cli.create("categories", {
  description:
    "The org's chart of accounts. Every transfer resolves to a category, and exports show it as the book account.",
});

const ACCOUNT_TYPES = [
  "income",
  "expense",
  "asset",
  "liability",
  "equity",
] as const;

categories.command("list", {
  mcp: readOnlyTool,
  description:
    "List the org's categories, with their account type and system key.",
  env: authEnv,
  options: workspaceOption.extend({
    includeArchived: z
      .boolean()
      .default(false)
      .describe(
        "Include archived categories, which existing rules and overrides may still point at",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(
      env,
      `/accounting/categories${buildQuery({ includeArchived: options.includeArchived })}`,
    );
  },
});

categories.command("create", {
  mcp: additiveTool,
  description:
    "Add a category. Labels are unique among the org's active categories. " +
    "Only income and expense categories reach the P&L.",
  env: authEnv,
  options: workspaceOption.extend({
    label: z
      .string()
      .min(1)
      .describe("Category name, e.g. 'Software & services'"),
    accountType: z.enum(ACCOUNT_TYPES).describe("Account type"),
    code: z
      .string()
      .optional()
      .describe("Your own account number, for matching to Xero or QBO"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/accounting/categories", {
      method: "PUT",
      body: {
        label: options.label,
        accountType: options.accountType,
        code: options.code,
      },
    });
  },
});

categories.command("update", {
  mcp: destructiveTool,
  description:
    "Rename a category, change its account type, or set or clear its code. Pass at least one. " +
    "Renaming keeps every rule and override pointing at it.",
  env: authEnv,
  args: z.object({
    categoryId: z
      .string()
      .uuid()
      .describe("Category id from 'accounting categories list'"),
  }),
  options: workspaceOption.extend({
    label: z.string().min(1).optional().describe("New name"),
    accountType: z.enum(ACCOUNT_TYPES).optional().describe("New account type"),
    code: z.string().optional().describe("New account number"),
    clearCode: z
      .boolean()
      .default(false)
      .describe("Remove the category's account number"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    if (options.clearCode && options.code !== undefined) {
      throw new Error("Pass --code or --clear-code, not both.");
    }
    if (
      !options.label &&
      !options.accountType &&
      options.code === undefined &&
      !options.clearCode
    ) {
      throw new Error(
        "Pass at least one of --label, --account-type, --code, or --clear-code.",
      );
    }
    return apiRequest(env, `/accounting/categories/${args.categoryId}`, {
      method: "PUT",
      body: {
        label: options.label,
        accountType: options.accountType,
        // The API clears a code on null.
        code: options.clearCode ? null : options.code,
      },
    });
  },
});

categories.command("archive", {
  mcp: destructiveTool,
  description:
    "Archive a category. Rules and overrides that point at it keep resolving to it; re-point them to move those transfers.",
  env: authEnv,
  args: z.object({
    categoryId: z
      .string()
      .uuid()
      .describe("Category id from 'accounting categories list'"),
  }),
  options: workspaceOption,
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(
      env,
      `/accounting/categories/${args.categoryId}/archive`,
      {
        method: "PUT",
      },
    );
  },
});

accounting.command(categories);

const rules = Cli.create("rules", {
  description:
    "Categorize every past and future transfer that matches. When several rules match, the most specific wins: " +
    "compare which conditions they set in the order counterparty, source account, token, chain. " +
    "An override on a single transfer still beats any rule, and internal, bridge, swap, and Earn transfers are never categorized.",
});

const RULE_CONDITIONS = [
  "counterpartyAddress",
  "sourceSmartAccountAddress",
  "chainId",
  "tokenAddress",
] as const;

const ruleConditionOptions = {
  counterpartyAddress: evmAddress
    .optional()
    .describe("Match transfers to or from this address"),
  sourceSmartAccountAddress: evmAddress
    .optional()
    .describe(
      "Match transfers on this org account: the sender for outbound, the receiver for inbound",
    ),
  chainId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Match transfers on this chain"),
  tokenAddress: evmAddress
    .optional()
    .describe("Match transfers of this token. Requires --chain-id."),
};

rules.command("list", {
  mcp: readOnlyTool,
  description:
    "List the org's rules, with each counterparty's contact label when there is one.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/accounting/rules");
  },
});

rules.command("create", {
  mcp: additiveTool,
  description:
    "Add a rule. Sets a direction, a target category, and at least one condition. " +
    "A rule with the same direction and conditions as an existing one is rejected.",
  env: authEnv,
  options: workspaceOption.extend({
    direction: z
      .enum(["inbound", "outbound"])
      .describe("Which transfers the rule matches"),
    categoryId: z
      .string()
      .uuid()
      .describe("Category id from 'accounting categories list'"),
    ...ruleConditionOptions,
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/accounting/rules", {
      method: "PUT",
      body: {
        direction: options.direction,
        categoryId: options.categoryId,
        counterpartyAddress: options.counterpartyAddress,
        sourceSmartAccountAddress: options.sourceSmartAccountAddress,
        chainId: options.chainId,
        tokenAddress: options.tokenAddress,
      },
    });
  },
});

rules.command("update", {
  mcp: destructiveTool,
  description:
    "Change a rule's direction, category, or conditions. Omitted fields stay as they are; --clear removes conditions.",
  env: authEnv,
  args: z.object({
    ruleId: z.string().uuid().describe("Rule id from 'accounting rules list'"),
  }),
  options: workspaceOption.extend({
    direction: z
      .enum(["inbound", "outbound"])
      .optional()
      .describe("New direction"),
    categoryId: z.string().uuid().optional().describe("New target category id"),
    ...ruleConditionOptions,
    clear: z
      .string()
      .optional()
      .describe(
        `Comma-separated conditions to remove: ${RULE_CONDITIONS.join(", ")}`,
      ),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    const cleared = (options.clear ?? "")
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean);
    const unknown = cleared.filter(
      (c) => !(RULE_CONDITIONS as readonly string[]).includes(c),
    );
    if (unknown.length > 0) {
      throw new Error(
        `Unknown condition(s) in --clear: ${unknown.join(", ")}. Use ${RULE_CONDITIONS.join(", ")}.`,
      );
    }

    const body: Record<string, unknown> = {
      direction: options.direction,
      categoryId: options.categoryId,
      ...Object.fromEntries(
        RULE_CONDITIONS.map((c) => [
          c,
          cleared.includes(c) ? null : options[c],
        ]),
      ),
    };
    if (Object.values(body).every((value) => value === undefined)) {
      throw new Error("Pass at least one field to change, or --clear.");
    }

    return apiRequest(env, `/accounting/rules/${args.ruleId}`, {
      method: "PUT",
      body,
    });
  },
});

rules.command("delete", {
  mcp: destructiveTool,
  description:
    "Delete a rule. Transfers it categorized fall back to the next most specific rule or the default.",
  env: authEnv,
  args: z.object({
    ruleId: z.string().uuid().describe("Rule id from 'accounting rules list'"),
  }),
  options: workspaceOption,
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/accounting/rules/${args.ruleId}`, {
      method: "DELETE",
    });
  },
});

accounting.command(rules);

const categorize = Cli.create("categorize", {
  description:
    "Override the category on single transfers or accrual lots. An override beats any rule or default; " +
    "revoking it falls back to them. Categories never affect basis, so nothing is recomputed.",
});

const CATEGORY_ASSERTION_BULK_LIMIT = 500;

const categoryTargetOptions = {
  targetKind: z
    .enum(["transfer", "accrual_lot"])
    .default("transfer")
    .describe(
      "transfer for an asset transfer id, accrual_lot for a rebasing accrual's lot id",
    ),
  targetIds: z
    .string()
    .describe(
      `Comma-separated transfer ids (the Transfer ID column in exports) or accrual lot ids, up to ${CATEGORY_ASSERTION_BULK_LIMIT}`,
    ),
};

// One id writes through the single route; several go as one atomic bulk write.
const writeCategoryAssertions = (
  env: AuthEnv,
  assertions: Record<string, unknown>[],
) => {
  if (assertions.length === 0) {
    throw new Error("Pass at least one id in --target-ids.");
  }
  if (assertions.length > CATEGORY_ASSERTION_BULK_LIMIT) {
    throw new Error(
      `A bulk write is limited to ${CATEGORY_ASSERTION_BULK_LIMIT} assertions; got ${assertions.length}.`,
    );
  }
  return assertions.length === 1
    ? apiRequest(env, "/accounting/category-assertions", {
        method: "PUT",
        body: { assertion: assertions[0] },
      })
    : apiRequest(env, "/accounting/category-assertions/bulk", {
        method: "PUT",
        body: { assertions },
      });
};

categorize.command("set", {
  mcp: destructiveTool,
  description:
    "Put transfers or accrual lots in a category. Internal, bridge, swap, and Earn transfers are rejected. " +
    "To categorize every transfer with an address, write a rule instead.",
  env: authEnv,
  options: workspaceOption.extend({
    ...categoryTargetOptions,
    categoryId: z
      .string()
      .uuid()
      .describe("Category id from 'accounting categories list'"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return writeCategoryAssertions(
      env,
      splitCsv(options.targetIds).map((targetId) => ({
        kind: "set",
        targetKind: options.targetKind,
        targetId,
        categoryId: options.categoryId,
      })),
    );
  },
});

categorize.command("revoke", {
  mcp: destructiveTool,
  description:
    "Remove the override on transfers or accrual lots, so rules and defaults categorize them again.",
  env: authEnv,
  options: workspaceOption.extend(categoryTargetOptions),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return writeCategoryAssertions(
      env,
      splitCsv(options.targetIds).map((targetId) => ({
        kind: "revoke",
        targetKind: options.targetKind,
        targetId,
      })),
    );
  },
});

categorize.command("bulk", {
  mcp: destructiveTool,
  description:
    `Write up to ${CATEGORY_ASSERTION_BULK_LIMIT} overrides from a JSON file, as one atomic insert: a rejected row leaves nothing behind. ` +
    "The file holds an array of { kind: 'set' | 'revoke', targetKind: 'transfer' | 'accrual_lot', targetId, categoryId? }; " +
    "a set names a categoryId and a revoke doesn't. The last row per target wins.",
  env: authEnv,
  options: workspaceOption.extend({
    file: z
      .string()
      .describe("Path to a JSON file holding an array of overrides"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const parsed: unknown = JSON.parse(readFileSync(options.file, "utf8"));

    if (!Array.isArray(parsed)) {
      throw new Error(
        `${options.file} must hold a JSON array of override objects.`,
      );
    }

    return apiRequest(env, "/accounting/category-assertions/bulk", {
      method: "PUT",
      body: { assertions: parsed },
    });
  },
});

accounting.command(categorize);

const imports = Cli.create("imports", {
  description: "Import external addresses into accounting",
});

imports.command("create", {
  mcp: additiveTool,
  description:
    "Import an address the org held before Splits, so its history feeds lot accounting. " +
    "Queues a per-chain backfill; poll it with 'accounting imports status'. " +
    "Replaying the same import returns the existing account rather than creating a second one.",
  env: authEnv,
  options: workspaceOption.extend({
    name: z.string().min(1).describe("Name for the imported account"),
    address: evmAddress.describe("Address to import (0x...)"),
    chainIds: z
      .string()
      .describe("Comma-separated chain ids to import history from (e.g. '8453,1')"),
    cutoffAt: z
      .string()
      .optional()
      .describe(
        "Ignore activity after this instant, e.g. the date the treasury migrated to Splits. ISO 8601. Omit to import everything.",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const chainIds = parseChainIds(options.chainIds);

    return apiRequest(env, "/accounting/imports", {
      method: "PUT",
      body: {
        name: options.name,
        address: options.address,
        chainIds,
        cutoffAt: normalizeDateInput(options.cutoffAt),
      },
    });
  },
});

imports.command("list", {
  mcp: readOnlyTool,
  description:
    "List the org's imported accounts that are not archived, in one response: each one's id, name, address, createdAt, " +
    "importCutoffAt (activity after it is left out of the history), and importStatus rolled up across its chains (indexing, completed, or failed). " +
    "For the per-chain backfill of one import, use 'accounting imports status'.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/accounting/imports");
  },
});

imports.command("status", {
  mcp: readOnlyTool,
  description:
    "Check the per-chain backfill for an import. Name the same chains the import was created with.",
  env: authEnv,
  args: z.object({
    smartAccountId: z
      .string()
      .describe("Imported account id from 'accounting imports create'"),
  }),
  options: workspaceOption.extend({
    chainIds: z
      .string()
      .describe("Comma-separated chain ids the import was created with"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(
      env,
      `/accounting/imports/${args.smartAccountId}/jobs${buildQuery({
        chainIds: options.chainIds,
      })}`,
    );
  },
});

accounting.command(imports);

const recompute = Cli.create("recompute", {
  description:
    "Track the lot recompute. Assertion writes queue one, and reports and lot reads reflect a write only once it finishes.",
});

recompute.command("current", {
  mcp: readOnlyTool,
  description:
    "Read the recompute in flight or most recently settled for the org. A null job means lots are current. " +
    "Use this to check whether lots are current or to find a job id; to follow a job id you already have, use 'accounting recompute job'.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/accounting/recompute");
  },
});

recompute.command("job", {
  mcp: readOnlyTool,
  description:
    "Poll a recompute. Status 'unknown' still means settled. A non-null nextJobId means a write landed mid-run: poll that job next. " +
    "Use this when you have a job id; without one, use 'accounting recompute current'.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    jobId: z.string().describe("Job id from 'accounting recompute current' or 'run'"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/accounting/recompute/${args.jobId}`);
  },
});

recompute.command("run", {
  mcp: additiveTool,
  description:
    "Queue a full lot recompute. Writes already queue one, so this is only for forcing a rebuild. " +
    "Returns the running job instead of queueing a second. Requires a write-scoped key. " +
    "To check whether lots are current, use 'accounting recompute current' instead.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/accounting/recompute", { method: "PUT" });
  },
});

accounting.command(recompute);

cli.command(accounting);

// =============================================================================
// transactions
// =============================================================================

const transactions = Cli.create("transactions", {
  description: "Manage transactions",
});

transactions.command("list", {
  mcp: readOnlyTool,
  description:
    "List transactions for your org with optional filters. Examples: " +
    "find ~$5k payment to Acme last month: { period: 'lastMonth', memo: 'Acme', minAmount: '4500', maxAmount: '5500', direction: 'outbound' }; " +
    "all inbound activity this year on Base: { chainId: 8453, period: 'thisYear', direction: 'inbound' }; " +
    "specific transaction by memo with explicit dates: { memo: 'Q1 payroll', startDate: '2026-01-01T00:00:00Z', endDate: '2026-04-01T00:00:00Z' }; " +
    "look up a transaction by its user-op hash returned from 'transactions sign': { userOpHash: '0x1dfe…dcf' }; " +
    "look up an on-chain transaction by hash: { transactionHash: '0xabc…def', chainId: 8453 }. " +
    "Each row has a dataType and one object with its details. " +
    "'transaction' rows have transactionData: types, source, timestamps, failureReason, revertReason, usdNetValue, gasPaidBy, recipients and raw per-operation metadata. " +
    "'merkleTransaction' rows are proposals that run on several networks, such as a signer change. Their top-level chainId, transactionHash and userOpHash are null; read merkleTransactionData.chainTransactions for each network's status and hashes. " +
    "'assetTransfer' rows have assetTransferData: token address, symbol, decimals, the raw amount in base units, usdValue, from and to. " +
    "Older API versions return rows without dataType or these objects.",
  env: authEnv,
  options: workspaceOption.extend({
    chainId: z.number().optional().describe("Filter by chain ID"),
    limit: z
      .number()
      .min(1)
      .max(200)
      .default(50)
      .describe("Max results to return"),
    account: z
      .string()
      .optional()
      .describe(
        "Filter by smart account address. Single address or comma-separated list (e.g. '0xa…,0xb…'). Results union across all listed accounts.",
      ),
    direction: z
      .enum(["inbound", "outbound"])
      .optional()
      .describe(
        "Filter by money flow. 'inbound' returns only inbound asset transfers (excludes splits-initiated transactions, which are always outbound). 'outbound' returns splits transactions plus outbound asset transfers. Omit for both.",
      ),
    minAmount: z
      .string()
      .regex(AMOUNT_REGEX, "Must be a non-negative decimal (e.g. '1500.50')")
      .optional()
      .describe(
        "Inclusive lower bound on the absolute USD value. Positive decimal string (e.g. '1500.50'). Sign-agnostic — '1500' matches both +$1500 and -$1500. Excludes transactions with no resolved USD price.",
      ),
    maxAmount: z
      .string()
      .regex(AMOUNT_REGEX, "Must be a non-negative decimal (e.g. '1500.50')")
      .optional()
      .describe(
        "Inclusive upper bound on the absolute USD value. Same format as minAmount. Excludes transactions with no resolved USD price.",
      ),
    startDate: z
      .string()
      .optional()
      .describe(
        "Inclusive lower bound on transactionTime. ISO 8601 (YYYY-MM-DD interpreted as local-midnight, then converted to UTC).",
      ),
    endDate: z
      .string()
      .optional()
      .describe(
        "EXCLUSIVE upper bound on transactionTime. ISO 8601. '2026-04-01' does NOT include April 1. Use 2026-04-02 to include April 1.",
      ),
    period: z
      .enum(PERIODS)
      .optional()
      .describe(
        "Date range shorthand resolved in your local timezone. Mutually exclusive with --startDate / --endDate. Valid values: thisWeek, thisMonth, thisYear, lastWeek, lastMonth, lastYear, last30Days, last90Days, last6Months. Omit for all time.",
      ),
    memo: z
      .string()
      .min(3, "Memo search must be at least 3 characters")
      .max(500, "Memo search must be at most 500 characters")
      .optional()
      .describe(
        "Case-insensitive substring search across transaction and asset-transfer memos. Min 3, max 500 chars. Most efficient combined with --account, --chainId, or a date range.",
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        "Pagination cursor from a previous response. You MUST replay the same filter values used on the request that produced this cursor.",
      ),
    transactionHash: bytes32Hash
      .optional()
      .describe(
        "Filter by on-chain transaction hash (0x-prefixed, 32 bytes). Matches splits-initiated transactions and asset transfers in your org. Combine with --chainId to disambiguate the same hash across chains.",
      ),
    userOpHash: bytes32Hash
      .optional()
      .describe(
        "Filter by ERC-4337 user-operation hash (0x-prefixed, 32 bytes). Returns 0 or 1 result. Only splits-initiated transactions have a userOpHash; asset-transfer rows are excluded when this filter is set. Use this to look up a transaction submitted via 'transactions sign --submit' from the returned userOpHash.",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const { startDate, endDate } = resolveDateRange(options);

    return apiRequest(
      env,
      `/transactions${buildQuery({
        chainId: options.chainId,
        limit: options.limit,
        account: options.account,
        direction: options.direction,
        minAmount: options.minAmount,
        maxAmount: options.maxAmount,
        startDate,
        endDate,
        memo: options.memo,
        cursor: options.cursor,
        transactionHash: options.transactionHash,
        userOpHash: options.userOpHash,
      })}`,
    );
  },
});

transactions.command("get", {
  mcp: readOnlyTool,
  description:
    "Get details for a specific transaction. The item has the same shape as a 'transactions list' row, including dataType and its matching transactionData, merkleTransactionData or assetTransferData object. " +
    "A Splits transaction also carries calls (in transactionData, or per network in merkleTransactionData.chainTransactions[].transactionData): the exact to, value and data the account executes, with the decoded function and args when known. " +
    "calls is what a signature authorizes. title, metadata and recipients are written by whoever proposed the transaction and can disagree with it.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    id: transactionId.describe("Transaction ID"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/transactions/${args.id}`);
  },
});

transactions.command("memo", {
  mcp: destructiveTool,
  description: "Set or clear the memo on a transaction",
  env: authEnv,
  args: z.object({
    id: transactionId.describe("Transaction ID"),
  }),
  options: workspaceOption.extend({
    memo: z
      .string()
      .max(500)
      .describe("New memo text (max 500 chars). Empty string clears the memo."),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/transactions/${args.id}`, {
      method: "PUT",
      body: { memo: options.memo },
    });
  },
});

// -----------------------------------------------------------------------------
// transactions properties (subgroup)
// -----------------------------------------------------------------------------

const properties = Cli.create("properties", {
  description: "Read and write custom JSON metadata on transactions",
});

// Recursive JSON value zod schema, mirroring the server's shape but without
// the size cap (server enforces). Allows nested objects/arrays of any standard
// JSON type. Used by both the --properties option and the typed body the API
// receives. Top level must be an object whose keys are non-empty strings.
const jsonValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);
const propertiesObjectSchema = z.record(z.string().min(1), jsonValueSchema);
const propertiesOptionSchema = z.union([propertiesObjectSchema, z.string()]);

const parsePropertiesOption = (
  value: z.infer<typeof propertiesOptionSchema> | undefined,
): Record<string, unknown> | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return value;

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Invalid JSON object literal for --properties.");
  }

  const result = propertiesObjectSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error("--properties must be a JSON object with non-empty keys.");
  }
  return result.data;
};

// Parse a single `--property key=value` argument into a [key, value] tuple.
// Splits on the first '=' so values may contain further '=' characters.
// Throws on missing '=' or empty key.
const parseProperty = (arg: string): [string, string] => {
  const eq = arg.indexOf("=");
  if (eq === -1) {
    throw new Error(
      `Invalid --property '${arg}': missing '='. Use key=value format.`,
    );
  }
  const key = arg.slice(0, eq);
  if (key.length === 0) {
    throw new Error(`Invalid --property '${arg}': empty key.`);
  }
  return [key, arg.slice(eq + 1)];
};

// Apply --property k=v overlays in order. Last write wins; warns on duplicates
// to stderr so AI agents don't silently lose data on accidental dup keys.
const applyPropertyOverlays = (
  base: Record<string, unknown>,
  overlays: string[] | undefined,
): Record<string, unknown> => {
  if (!overlays || overlays.length === 0) return base;
  const result: Record<string, unknown> = { ...base };
  const seen = new Set<string>();
  for (const arg of overlays) {
    const [key, value] = parseProperty(arg);
    if (seen.has(key)) {
      process.stderr.write(
        `warning: duplicate --property key '${key}'; last value wins\n`,
      );
    }
    seen.add(key);
    result[key] = value;
  }
  return result;
};

properties.command("set", {
  mcp: destructiveTool,
  description:
    "Shallow-merge custom JSON metadata onto a transaction (≤ 500 chars minified).",
  env: authEnv,
  args: z.object({
    id: transactionId.describe("Transaction ID"),
  }),
  options: workspaceOption.extend({
    properties: propertiesOptionSchema
      .optional()
      .describe(
        'JSON object literal to shallow-merge into existing properties. Any --property overlays are applied on top. To load from a file, use shell substitution: --properties "$(cat props.json)"',
      ),
    property: z
      .array(z.string())
      .optional()
      .describe(
        "Set a single key/value pair as a string; repeatable. Splits on the first '='. Example: --property invoice=INV-42 --property region=us-east. Use 'replace' for non-string types or 'unset' to delete.",
      ),
    unset: z
      .array(z.string())
      .optional()
      .describe(
        "Delete a key from the existing properties; repeatable. Example: --unset oldkey",
      ),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    if (
      options.properties === undefined &&
      (!options.property || options.property.length === 0) &&
      (!options.unset || options.unset.length === 0)
    ) {
      throw new Error(
        "set requires at least one --properties, --property, or --unset. To clear properties entirely, use 'properties clear'.",
      );
    }
    const properties = parsePropertiesOption(options.properties);
    // Read current state for the merge.
    const current = await apiRequest<{
      data?: { properties?: Record<string, unknown> | null };
    }>(env, `/transactions/${args.id}`);
    const base: Record<string, unknown> = {
      ...(current.data?.properties ?? {}),
    };
    const merged = applyPropertyOverlays(
      { ...base, ...(properties ?? {}) },
      options.property,
    );
    if (options.unset) {
      for (const key of options.unset) delete merged[key];
    }
    return apiRequest(env, `/transactions/${args.id}`, {
      method: "PUT",
      body: { properties: merged },
    });
  },
});

properties.command("replace", {
  mcp: destructiveTool,
  description:
    "Atomically replace all custom JSON metadata on a transaction (≤ 500 chars minified). Skips read-before-write.",
  env: authEnv,
  args: z.object({
    id: transactionId.describe("Transaction ID"),
  }),
  options: workspaceOption.extend({
    properties: propertiesOptionSchema
      .optional()
      .describe(
        'JSON object literal. Used as the base; any --property overlays are applied on top. To load from a file, use shell substitution: --properties "$(cat props.json)"',
      ),
    property: z
      .array(z.string())
      .optional()
      .describe(
        "String key/value overlays applied on top of --properties; repeatable. Splits on the first '='.",
      ),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    if (
      options.properties === undefined &&
      (!options.property || options.property.length === 0)
    ) {
      throw new Error(
        "replace requires at least one of --properties or --property. To clear properties entirely, use 'properties clear'.",
      );
    }
    const base: Record<string, unknown> =
      parsePropertiesOption(options.properties) ?? {};
    const next = applyPropertyOverlays(base, options.property);
    return apiRequest(env, `/transactions/${args.id}`, {
      method: "PUT",
      body: { properties: next },
    });
  },
});

properties.command("clear", {
  mcp: destructiveTool,
  description: "Clear all custom JSON metadata from a transaction.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    id: transactionId.describe("Transaction ID"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/transactions/${args.id}`, {
      method: "PUT",
      body: { properties: null },
    });
  },
});

transactions.command(properties);

transactions.command("update-gas-estimation", {
  mcp: destructiveTool,
  description:
    "Update gas estimates for an existing transaction. For multisig, run this when one signer remains: " +
    "it rotates the signingHash to the one the last signer must sign, including on a signer or network change proposal. " +
    "The response's gasEstimates is null for those proposals, whose gas is estimated per network.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    id: transactionId.describe("Transaction ID"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/transactions/${args.id}/update_gas_estimation`, {
      method: "PUT",
    });
  },
});

// -----------------------------------------------------------------------------
// transactions create (subgroup)
// -----------------------------------------------------------------------------

const create = Cli.create("create", {
  description: "Create transaction proposals",
});

create.command("transfer", {
  mcp: additiveTool,
  description:
    "Create a token transfer proposal from a smart account. Specify amount in human-readable units (e.g. '100' for 100 USDC). Returns the proposal with gas estimates.",
  env: authEnv,
  options: workspaceOption.extend({
    account: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid Ethereum address")
      .describe(
        "The smart account address to create the proposal from (0x-prefixed, 40 hex chars)",
      ),
    chainId: z
      .number()
      .describe(
        "The chain ID where the recipient receives the token (e.g., 1 for Ethereum, 8453 for Base)",
      ),
    recipient: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid Ethereum address")
      .describe(
        "The recipient address for the transfer (0x-prefixed, 40 hex chars, cannot be zero address)",
      ),
    token: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid token address")
      .describe(
        "The token the recipient receives. An Earn token address sends the Earn position itself and is allowed only to accounts in this workspace. To pay with a different token, such as from Earn, pass it as --source-token",
      ),
    amount: z
      .string()
      .regex(
        /^(0|[1-9]\d*)(\.\d+)?$/,
        "Must be a positive decimal number (no scientific notation, no negatives, no leading zeros)",
      )
      .describe(
        "The amount of --token the recipient receives, in human-readable units (e.g., '100' for 100 USDC, '0.5' for 0.5 ETH). With --source-token, the account spends whatever amount of it that costs",
      ),
    sourceToken: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid token address")
      .optional()
      .describe(
        "Optional token to pay with, like \"Pay with\" in the web app. Defaults to --token, a direct transfer. Any other token the account holds is swapped, or bridged when --source-chain-id differs. An Earn token pays from that Earn position",
      ),
    sourceChainId: z
      .number()
      .optional()
      .describe(
        "Optional chain of --source-token. Defaults to --chain-id. A different chain bridges the payment to --chain-id",
      ),
    memo: z
      .string()
      .max(500)
      .optional()
      .describe("Optional memo for the transaction (max 500 chars)"),
    properties: propertiesOptionSchema
      .optional()
      .describe(
        'Optional custom JSON metadata. Total minified ≤ 500 chars. Used as the base; any --property overlays are applied on top. To load from a file, use shell substitution: --properties "$(cat props.json)"',
      ),
    property: z
      .array(z.string())
      .optional()
      .describe(
        "String key/value overlays for properties; repeatable. Splits on the first '='. Example: --property invoice=INV-42",
      ),
    name: z
      .string()
      .max(200)
      .optional()
      .describe(
        "Optional name for the proposal. If omitted, auto-generated from transfer details",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const properties =
      options.properties !== undefined || options.property?.length
        ? applyPropertyOverlays(
            parsePropertiesOption(options.properties) ?? {},
            options.property,
          )
        : undefined;
    const body = {
      account: options.account,
      chainId: options.chainId,
      recipient: options.recipient,
      token: options.token,
      amount: options.amount,
      ...(options.sourceToken !== undefined && {
        sourceToken: options.sourceToken,
      }),
      ...(options.sourceChainId !== undefined && {
        sourceChainId: options.sourceChainId,
      }),
      ...(options.memo !== undefined && { memo: options.memo }),
      ...(properties !== undefined && { properties }),
      ...(options.name !== undefined && { name: options.name }),
    } satisfies Record<string, unknown>;
    return apiRequest<{ data?: unknown }>(env, "/proposals/transfer", {
      method: "POST",
      body,
    });
  },
});

const AUTO_EARN_PAUSE_SECONDS = [300, 3600, 86400];

const earnProposalOptions = workspaceOption.extend({
  account: z
    .string()
    .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid Ethereum address")
    .describe(
      "The smart account address to create the proposal from (0x-prefixed, 40 hex chars)",
    ),
  chainId: z
    .number()
    .describe(
      "The chain ID where the smart account is deployed and the vault lives (e.g., 1 for Ethereum, 8453 for Base)",
    ),
  asset: z
    .string()
    .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid token address")
    .describe("The underlying asset of the vault (e.g. the USDC address)"),
  amount: z
    .string()
    .regex(
      /^(0|[1-9]\d*)(\.\d+)?$/,
      "Must be a positive decimal number (no scientific notation, no negatives, no leading zeros)",
    )
    .describe(
      "The amount in human-readable asset units (e.g., '100' for 100 USDC)",
    ),
  memo: z
    .string()
    .max(500)
    .optional()
    .describe("Optional memo for the transaction (max 500 chars)"),
  properties: propertiesOptionSchema
    .optional()
    .describe(
      'Optional custom JSON metadata. Total minified ≤ 500 chars. Used as the base; any --property overlays are applied on top. To load from a file, use shell substitution: --properties "$(cat props.json)"',
    ),
  property: z
    .array(z.string())
    .optional()
    .describe(
      "String key/value overlays for properties; repeatable. Splits on the first '='. Example: --property invoice=INV-42",
    ),
});

const createEarnProposal = async ({
  env,
  action,
  options,
}: {
  env: Awaited<ReturnType<typeof withWorkspace>>;
  action: "deposit" | "withdraw";
  options: z.infer<typeof earnProposalOptions> & {
    vault?: string;
    pauseAutoEarnSeconds?: number;
  };
}) => {
  const properties =
    options.properties !== undefined || options.property?.length
      ? applyPropertyOverlays(
          parsePropertiesOption(options.properties) ?? {},
          options.property,
        )
      : undefined;
  const body = {
    account: options.account,
    chainId: options.chainId,
    action,
    asset: options.asset,
    amount: options.amount,
    ...(options.vault !== undefined && { vault: options.vault }),
    ...(options.pauseAutoEarnSeconds !== undefined && {
      pauseAutoEarnSeconds: options.pauseAutoEarnSeconds,
    }),
    ...(options.memo !== undefined && { memo: options.memo }),
    ...(properties !== undefined && { properties }),
  } satisfies Record<string, unknown>;
  return apiRequest<{ data?: unknown }>(env, "/proposals/earn", {
    method: "POST",
    body,
  });
};

create.command("earn-deposit", {
  mcp: additiveTool,
  description:
    "Create a proposal, for a human signer to approve, that deposits an asset from a smart account into its Earn vault. Specify amount in human-readable asset units (e.g. '100' for 100 USDC). Returns the proposal with the previewed vault shares and a signUrl.",
  env: authEnv,
  options: earnProposalOptions,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return createEarnProposal({ env, action: "deposit", options });
  },
});

create.command("earn-withdraw", {
  mcp: additiveTool,
  description:
    "Create a proposal, for a human signer to approve, that withdraws an asset from an Earn vault back to the smart account. Specify amount in human-readable asset units (e.g. '100' for 100 USDC), not vault shares. Returns the proposal with the previewed vault shares and a signUrl.",
  env: authEnv,
  options: earnProposalOptions.extend({
    vault: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid vault address")
      .optional()
      .describe(
        "The Earn vault to withdraw from. Defaults to the vault that accepts deposits for this asset on this chain. Pass it to withdraw from a legacy vault, which accepts withdrawals only",
      ),
    pauseAutoEarnSeconds: z
      .number()
      .int()
      .refine((seconds) => AUTO_EARN_PAUSE_SECONDS.includes(seconds), {
        message: `Must be one of ${AUTO_EARN_PAUSE_SECONDS.join(", ")}`,
      })
      .optional()
      .describe(
        "Pause auto-earn on this account and chain for 300, 3600, or 86400 seconds once the withdrawal executes, so the asset is not swept back into the vault. Defaults to 300 when auto-earn is on for the account and chain, and is ignored when it is off",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return createEarnProposal({ env, action: "withdraw", options });
  },
});

const autoEarnProposalOptions = workspaceOption.extend({
  memo: z
    .string()
    .max(500)
    .optional()
    .describe("Optional memo for the transaction (max 500 chars)"),
});

const createAutoEarnProposal = async ({
  env,
  enabled,
  options,
}: {
  env: Awaited<ReturnType<typeof withWorkspace>>;
  enabled: boolean;
  options: z.infer<typeof autoEarnProposalOptions>;
}) =>
  apiRequest<{ data?: unknown }>(env, "/proposals/auto_earn", {
    method: "POST",
    body: {
      enabled,
      ...(options.memo !== undefined && { memo: options.memo }),
    },
  });

create.command("auto-earn-on", {
  mcp: additiveTool,
  description:
    "Create a proposal, for a human signer to approve, that turns auto-earn on for the whole workspace from the Treasury. It covers every network that qualifies now (autoEarn.eligibleChainIds in `settings get`); a background job then enrolls the Treasury and its operating accounts. Requires an org owner or a Treasury signer, and fails while another auto-earn proposal is pending. Returns the proposal with the chainIds it covers and a signUrl.",
  env: authEnv,
  options: autoEarnProposalOptions,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return createAutoEarnProposal({ env, enabled: true, options });
  },
});

create.command("auto-earn-off", {
  mcp: additiveTool,
  description:
    "Create a proposal, for a human signer to approve, that turns auto-earn off for the whole workspace from the Treasury. It covers every network where auto-earn is on (autoEarn.enabledChainIds in `settings get`) and stops auto-earn on every account that has it. Requires an org owner or a Treasury signer, and fails while another auto-earn proposal is pending. Returns the proposal with the chainIds it covers and a signUrl.",
  env: authEnv,
  options: autoEarnProposalOptions,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return createAutoEarnProposal({ env, enabled: false, options });
  },
});

create.command("offramp", {
  mcp: additiveTool,
  description:
    "Create a proposal that off-ramps USDC or EURC to one of the org's bank accounts through Bridge. Pick the bank with `offramp external-accounts`; it sets the chain, token, and recipient. Specify amount as the fiat the bank receives (minimum 10); the proposal sends that plus the off-ramp fee, and returns both the fee and the token amount sent. If the account holds the token in Earn or holds another token, pass --source-token to pay with it in the same proposal. Requires an owner-scoped API key for an org owner. Returns the proposal with the fee, the token amount sent, and a signUrl.",
  env: authEnv,
  options: workspaceOption.extend({
    account: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid Ethereum address")
      .describe(
        "The smart account address to create the proposal from (0x-prefixed, 40 hex chars)",
      ),
    externalAccountId: z
      .string()
      .min(1)
      .describe("The bank account id, from `offramp external-accounts`"),
    amount: z
      .string()
      .regex(
        /^(0|[1-9]\d*)(\.\d{1,2})?$/,
        "Must be a positive decimal number with at most 2 decimal places",
      )
      .describe(
        "The fiat amount the bank receives, in its currency (e.g. '100' for $100 or €100). Minimum 10",
      ),
    sourceToken: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid token address")
      .optional()
      .describe(
        "Optional token to pay with, like \"Pay with\" in the web app. Defaults to the bank account's token, a direct transfer. Any other token the account holds is swapped, or bridged when --source-chain-id differs. An Earn token pays from that Earn position",
      ),
    sourceChainId: z
      .number()
      .optional()
      .describe(
        "Optional chain of --source-token. Defaults to the bank account's chain. A different chain bridges the payment and requires --source-token",
      ),
    memo: z
      .string()
      .max(500)
      .optional()
      .describe("Optional memo for the transaction (max 500 chars)"),
    properties: propertiesOptionSchema
      .optional()
      .describe(
        'Optional custom JSON metadata. Total minified ≤ 500 chars. Used as the base; any --property overlays are applied on top. To load from a file, use shell substitution: --properties "$(cat props.json)"',
      ),
    property: z
      .array(z.string())
      .optional()
      .describe(
        "String key/value overlays for properties; repeatable. Splits on the first '='. Example: --property invoice=INV-42",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const properties =
      options.properties !== undefined || options.property?.length
        ? applyPropertyOverlays(
            parsePropertiesOption(options.properties) ?? {},
            options.property,
          )
        : undefined;
    const body = {
      account: options.account,
      externalAccountId: options.externalAccountId,
      amount: options.amount,
      ...(options.sourceToken !== undefined && {
        sourceToken: options.sourceToken,
      }),
      ...(options.sourceChainId !== undefined && {
        sourceChainId: options.sourceChainId,
      }),
      ...(options.memo !== undefined && { memo: options.memo }),
      ...(properties !== undefined && { properties }),
    } satisfies Record<string, unknown>;
    return apiRequest<{ data?: unknown }>(env, "/proposals/offramp", {
      method: "POST",
      body,
    });
  },
});

create.command("swap", {
  mcp: additiveTool,
  description:
    "Create a proposal, for a human signer to approve, that sells an exact amount of one token for another, like the swap form in the web app. Pass destinationChainId to receive buyToken on another chain, which bridges the swap. The server fetches the quote and builds the calls. Specify amount in human-readable sellToken units (e.g. '100' for 100 USDC). Returns the proposal with the quoted buy amount and a signUrl.",
  env: authEnv,
  options: workspaceOption.extend({
    account: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid Ethereum address")
      .describe(
        "The smart account address to create the proposal from (0x-prefixed, 40 hex chars)",
      ),
    chainId: z
      .number()
      .describe(
        "The chain ID where the account sells sellToken; the proposal runs on this chain (e.g., 1 for Ethereum, 8453 for Base)",
      ),
    destinationChainId: z
      .number()
      .optional()
      .describe(
        "The chain ID where buyToken is received. Defaults to chainId. A different chain bridges the swap, like the web app swap form with another destination chain",
      ),
    sellToken: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid token address")
      .describe(
        "The token the account sells on chainId (use 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE for native ETH). An Earn token withdraws from that Earn position",
      ),
    buyToken: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid token address")
      .describe(
        "The token received on destinationChainId (use 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE for native ETH). An Earn token deposits into that vault and is allowed only when the recipient is an account in this workspace",
      ),
    amount: z
      .string()
      .regex(
        /^(0|[1-9]\d*)(\.\d+)?$/,
        "Must be a positive decimal number (no scientific notation, no negatives, no leading zeros)",
      )
      .describe(
        "The amount of sellToken to sell, in human-readable units (e.g., '100' for 100 USDC)",
      ),
    slippageBps: z
      .number()
      .int()
      .min(1)
      .max(10000)
      .optional()
      .describe(
        "Slippage tolerance in basis points (1 to 10000). Defaults to the web app's swap form default for the pair: 10 for two stablecoins, 50 for stablecoins and major assets, 150 otherwise",
      ),
    recipient: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid Ethereum address")
      .optional()
      .describe(
        "Address that receives buyToken. Defaults to the account. Any other address adds a transfer to the proposal",
      ),
    memo: z
      .string()
      .max(500)
      .optional()
      .describe("Optional memo for the transaction (max 500 chars)"),
    properties: propertiesOptionSchema
      .optional()
      .describe(
        'Optional custom JSON metadata. Total minified ≤ 500 chars. Used as the base; any --property overlays are applied on top. To load from a file, use shell substitution: --properties "$(cat props.json)"',
      ),
    property: z
      .array(z.string())
      .optional()
      .describe(
        "String key/value overlays for properties; repeatable. Splits on the first '='. Example: --property invoice=INV-42",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const properties =
      options.properties !== undefined || options.property?.length
        ? applyPropertyOverlays(
            parsePropertiesOption(options.properties) ?? {},
            options.property,
          )
        : undefined;
    const body = {
      account: options.account,
      chainId: options.chainId,
      ...(options.destinationChainId !== undefined && {
        destinationChainId: options.destinationChainId,
      }),
      sellToken: options.sellToken,
      buyToken: options.buyToken,
      amount: options.amount,
      ...(options.slippageBps !== undefined && {
        slippageBps: options.slippageBps,
      }),
      ...(options.recipient !== undefined && { recipient: options.recipient }),
      ...(options.memo !== undefined && { memo: options.memo }),
      ...(properties !== undefined && { properties }),
    } satisfies Record<string, unknown>;
    return apiRequest<{ data?: unknown }>(env, "/proposals/swap", {
      method: "POST",
      body,
    });
  },
});

create.command("custom", {
  mcp: additiveTool,
  description:
    "Create a transaction proposal with raw EVM calls. Use for any on-chain action including contract interactions, approvals, and swaps.",
  env: authEnv,
  options: workspaceOption.extend({
    account: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid Ethereum address")
      .describe(
        "The smart account address to create the proposal from (0x-prefixed, 40 hex chars)",
      ),
    chainId: z
      .number()
      .describe(
        "The chain ID where the smart account is deployed (e.g., 1 for Ethereum, 8453 for Base)",
      ),
    calls: z.preprocess(
      (value, ctx) => {
        if (typeof value !== "string") return value;
        try {
          return JSON.parse(value) as unknown;
        } catch {
          ctx.addIssue({
            code: "custom",
            message: "--calls must be valid JSON containing an array of calls",
          });
          return z.NEVER;
        }
      },
      z
        .array(
          z.object({
            to: z
              .string()
              .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid address")
              .describe("Target contract address (0x-prefixed, 40 hex chars)"),
            data: z
              .string()
              .regex(/^0x[a-fA-F0-9]*$/, "Invalid hex calldata")
              .describe("Hex-encoded calldata (0x-prefixed)"),
            value: z
              .string()
              .default("0")
              .describe("Value in wei as a string (defaults to '0')"),
          }),
        )
        .min(1)
        .max(20),
    ).describe(
      "Array of raw EVM calls; on the CLI, pass one JSON array. Each call has 'to' (address), 'data' (hex calldata), and optional 'value' (wei as string)",
    ),
    memo: z
      .string()
      .max(500)
      .optional()
      .describe("Optional memo for the transaction (max 500 chars)"),
    properties: propertiesOptionSchema
      .optional()
      .describe(
        'Optional custom JSON metadata. Total minified ≤ 500 chars. Used as the base; any --property overlays are applied on top. To load from a file, use shell substitution: --properties "$(cat props.json)"',
      ),
    property: z
      .array(z.string())
      .optional()
      .describe(
        "String key/value overlays for properties; repeatable. Splits on the first '='.",
      ),
    name: z
      .string()
      .max(200)
      .optional()
      .describe(
        "Optional name for the proposal. If omitted, auto-generated from call details",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const properties =
      options.properties !== undefined || options.property?.length
        ? applyPropertyOverlays(
            parsePropertiesOption(options.properties) ?? {},
            options.property,
          )
        : undefined;
    const body = {
      account: options.account,
      chainId: options.chainId,
      calls: options.calls,
      ...(options.memo !== undefined && { memo: options.memo }),
      ...(properties !== undefined && { properties }),
      ...(options.name !== undefined && { name: options.name }),
    } satisfies Record<string, unknown>;
    return apiRequest<{ data?: unknown }>(env, "/proposals/custom", {
      method: "POST",
      body,
    });
  },
});

transactions.command(create);

// -----------------------------------------------------------------------------
// transactions cancel
// -----------------------------------------------------------------------------

transactions.command("cancel", {
  mcp: destructiveTool,
  description:
    "Cancel a pending transaction proposal. Only works on proposals in CREATED or DRAFTED status.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    id: z
      .string()
      .uuid("Invalid transaction ID")
      .describe("The proposal ID to cancel"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/proposals/${args.id}`, {
      method: "DELETE",
    });
  },
});

transactions.command("sign", {
  mcp: destructiveTool,
  description:
    "Before signing a transaction you did not create, run 'transactions get <id>' and read its calls: they are what this signature authorizes, and the title and metadata are only the proposer's label. " +
    "Do not sign when the calls do not match what you were asked to approve. " +
    "Sign a pending multisig transaction with a local EOA saved by " +
    "`splits auth create-key` or `splits auth import-key`. " +
    "Pass --key when several local keys are saved; with one it is used by default. " +
    "Fetches the transaction's signingHash, produces a personal_sign signature locally, " +
    "and submits it via POST /public/v1/transactions/:id/sign. " +
    "By default auto-submits the UserOp when this signature meets threshold; " +
    "pass --no-submit to record only. Retries once on a stale signer nonce. " +
    "A signer or network change proposal ('accounts update-signers', 'accounts add-networks') submits on every network at once. " +
    "On a multisig, run 'transactions update-gas-estimation <id>' before the last signature; " +
    "otherwise the sign is rejected because the signingHash is stale.",
  env: authEnv,
  args: z.object({
    id: transactionId.describe("Transaction ID to sign"),
  }),
  options: workspaceOption.extend({
    noSubmit: z
      .boolean()
      .default(false)
      .describe(
        "Record the signature but do not auto-submit the UserOp even if this signature meets threshold.",
      ),
    key: evmAddress
      .optional()
      .describe(
        "Address of the local key to sign with. Required when several local keys are saved.",
      ),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return signTransactionLocally(env, args.id, {
      submit: !options.noSubmit,
      keyAddress: options.key,
    });
  },
});

cli.command(transactions);

// =============================================================================
// contacts
// =============================================================================

const contacts = Cli.create("contacts", {
  description: "Manage contacts",
});

contacts.command("list", {
  mcp: readOnlyTool,
  description:
    "Search the org's address book: its saved contacts plus its own accounts that are not archived. " +
    "Each row has the address, a label (the contact label, or else the account name), and sendRules " +
    "(what a transfer to that address may send; an empty list allows any token on any chain). " +
    "--q keeps rows whose label, account name, or address contains it, ignoring case; omit it to list everything. " +
    "Returns at most 500 rows, with no paging. To name addresses you already have, use 'contacts lookup'.",
  env: authEnv,
  options: workspaceOption.extend({
    q: z
      .string()
      .max(200)
      .optional()
      .describe("Search term to filter contacts by name, label, or address"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/contacts${buildQuery({ q: options.q })}`);
  },
});

contacts.command("lookup", {
  mcp: readOnlyTool,
  description:
    "Look up to 100 addresses at once against the org's saved contacts and its own accounts. " +
    "Returns a map from each requested address to its address, label (the contact label, or else the account name, or else null), " +
    "and sendRules (an empty list allows any token on any chain). Every requested address gets an entry, so a null label means the org has no name for it. " +
    "To search by name, use 'contacts list'.",
  env: authEnv,
  options: workspaceOption.extend({
    addresses: z
      .string()
      .describe("Comma-separated Ethereum addresses to look up (max 100)"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(
      env,
      `/contacts/lookup${buildQuery({ addresses: options.addresses })}`,
    );
  },
});

cli.command(contacts);

// =============================================================================
// offramp
// =============================================================================

const offramp = Cli.create("offramp", {
  description: "Off-ramp to the org's bank accounts",
});

offramp.command("external-accounts", {
  mcp: readOnlyTool,
  description:
    "List the bank accounts the org can off-ramp to, with the currency each receives and the chain and token the off-ramp sends. Pass an id to `transactions create offramp`. Requires an owner-scoped API key for an org owner.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/offramp/external-accounts");
  },
});

cli.command(offramp);

// =============================================================================
// tokens
// =============================================================================

const tokens = Cli.create("tokens", {
  description: "Token metadata and visibility",
});

tokens.command("metadata", {
  mcp: readOnlyTool,
  description: "Get token metadata (symbol, decimals) by address and chain",
  env: authEnv,
  options: workspaceOption.extend({
    address: z.string().describe("Token contract address (0x...)"),
    chainId: z.number().describe("Chain ID"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(
      env,
      `/tokens/metadata${buildQuery({
        address: options.address,
        chainId: options.chainId,
      })}`,
    );
  },
});

tokens.command("whitelist", {
  mcp: readOnlyTool,
  description:
    "List your org's allowlisted tokens. Token allow/block lists affect display " +
    "and balance filtering only; they are not enforced at proposal or signing time.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/tokens/whitelist");
  },
});

tokens.command("blocklist", {
  mcp: readOnlyTool,
  description:
    "List your org's blocked tokens. Token allow/block lists affect display " +
    "and balance filtering only; they are not enforced at proposal or signing time.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/tokens/blocklist");
  },
});

cli.command(tokens);

// =============================================================================
// chains
// =============================================================================

const chains = Cli.create("chains", {
  description: "Supported blockchain networks",
});

chains.command("list", {
  mcp: readOnlyTool,
  description:
    "List every chain Splits supports, in one response, with each one's chainId, displayName, slug, nativeCurrency, explorerUrl, " +
    "tier (full: every feature works; partial: balances and transactions work, other features may not), " +
    "capabilities (balances, transact, swap, bridge, accounting, nfts), and testnet flag. The list is the same for every org. " +
    "For the networks enabled on the org, use 'accounts networks'; for one chain, use 'chains get'.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/chains");
  },
});

chains.command("get", {
  mcp: readOnlyTool,
  description:
    "Get one chain by chainId, with the same fields as a 'chains list' row: displayName, slug, nativeCurrency, explorerUrl, tier, capabilities, and testnet. " +
    "Fails when Splits does not list the chain. For every chain, use 'chains list'; " +
    "for whether an account is in sync on each chain, use 'accounts chains'.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    chainId: z.number().describe("Chain ID (e.g. 1, 8453)"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    const result = await apiRequest<{
      data: Array<{ chainId: number }>;
    }>(env, "/chains");
    const chain = result.data.find((c) => c.chainId === args.chainId);
    if (!chain) {
      throw new Error(`Chain not found: ${args.chainId}`);
    }
    return { data: chain };
  },
});

cli.command(chains);

// =============================================================================
// members
// =============================================================================

const members = Cli.create("members", {
  description: "Organization members",
});

members.command("list", {
  mcp: readOnlyTool,
  description:
    "List the org's members, people and agents, in one response: each one's userId, kind (HUMAN or AGENT), " +
    "email (null for an agent), role (OWNER or MEMBER), displayName, and createdAt. " +
    "Pass a userId to 'members signers' for that member's passkeys.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/members");
  },
});

members.command("signers", {
  mcp: readOnlyTool,
  description:
    "List passkey signers for a specific org member by user ID. " +
    "Use 'members list' first to find user IDs. Returns passkey IDs needed for 'accounts create'.",
  env: authEnv,
  options: workspaceOption,
  args: z.object({
    userId: z
      .string()
      .uuid("Invalid user ID")
      .describe("Member user ID from 'members list'"),
  }),
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/members/${args.userId}/signers`);
  },
});

cli.command(members);

// =============================================================================
// settings
// =============================================================================

const settings = Cli.create("settings", {
  description: "Organization settings",
});

settings.command("get", {
  mcp: readOnlyTool,
  description:
    "Get your org's settings: name, memo requirement, and auto-earn state (enabled and eligible chain ids, and any pending auto-earn transaction).",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/settings");
  },
});

cli.command(settings);

// =============================================================================
// automations
// =============================================================================

const automations = Cli.create("automations", {
  description: "Automation rules",
});

automations.command("list", {
  mcp: readOnlyTool,
  description:
    "List every automation in the org, newest first, in one response: each one's id, name, memo, accountAddress " +
    "(the account that receives and distributes), policy (its distribution settings, shaped by its type), and createdAt. " +
    "Automation accounts do not appear in 'accounts list'. To add one, use 'automations create'; no command changes or deletes one.",
  env: authEnv,
  options: workspaceOption,
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/automations");
  },
});

const automationOutputSchema = z.object({
  percent: z.number().int().min(1).max(100),
  targetChainId: z.number().int().positive(),
  targetTokenAddress: z.string().regex(EVM_ADDRESS_RE, "Invalid token address"),
  destinationAddress: z
    .string()
    .regex(EVM_ADDRESS_RE, "Invalid destination address"),
}).strict();
const automationOutputsSchema = z.array(automationOutputSchema);

const parseOutputsOption = (
  value: z.infer<typeof automationOutputsSchema> | string | undefined,
): z.infer<typeof automationOutputsSchema> => {
  if (value === undefined) return [];
  if (typeof value !== "string") return value;

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Invalid JSON array for --outputs.");
  }

  const result = automationOutputsSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const path = issue.path.reduce<string>(
        (prefix, key) =>
          typeof key === "number" ? `${prefix}[${key}]` : `${prefix}.${String(key)}`,
        "outputs",
      );
      return `${path}: ${issue.message}`;
    });
    throw new Error(
      `--outputs must be a JSON array of { percent, targetChainId, targetTokenAddress, destinationAddress }. ${issues.join("; ")}`,
    );
  }
  return result.data;
};

automations.command("create", {
  mcp: additiveTool,
  description:
    "Create an automation: a new account that distributes every balance it receives without a signature. Pass-through sends a share of each balance as-is to one address on the same chain; each output swaps and/or bridges its share to a token on a chain and sends it to an address. The pass-through percent plus the output percents must equal 100. Use --forwarder for a plain forwarding address. Requires an owner-scoped key.",
  env: authEnv,
  options: workspaceOption.extend({
    name: z.string().min(1).max(255).describe("Automation name"),
    memo: z.string().max(1000).optional().describe("Optional memo"),
    forwarder: z
      .string()
      .regex(EVM_ADDRESS_RE, "Invalid forwarder address")
      .optional()
      .describe(
        "Forward 100% of every balance, as-is, to this address. Cannot be combined with the pass-through or output options.",
      ),
    passThroughPercent: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe(
        "Percent of each balance sent as-is to the pass-through destination. Defaults to 100 minus the output percents.",
      ),
    passThroughDestinationAddress: z
      .string()
      .regex(EVM_ADDRESS_RE, "Invalid pass-through destination address")
      .optional()
      .describe(
        "Address that receives the pass-through share. Required without --forwarder, even when the pass-through percent is 0; the web app uses the same address as the outputs.",
      ),
    outputs: z
      .union([automationOutputsSchema, z.string()])
      .optional()
      .describe(
        'JSON array of outputs, each { percent, targetChainId, targetTokenAddress, destinationAddress }. Example: \'[{"percent":100,"targetChainId":8453,"targetTokenAddress":"0x8335…","destinationAddress":"0x…"}]\'',
      ),
    minimumThresholdUsd: z
      .number()
      .int()
      .min(0)
      .default(5)
      .describe(
        "Smallest balance, in USD, that triggers a run. Defaults to 5, like the web app.",
      ),
    slippage: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(150)
      .describe(
        "Maximum slippage for swaps and bridges, in basis points. Defaults to 150, like the web app.",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    const outputs = parseOutputsOption(options.outputs);

    if (options.forwarder !== undefined) {
      if (
        options.passThroughPercent !== undefined ||
        options.passThroughDestinationAddress !== undefined ||
        outputs.length > 0
      ) {
        throw new Error(
          "--forwarder cannot be combined with --pass-through-percent, --pass-through-destination-address, or --outputs.",
        );
      }
    } else if (options.passThroughDestinationAddress === undefined) {
      throw new Error(
        "Pass --forwarder, or --pass-through-destination-address with optional --outputs.",
      );
    }

    const outputPercent = outputs.reduce((sum, o) => sum + o.percent, 0);
    if (outputPercent > 100) {
      throw new Error(
        `The output percents add up to ${outputPercent}, more than 100.`,
      );
    }
    const passThroughPercent =
      options.forwarder !== undefined
        ? 100
        : (options.passThroughPercent ?? 100 - outputPercent);
    if (passThroughPercent + outputPercent !== 100) {
      throw new Error(
        `The pass-through percent (${passThroughPercent}) plus the output percents (${outputPercent}) must equal 100.`,
      );
    }
    const policy = {
      version: 1,
      minimumThresholdUsd: options.minimumThresholdUsd,
      slippage: options.slippage,
      passThroughPercent,
      passThroughDestinationAddress:
        options.forwarder ?? options.passThroughDestinationAddress,
      outputs,
    };

    return apiRequest<{ data?: unknown }>(env, "/automations", {
      method: "POST",
      body: {
        name: options.name,
        ...(options.memo !== undefined && { memo: options.memo }),
        policy,
      },
    });
  },
});

cli.command(automations);

// =============================================================================
// invoices
// ======================================================================
const invoices = Cli.create("invoices", {
  description: "Invoices billed by the org",
});

invoices.command("list", {
  mcp: readOnlyTool,
  description:
    "List the org's invoices, newest first. Each invoice has a url where the payer views and pays it.",
  env: authEnv,
  options: workspaceOption.extend({
    statuses: z
      .string()
      .optional()
      .describe(
        "Comma-separated statuses to include: paid, unpaid, void. Omit to return every invoice except void ones.",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(
      env,
      `/invoices${buildQuery({ statuses: options.statuses })}`,
    );
  },
});

invoices.command("get", {
  mcp: readOnlyTool,
  description:
    "Get one of the org's invoices by id, with the same fields as an 'invoices list' row: invoiceNumber, " +
    "status (CREATED, EMAIL_SENT, EMAIL_NOT_SENT, PAID, or VOID), the url where the payer views and pays it, " +
    "accountAddress, payer and payee, amount, chainId, tokenAddress, dates, memo, attachments, payments, and scheduleId. " +
    "Void invoices are returned too. To find an id, use 'invoices list'.",
  env: authEnv,
  args: z.object({
    id: z.string().uuid().describe("Invoice ID"),
  }),
  options: workspaceOption,
  async run({ env: processEnv, args, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, `/invoices/${args.id}`);
  },
});

invoices.command("create", {
  mcp: additiveTool,
  description:
    "Create an invoice and email it to --payer-email right away. Without --payer-email, no email is sent. With --interval and --due-date-days, it also creates a schedule that emails a new invoice before each due date; when the first issue date is still in the future or the first due date has passed, only the schedule is created and the next daily run picks it up. Requires an owner-scoped key for an org owner and the Pro plan.",
  env: authEnv,
  options: workspaceOption.extend({
    accountAddress: evmAddress
      .optional()
      .describe(
        "Account that receives the payment. Auto-selected if the org has one account.",
      ),
    payeeName: z.string().min(1).describe("Name of who is billing"),
    payerName: z.string().min(1).describe("Name of who pays"),
    payerEmail: z
      .string()
      .email()
      .optional()
      .describe("Email the invoice is sent to"),
    ccEmails: z
      .string()
      .optional()
      .describe(
        "Comma-separated emails that get a copy (max 10). Requires --payer-email.",
      ),
    amount: z
      .string()
      .regex(/^\d+(\.\d+)?$/, "Amount must be a positive decimal")
      .describe("Amount in token units (e.g. 1500.00)"),
    chainId: z.number().int().positive().describe("Chain the payer pays on"),
    tokenAddress: evmAddress.describe("Token the payer pays in"),
    dueDate: z
      .string()
      .datetime()
      .describe(
        "Due date, ISO 8601 (e.g. 2026-11-01T00:00:00Z). With a schedule, the first due date. Dates count as UTC calendar days.",
      ),
    memo: z.string().optional().describe("Memo shown on the invoice"),
    allowFiatPayments: z
      .boolean()
      .optional()
      .describe("Let the payer pay by bank transfer. Defaults to true."),
    interval: z
      .enum(["WEEKLY", "MONTHLY", "YEARLY", "ONCE"])
      .optional()
      .describe(
        "Repeat the invoice on each due date. ONCE sends a single invoice on its issue date. Requires --due-date-days.",
      ),
    dueDateDays: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        "Days between each issue date and its due date. Requires --interval.",
      ),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);

    if (
      (options.interval === undefined) !==
      (options.dueDateDays === undefined)
    ) {
      throw new Error("Pass --interval and --due-date-days together.");
    }

    let accountAddress = options.accountAddress;
    if (!accountAddress) {
      const result = await apiRequest<{
        data: Array<{ address: string }>;
      }>(env, "/org/accounts");
      if (result.data.length !== 1) {
        throw new Error(
          `Specify --account-address: ${result.data.map((a) => a.address).join(", ")}`,
        );
      }
      accountAddress = result.data[0].address;
    }

    return apiRequest(env, "/invoices", {
      method: "POST",
      body: {
        accountAddress,
        payeeName: options.payeeName,
        payerName: options.payerName,
        ...(options.payerEmail !== undefined && {
          payerEmail: options.payerEmail,
        }),
        ...(options.ccEmails !== undefined && {
          ccEmails: options.ccEmails
            .split(",")
            .map((email) => email.trim())
            .filter(Boolean),
        }),
        amount: options.amount,
        chainId: options.chainId,
        tokenAddress: options.tokenAddress,
        dueDate: options.dueDate,
        ...(options.memo !== undefined && { memo: options.memo }),
        ...(options.allowFiatPayments !== undefined && {
          allowFiatPayments: options.allowFiatPayments,
        }),
        ...(options.interval !== undefined && {
          schedule: {
            interval: options.interval,
            dueDateDays: options.dueDateDays,
          },
        }),
      },
    });
  },
});

cli.command(invoices);

// =============================================================================
// feedback
// =============================================================================

const feedback = Cli.create("feedback", {
  description: "Feedback to the Splits team",
});

feedback.command("send", {
  mcp: additiveTool,
  description:
    "Send feedback to the Splits team about the API, this CLI, or the MCP server. " +
    "Use it when a command fails in a way its help does not explain, a capability is missing, " +
    "or a response is confusing. Include the goal, the command or request you ran, what came back, " +
    "and what you expected. The Splits team gets it by email and can follow up with the user who owns the API key. " +
    "Never include API keys, private keys, or other secrets.",
  env: authEnv,
  options: workspaceOption.extend({
    text: z
      .string()
      .trim()
      .min(1)
      .max(5000)
      .describe("The feedback: goal, command or request, response, and what was expected (max 5000 characters)"),
  }),
  async run({ env: processEnv, options }) {
    const env = await withWorkspace(processEnv, options);
    return apiRequest(env, "/feedback", {
      method: "POST",
      body: { text: options.text },
    });
  },
});

cli.command(feedback);

// =============================================================================
// org (unauthenticated commands)
// =============================================================================

// Env for commands that don't require an API key. Shares URL resolution with
// authenticated commands so `auth login --api-url <staging>` affects public
// routes too (instead of silently falling back to production).
const publicEnv = z.object({
  ...nonProdOnly({
    SPLITS_API_URL: z
      .string()
      .optional()
      .describe(
        "Splits API base URL. " +
          "Falls back to the URL saved by `splits auth login`, then to the production URL.",
      ),
  }),
});

const org = Cli.create("org", {
  description: "Organization management",
});

org.command("create", {
  mcp: additiveTool,
  description:
    "Start creating a new org. Sends a setup link to the provided email — complete org creation in the web UI.",
  env: publicEnv,
  options: z.object({
    email: z
      .string()
      .email("Invalid email address")
      .describe(
        "Email address to receive the org setup link. Complete org creation in the web UI.",
      ),
  }),
  async run({ env, options }) {
    return httpRequest(await resolveCredentials(env), "/auth/send-create-org-link", {
      method: "POST",
      requireAuth: false,
      body: { email: options.email },
    });
  },
});

cli.command(org);

if (
  process.argv[1] === undefined ||
  !existsSync(process.argv[1]) ||
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  cli.serve();
}
export default cli;
