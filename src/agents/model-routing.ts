import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isJsonObject, type JsonValue, parseJson, readJsonString } from "../session/session-json.ts";
import { lazyTypeboxSchemas } from "../tools/optional-dependency.ts";
import type { AgentDefaults } from "./definitions.ts";
import { buildModelRef, parseAllowedModels, splitModelRef } from "./model-refs.ts";

// WARNING: a malformed routing file fails the whole agent load and names the file; never fall back, or a typo bills another account quietly.
const MODEL_ROUTING_FILE = "model-routing.json";

const UNTIL = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;

const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const AGENT_REF = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[^\s/:]\S*$/;

const routingSchemas = lazyTypeboxSchemas((Type) => ({
	routing: Type.Object(
		{
			until: Type.Optional(Type.String({ pattern: UNTIL.source })),
			account: Type.Optional(Type.String({ pattern: ACCOUNT.source })),
			agents: Type.Optional(Type.Record(Type.String(), Type.String({ pattern: AGENT_REF.source }))),
			note: Type.Optional(Type.String()),
		},
		{ additionalProperties: false },
	),
}));

interface RoutingFile {
	until?: string;
	account?: string;
	agents?: Record<string, string>;
}

interface RoutingProblem {
	instancePath: string;
	message: string;
}

const ROUTING_KEYS = new Set(["until", "account", "agents", "note"]);

function patternProblem(instancePath: string, pattern: RegExp) {
	return { problem: { instancePath, message: `must match pattern ${pattern.source}` } satisfies RoutingProblem };
}

function optionalString(value: JsonValue | undefined, pattern?: RegExp) {
	if (value === undefined) return { ok: true, text: undefined };
	const text = readJsonString(value);

	return { ok: text !== undefined && (pattern === undefined || pattern.test(text)), text };
}

function agentsWithoutTypebox(value: JsonValue | undefined) {
	if (value === undefined) return { agents: undefined };

	if (!isJsonObject(value)) return { problem: { instancePath: "/agents", message: "must be object" } };
	const agents: Record<string, string> = {};

	for (const [name, entry] of Object.entries(value)) {
		const ref = optionalString(entry, AGENT_REF);

		if (!ref.ok || ref.text === undefined) return patternProblem(`/agents/${name}`, AGENT_REF);
		agents[name] = ref.text;
	}

	return { agents };
}

export function checkRoutingWithoutTypebox(raw: JsonValue) {
	if (!isJsonObject(raw)) return { problem: { instancePath: "", message: "must be object" } };
	const extra = Object.keys(raw).find((key) => !ROUTING_KEYS.has(key));

	if (extra !== undefined)
		return { problem: { instancePath: "", message: `must not have additional property '${extra}'` } };
	const until = optionalString(raw.until, UNTIL);

	if (!until.ok) return patternProblem("/until", UNTIL);
	const account = optionalString(raw.account, ACCOUNT);

	if (!account.ok) return patternProblem("/account", ACCOUNT);

	if (!optionalString(raw.note).ok) return { problem: { instancePath: "/note", message: "must be string" } };
	const agents = agentsWithoutTypebox(raw.agents);

	if ("problem" in agents) return { problem: agents.problem };
	const file: RoutingFile = {};

	if (until.text !== undefined) file.until = until.text;

	if (account.text !== undefined) file.account = account.text;

	if (agents.agents !== undefined) file.agents = agents.agents;

	return { file };
}

function checkRouting(raw: JsonValue) {
	const typebox = routingSchemas();

	if (!typebox) return checkRoutingWithoutTypebox(raw);

	if (typebox.Value.Check(typebox.schemas.routing, raw)) return { file: raw satisfies RoutingFile };
	const first = typebox.Value.Errors(typebox.schemas.routing, raw)[0];

	return { problem: { instancePath: first?.instancePath ?? "", message: first?.message ?? "unknown error" } };
}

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
		return parseJson(text);
	} catch (error) {
		return fail(path, `model routing is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
	}
}

export function parseModelRouting(text: string, path: string, now: Date) {
	const raw = parseJsonText(text, path);

	const checked = checkRouting(raw);

	if ("problem" in checked) {
		const where = checked.problem.instancePath ? `${checked.problem.instancePath}: ` : "";

		return fail(
			path,
			`model routing is malformed (${where}${checked.problem.message}); keys: until, account, agents (name to provider/model[:thinking]), note`,
		);
	}

	const file = checked.file;

	if (file.until !== undefined && now >= routingEnd(file.until, path)) return null;
	const routing: ModelRouting = { path, agents: new Map(Object.entries(file.agents ?? {})) };

	if (file.account !== undefined) routing.account = file.account;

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
