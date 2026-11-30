export interface ToolFunction {
	name: string;
	description?: string;
	parameters?: {
		type: "object";
		properties?: Record<string, unknown>;
		required?: string[];
		[key: string]: unknown;
	};
}

export interface Tool {
	type: "function";
	function: ToolFunction;
}

/**
 * Cleans up tool definitions to ensure strict JSON Schema compliance.
 *
 * Implements "require" logic and advanced normalization:
 * 1. Filters 'required' array to remove properties that don't exist in 'properties'.
 * 2. Injects a placeholder property for empty parameter objects.
 * 3. Flattens 'anyOf' with 'const' values into 'enum'.
 * 4. Normalizes nullable types (array types) to single type + description.
 * 5. Removes unsupported keywords (additionalProperties, const, etc.).
 *
 * @param tools - Array of tool definitions
 * @returns Cleaned array of tool definitions
 */
export function cleanupToolDefinitions(tools: unknown): unknown {
	if (!Array.isArray(tools)) return tools;

	return tools.map((tool) => {
		if (tool?.type !== "function" || !tool.function) {
			return tool;
		}

		// Copy-on-write: schemas are often large, while only a few nested objects
		// need normalization. Unchanged branches are shared with the input rather
		// than paying a full JSON serialize+parse clone for every tool.
		const parameters = tool.function.parameters;
		if (!parameters || typeof parameters !== "object") {
			return tool;
		}
		const cleanedParameters = cleanupSchema(parameters as Record<string, unknown>);
		if (cleanedParameters === parameters) {
			return tool;
		}
		return {
			...tool,
			function: {
				...tool.function,
				parameters: cleanedParameters,
			},
		};
	});
}

/**
 * Ensures every function tool carries an explicit `strict: false`.
 *
 * Why: OpenCode's AI SDK adapter omits `strict` when serializing function
 * tools for the Responses API, and the backend treats an omitted flag as
 * strict mode — making every schema property effectively required. Models
 * then fabricate values for optional parameters (notably `sessionID` on
 * OpenCode's `subagent` tool), which breaks fresh subagent creation with
 * "Session <parent-session-id> is not a child of the current session".
 * Codex CLI hardcodes `strict: false` on every function tool for the same
 * reason (codex-rs/tools/src/responses_api.rs).
 *
 * Handles both wire shapes:
 * - Responses API:    { type: "function", name, parameters, strict }
 * - Chat Completions: { type: "function", function: { name, parameters, strict } }
 *
 * Explicitly set `strict` values are preserved.
 *
 * @param tools - Array of tool definitions
 * @returns The same array, with `strict: false` filled in where missing
 */
export function ensureFunctionToolStrictFalse(tools: unknown): unknown {
	if (!Array.isArray(tools)) return tools;

	for (const tool of tools) {
		if (!tool || typeof tool !== "object") continue;
		const entry = tool as Record<string, unknown>;
		if (entry.type !== "function") continue;

		const functionDef = entry.function as Record<string, unknown> | undefined;
		if (functionDef && typeof functionDef === "object") {
			if (functionDef.strict === undefined) functionDef.strict = false;
		} else if (entry.strict === undefined) {
			entry.strict = false;
		}
	}

	return tools;
}

/**
 * Recursively cleans up a JSON schema object, returning the original object
 * when already compliant and a shallow copy-on-write branch when changed.
 */
function cleanupSchema(schema: Record<string, unknown>): Record<string, unknown> {
	if (!schema || typeof schema !== "object") return schema;

	let next = schema;
	let copied = false;
	const writable = (): Record<string, unknown> => {
		if (!copied) {
			next = { ...schema };
			copied = true;
		}
		return next;
	};

	// 1. Flatten Unions (anyOf -> enum)
	if (Array.isArray(schema.anyOf)) {
		const anyOf = schema.anyOf as Record<string, unknown>[];
		const allConst = anyOf.every((opt) => "const" in opt);
		if (allConst && anyOf.length > 0) {
			const enumValues = anyOf.map((opt) => opt.const);
			const target = writable();
			target.enum = enumValues;
			delete target.anyOf;

			// Infer type from first value if missing
			if (!target.type) {
				const firstVal = enumValues[0];
				if (typeof firstVal === "string") target.type = "string";
				else if (typeof firstVal === "number") target.type = "number";
				else if (typeof firstVal === "boolean") target.type = "boolean";
			}
		}
	}

	// 2. Flatten Nullable Types (["string", "null"] -> "string")
	if (Array.isArray(next.type)) {
		const types = next.type as string[];
		const isNullable = types.includes("null");
		const nonNullTypes = types.filter((t) => t !== "null");

		if (nonNullTypes.length > 0) {
			const target = writable();
			// Use the first non-null type (most strict models expect a single string type)
			target.type = nonNullTypes[0];
			if (isNullable) {
				const desc = (target.description as string) || "";
				// Only append if not already present
				if (!desc.toLowerCase().includes("nullable")) {
					target.description = desc ? `${desc} (nullable)` : "(nullable)";
				}
			}
		}
	}

	// 3. Filter 'required' array
	if (
		Array.isArray(next.required) &&
		next.properties &&
		typeof next.properties === "object"
	) {
		const properties = next.properties as Record<string, unknown>;
		const required = next.required as string[];

		const validRequired = required.filter((key: string) =>
			Object.prototype.hasOwnProperty.call(properties, key) &&
			properties[key] !== undefined,
		);

		if (validRequired.length === 0) {
			delete writable().required;
		} else if (validRequired.length !== required.length) {
			writable().required = validRequired;
		}
	}

	// 4. Handle empty object parameters. JSON cloning used by the previous
	// implementation dropped undefined-valued properties before this check, so
	// a bag containing only undefined values is still treated as empty.
	const propertiesBag =
		next.properties && typeof next.properties === "object"
			? (next.properties as Record<string, unknown>)
			: undefined;
	const hasUsableProperties =
		propertiesBag !== undefined &&
		Object.values(propertiesBag).some((value) => value !== undefined);
	if (next.type === "object" && !hasUsableProperties) {
		writable().properties = {
			_placeholder: {
				type: "boolean",
				description: "This property is a placeholder and should be ignored.",
			},
		};
	}

	// 5. Remove unsupported keywords
	if ("additionalProperties" in next) delete writable().additionalProperties;
	if ("const" in next) delete writable().const;
	if ("title" in next) delete writable().title;
	if ("$schema" in next) delete writable().$schema;

	// 6. Recurse into properties without mutating the original properties bag
	if (next.properties && typeof next.properties === "object") {
		const props = next.properties as Record<string, unknown>;
		let copiedProps: Record<string, unknown> | undefined;
		for (const key in props) {
			const prop = props[key];
			// istanbul ignore next -- JSON request bodies cannot carry undefined values
			if (prop === undefined) continue;
			if (!prop || typeof prop !== "object" || Array.isArray(prop)) continue;
			const cleaned = cleanupSchema(prop as Record<string, unknown>);
			if (cleaned !== prop) {
				copiedProps ??= { ...props };
				copiedProps[key] = cleaned;
			}
		}
		if (copiedProps) {
			writable().properties = copiedProps;
		}
	}

	// 7. Recurse into array items
	if (
		next.items &&
		typeof next.items === "object" &&
		!Array.isArray(next.items)
	) {
		const cleanedItems = cleanupSchema(next.items as Record<string, unknown>);
		if (cleanedItems !== next.items) {
			writable().items = cleanedItems;
		}
	}

	return copied ? next : schema;
}
