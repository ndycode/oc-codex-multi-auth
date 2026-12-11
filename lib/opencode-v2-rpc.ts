import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

const account = z.object({ index: z.number().int(), label: z.string(), active: z.boolean(), enabled: z.boolean() });

export const CodexStatusRpc = Rpc.define({
	id: "oc-codex-multi-auth",
	methods: {
		status: {
			input: z.object({ width: z.number().int().min(1).max(1000) }),
			output: z.object({
				text: z.string(), details: z.string(), showFor: z.enum(["always", "codex-models"]),
				accountStorage: z.enum(["project", "global"]),
				// Configured glyph mode, sent unresolved so a remote TUI answers
				// `auto` against ITS environment, not the service's.
				glyphMode: z.enum(["ascii", "unicode", "auto"]).optional(),
				accounts: z.array(account),
			}),
		},
		listAccounts: {
			input: z.object({}),
			output: z.array(account.extend({ fingerprint: z.string() })),
		},
		switchAccount: {
			input: z.object({ index: z.number().int().positive(), fingerprint: z.string().regex(/^[0-9a-f]{16}$/).optional() }),
			output: z.object({ kind: z.enum(["ok", "invalid", "disabled", "saved-disabled", "changed", "save-failed"]) }),
		},
	},
	events: {},
});
