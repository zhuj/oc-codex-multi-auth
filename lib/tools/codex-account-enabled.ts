/** `codex-account-enabled` tool — persist automatic-routing eligibility. */

import { tool, type ToolDefinition } from "@opencode-ai/plugin/tool";
import { hasAutoDisableNote, isPersistedUserDisabled } from "../accounts/state.js";
import { createUsageAccountFingerprint } from "../codex-usage.js";
import { logWarn } from "../logger.js";
import { getWorkspaceIdentityKey, loadAccounts, withAccountStorageTransaction } from "../storage.js";
import { captureStorageScope } from "../storage/state.js";
import type { ToolContext } from "./index.js";
import { rethrowIfRetryable, withToolErrorEnvelope } from "./output.js";

const REAUTH_NOTE_MARKER = "Re-auth required for missing OAuth scope(s):";

export function createCodexAccountEnabledTool(ctx: ToolContext): ToolDefinition {
	const {
		formatCommandAccountLabel,
		manualAccountOverrideIdentityRef,
		promptAccountIndexSelection,
		withAccountManagerMutation,
		resolveMaskEmail,
		resolveUiRuntime,
		supportsInteractiveMenus,
	} = ctx;
	const definition = tool({
		description:
			"Enable or disable a saved Codex account for automatic routing by 1-based index.",
		args: {
			index: tool.schema
				.number()
				.optional()
				.describe("Account number to update (1-based, e.g. 1 for first account)"),
			enabled: tool.schema
				.boolean()
				.describe("Whether automatic routing may select this account."),
		},
		async execute({ index, enabled }: { index?: number; enabled: boolean }): Promise<string> {
			const ui = resolveUiRuntime();
			const pool = captureStorageScope();
			const initialStorage = await pool.run(loadAccounts);
			if (!initialStorage || initialStorage.accounts.length === 0) {
				return "No Codex accounts configured. Run: opencode auth login";
			}

			let resolvedIndex = index;
			if (resolvedIndex === undefined) {
				const selected = await promptAccountIndexSelection(
					ui,
					initialStorage,
					enabled ? "Enable account" : "Disable account",
				);
				if (selected === null) {
					return supportsInteractiveMenus()
						? "No account selected."
						: "Missing account number. Use: codex-account-enabled index=1 enabled=false";
				}
				resolvedIndex = selected + 1;
			}

			if (!pool.isCurrent()) return "Account selection changed.";
			const targetIndex = resolvedIndex - 1;
			const initialTarget = initialStorage.accounts[targetIndex];
			if (!Number.isSafeInteger(targetIndex) || targetIndex < 0 || !initialTarget) {
				return `Invalid account number: ${resolvedIndex}\n\nValid range: 1-${initialStorage.accounts.length}`;
			}
			const fingerprint = createUsageAccountFingerprint(initialTarget);

			type EnablementOutcome =
				| { kind: "changed" }
				| { kind: "save-failed"; label: string }
				| { kind: "unchanged"; label: string; targetIdentity: string }
				| { kind: "ok"; label: string; targetIdentity: string };
			const outcome = await pool.run(() => withAccountManagerMutation(
				async () => {
					const result = await withAccountStorageTransaction<EnablementOutcome>(async (current, persist) => {
						const account = current?.accounts[targetIndex];
						// Recheck after taking the lease: another update can move the slot
						// or change the pool after the picker closes.
						if (!pool.isCurrent() || !current || !account || createUsageAccountFingerprint(account) !== fingerprint) {
							return { kind: "changed" };
						}
						const label = formatCommandAccountLabel(account, targetIndex, {
							maskEmail: resolveMaskEmail(),
						});
						if (isPersistedUserDisabled(account) === !enabled) {
							return { kind: "unchanged", label, targetIdentity: getWorkspaceIdentityKey(account) };
						}

						if (enabled) {
							delete account.userDisabled;
							if (!hasAutoDisableNote(account.accountNote) && !account.accountNote?.includes(REAUTH_NOTE_MARKER)) {
								delete account.enabled;
							}
						} else {
							account.userDisabled = true;
							account.enabled = false;
						}
						try {
							await persist(current);
						} catch (error) {
							rethrowIfRetryable(error);
							logWarn("Failed to save account enablement", { error: String(error) });
							return { kind: "save-failed", label };
						}
						return { kind: "ok", label, targetIdentity: getWorkspaceIdentityKey(account) };
					});
					if (
						pool.isCurrent() &&
						result.kind === "ok" &&
						manualAccountOverrideIdentityRef.current === result.targetIdentity
					) {
						manualAccountOverrideIdentityRef.current = null;
					}
					return result;
				},
				(result) => result.kind === "ok",
			));

			if (outcome.kind === "changed") return "Account selection changed.";
			if (outcome.kind === "save-failed") {
				return `Failed to ${enabled ? "enable" : "disable"} ${outcome.label}: account storage could not be updated.`;
			}
			if (outcome.kind === "unchanged") {
				return `${outcome.label} is already ${enabled ? "enabled" : "disabled"}.`;
			}

			return `${enabled ? "Enabled" : "Disabled"} ${outcome.label} for automatic routing.`;
		},
	});
	return withToolErrorEnvelope("codex-account-enabled", definition);
}
