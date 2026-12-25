import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDefaults } from "./definitions.ts";
import { buildModelRef, parseAllowedModels, splitModelRef } from "./model-refs.ts";

// WARNING: a malformed routing file fails the whole agent load and names the file; never fall back, or a typo bills another account quietly.
const MODEL_ROUTING_FILE = "model-routing.json";

const UNTIL = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;

const ROUTING_SCHEMA = Type.Object(
	{
		until: Type.Optional(Type.String({ pattern: UNTIL.source })),
		account: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" })),
		agents: Type.Optional(
			Type.Record(Type.String(), Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*/[^\\s/:]\\S*$" })),
		),
		note: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

export interface ModelRouting {
	path: string;
	account?: string;
	agents: Map<string, string>;
}

function fail(path: string, message: string): never {
	throw new Error(`${message} in ${path}.`);
}

function routingEnd(until: string, path: string) {
	const match = UNTIL.exec(until);

	if (!match) fail(path, `until must be YYYY-MM-DD or YYYY-MM-DDTHH:MM (got ${JSON.stringify(until)})`);
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const hasTime = match[4] !== undefined;
	const hour = Number(match[4] ?? "0");
	const minute = Number(match[5] ?? "0");
	const start = new Date(year, month - 1, day, hour, minute);

	const real =
		start.getFullYear() === year &&
		start.getMonth() === month - 1 &&
		start.getDate() === day &&
		start.getHours() === hour &&
		start.getMinutes() === minute;

	if (!real) fail(path, `until is not a real local date and time (got ${JSON.stringify(until)})`);

	return hasTime ? start : new Date(year, month - 1, day + 1);
}

function parseJsonText(text: string, path: string) {
	try {
		const parsed: unknown = JSON.parse(text);

		return parsed;
	} catch (error) {
		return fail(path, `model routing is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
	}
}

export function parseModelRouting(text: string, path: string, now: Date) {
	const raw = parseJsonText(text, path);

	if (!Value.Check(ROUTING_SCHEMA, raw)) {
		const first = Value.Errors(ROUTING_SCHEMA, raw)[0];
		const where = first?.instancePath ? `${first.instancePath}: ` : "";

		fail(
			path,
			`model routing is malformed (${where}${first?.message ?? "unknown error"}); keys: until, account, agents (name to provider/model[:thinking]), note`,
		);
	}

	if (raw.until !== undefined && now >= routingEnd(raw.until, path)) return null;
	const routing: ModelRouting = { path, agents: new Map(Object.entries(raw.agents ?? {})) };

	if (raw.account !== undefined) routing.account = raw.account;

	return routing;
}

function readRoutingText(path: string) {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		return fail(path, `model routing could not be read (${error instanceof Error ? error.message : String(error)})`);
	}
}

export function readModelRouting(configDir: string, now = new Date()) {
	const path = join(configDir, MODEL_ROUTING_FILE);
	const text = readRoutingText(path);

	return text === undefined ? null : parseModelRouting(text, path, now);
}

export function assertRoutedAccountKnown(routing: ModelRouting, definitions: Iterable<AgentDefaults>) {
	const { account } = routing;

	if (account === undefined) return;

	for (const definition of definitions) {
		const refs = [definition.model, ...parseAllowedModels(definition.allowedModels)];

		if (refs.some((ref) => ref?.startsWith(`${account}/`))) return;
	}

	fail(routing.path, `model routing account '${account}' is named in no agent file's model or allowed-models`);
}

export function assertRoutedAgentsKnown(routing: ModelRouting, knownNames: ReadonlySet<string>) {
	for (const name of routing.agents.keys()) {
		if (!knownNames.has(name)) fail(routing.path, `model routing names unknown agent '${name}'`);
	}
}

function keepOriginalAllowed(definition: AgentDefaults) {
	const original = buildModelRef(definition.model, definition.thinking);
	const allowed = parseAllowedModels(definition.allowedModels);

	if (!original || allowed.length === 0 || allowed.includes(original)) return definition.allowedModels;

	return [...allowed, original].join(", ");
}

function accountModel(definition: AgentDefaults, account: string) {
	const model = definition.model;
	const slash = model?.indexOf("/") ?? -1;

	if (!model || slash === -1 || model.slice(0, slash) === account) return undefined;
	const candidate = `${account}/${model.slice(slash + 1)}`;

	const listed = parseAllowedModels(definition.allowedModels).some((entry) => {
		const parts = splitModelRef(entry);

		return parts.model === candidate && (parts.thinking === undefined || parts.thinking === definition.thinking);
	});

	return listed ? candidate : undefined;
}

export function routeAgentDefinition<T extends AgentDefaults & { name: string }>(definition: T, routing: ModelRouting) {
	if (definition.allowModelOverride === false) return definition;
	const route = routing.agents.get(definition.name);

	if (route !== undefined) {
		const parts = splitModelRef(route);

		return {
			...definition,
			model: parts.model,
			thinking: parts.thinking ?? definition.thinking,
			allowedModels: keepOriginalAllowed(definition),
			modelRouted: true,
		} satisfies T;
	}

	const swapped = routing.account === undefined ? undefined : accountModel(definition, routing.account);

	if (swapped === undefined) return definition;

	return {
		...definition,
		model: swapped,
		allowedModels: keepOriginalAllowed(definition),
		modelRouted: true,
	} satisfies T;
}
