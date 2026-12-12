import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadAccounts, withAccountStorageTransaction, type AccountStorageV3 } from "../lib/storage.js";
import { createStorageScope, setStoragePathDirect } from "../lib/storage/state.js";
import { createCodexAccountEnabledTool } from "../lib/tools/codex-account-enabled.js";
import type { ToolContext } from "../lib/tools/index.js";
import { getUiRuntimeOptions } from "../lib/ui/runtime.js";

vi.mock("../lib/storage.js", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/storage.js")>(),
	loadAccounts: vi.fn(),
	withAccountStorageTransaction: vi.fn(),
}));

const makePool = (): AccountStorageV3 => ({
	version: 3,
	activeIndex: 0,
	accounts: [
		{ refreshToken: "FAKE_FIRST", addedAt: 1, lastUsed: 0 },
		{ refreshToken: "FAKE_SECOND", addedAt: 2, lastUsed: 0 },
	],
});

function buildTool(pick: ToolContext["promptAccountIndexSelection"]) {
	const ctx = {
		resolveUiRuntime: getUiRuntimeOptions,
		resolveMaskEmail: () => true,
		formatCommandAccountLabel: (_account, index) => `Account ${index + 1}`,
		manualAccountOverrideIdentityRef: { current: null },
		promptAccountIndexSelection: pick,
		supportsInteractiveMenus: () => true,
		withAccountManagerMutation: (mutation) => mutation(),
	} satisfies Pick<ToolContext,
		"resolveUiRuntime" | "resolveMaskEmail" | "formatCommandAccountLabel" |
		"manualAccountOverrideIdentityRef" | "promptAccountIndexSelection" |
		"supportsInteractiveMenus" | "withAccountManagerMutation">;
	return createCodexAccountEnabledTool(ctx as ToolContext);
}

describe("codex-account-enabled selection fencing", () => {
	const persist = vi.fn<(storage: AccountStorageV3) => Promise<void>>();
	let disk: AccountStorageV3;
	let onLease: (() => void) | undefined;

	beforeEach(() => {
		disk = makePool();
		onLease = undefined;
		persist.mockReset().mockResolvedValue(undefined);
		vi.mocked(loadAccounts).mockImplementation(async () => structuredClone(disk));
		vi.mocked(withAccountStorageTransaction).mockImplementation(async (apply) => {
			onLease?.();
			return apply(structuredClone(disk), persist);
		});
	});

	it("refuses to disable the new occupant of a reordered picker slot", async () => {
		const pick = vi.fn(async () => {
			disk.accounts.reverse();
			return 0;
		});
		const tool = buildTool(pick);

		const result = await tool.execute({ enabled: false }, {} as Parameters<typeof tool.execute>[1]);

		expect(pick).toHaveBeenCalledOnce();
		expect(persist).not.toHaveBeenCalled();
		expect(result).toBe("Account selection changed.");
	});

	it.each(["picker", "lease"] as const)("refuses the selection if the scope changed away and back during %s", (stage) =>
		createStorageScope()(async () => {
			setStoragePathDirect("fixture-pool-a.json");
			const changeScope = () => {
				setStoragePathDirect("fixture-pool-b.json");
				setStoragePathDirect("fixture-pool-a.json");
			};
			const tool = buildTool(async () => {
				if (stage === "picker") changeScope();
				return 0;
			});
			if (stage === "lease") onLease = changeScope;

			const result = await tool.execute({ enabled: false }, {} as Parameters<typeof tool.execute>[1]);

			expect(persist).not.toHaveBeenCalled();
			expect(result).toBe("Account selection changed.");
		}),
	);
});
