// Exports Effect schemas from packages/contracts as JSON shapes for t5-schema: the wire form (JSON),
// each field's default when it is missing, and its checks as JSON Schema keywords.
// Run: `node native/contract-test/gen-schema.ts`; `--check` only reports a stale export.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const contracts = NodePath.join(repo, "packages/contracts");
const requireFromContracts = NodeModule.createRequire(NodePath.join(contracts, "package.json"));
const load = (specifier: string) =>
  import(NodeURL.pathToFileURL(requireFromContracts.resolve(specifier)).href);
const [Schema, SchemaAST, Exit] = await Promise.all(
  ["effect/Schema", "effect/SchemaAST", "effect/Exit"].map(load),
);
const source = (file: string) =>
  import(NodeURL.pathToFileURL(NodePath.join(contracts, "src", file)).href);
const [
  settings,
  base,
  modelSelection,
  model,
  providerInstance,
  server,
  orchestration,
  composer,
  project,
  environment,
  orchestrationProject,
] = await Promise.all(
  [
    "settings.ts",
    "baseSchemas.ts",
    "modelSelection.ts",
    "model.ts",
    "providerInstance.ts",
    "server.ts",
    "orchestrationV2.ts",
    "composerContext.ts",
    "project.ts",
    "environment.ts",
    "orchestrationProject.ts",
  ].map(source),
);

// Settings of the drivers that live in their own packages.
const driverSettings = Object.fromEntries(
  await Promise.all(
    [
      ["FxSettings", "provider-fx"],
      ["KiroSettings", "provider-kiro"],
      ["PiSettings", "provider-pi"],
      ["CursorSettings", "provider-cursor"],
      ["MuseSettings", "provider-muse"],
      ["OpenCodeSettings", "provider-opencode"],
      ["AcpRegistrySettings", "provider-acp-registry"],
    ].map(async ([name, folder]) => {
      const module = await import(
        NodeURL.pathToFileURL(NodePath.join(repo, "packages", folder!, "src/settings.ts")).href
      );
      return [name!, module[name!]] as const;
    }),
  ),
);

/** The schemas t5-schema knows, by name. */
const EXPORTS: Record<string, { readonly ast: unknown }> = {
  ServerSettings: settings.ServerSettings,
  ClientServerSettingsPatch: settings.ClientServerSettingsPatch,
  ProviderInstanceMutation: providerInstance.ProviderInstanceMutation,
  ServerProvider: server.ServerProvider,
  CodexSettings: settings.CodexSettings,
  ClaudeSettings: settings.ClaudeSettings,
  ...driverSettings,
  ModelCapabilities: model.ModelCapabilities,
  // Orchestration rows as the projection stores them, and the thread shell clients get.
  AppThread: orchestration.OrchestrationV2AppThreadJson,
  TurnItem: orchestration.OrchestrationV2TurnItemJson,
  RuntimeRequest: orchestration.OrchestrationV2RuntimeRequestJson,
  ThreadShell: orchestration.OrchestrationV2ThreadShellJson,
  ProviderThread: orchestration.OrchestrationV2ProviderThreadJson,
  ThreadShellPatch: orchestration.OrchestrationV2ThreadShellPatch,
  // `ProjectStore.ts`' ProjectRow (the JSON and bit columns already read), and the project shell.
  ProjectRow: Schema.Struct({
    projectId: base.ProjectId,
    title: Schema.String,
    hasCustomTitle: Schema.Boolean,
    workspaceRoot: Schema.String,
    defaultModelSelection: Schema.NullOr(modelSelection.ModelSelection),
    defaultThreadEnvMode: Schema.NullOr(environment.ThreadEnvMode),
    autoPull: Schema.Boolean,
    faviconPath: Schema.NullOr(Schema.String),
    projectIcon: Schema.NullOr(project.StoredProjectIcon),
    scripts: Schema.Array(project.ProjectScript),
    trackedFolders: project.ProjectTrackedFolders,
    pinnedAt: Schema.NullOr(base.IsoDateTime),
    archivedAt: Schema.NullOr(base.IsoDateTime),
    createdAt: base.IsoDateTime,
    updatedAt: base.IsoDateTime,
    deletedAt: Schema.NullOr(base.IsoDateTime),
  }),
  ProjectShell: orchestrationProject.OrchestrationProjectShell,
};

type Shape = Record<string, unknown>;
type Ast = {
  _tag: string;
  encoding?: unknown;
  checks?: ReadonlyArray<unknown>;
  context?: { isOptional?: boolean };
  [key: string]: unknown;
};

const definitions: Record<string, Shape> = {};
const ids = new Map<unknown, string>();
const opaqueChecks = new Set<string>();

function checksOf(ast: Ast): Shape | undefined {
  if (!ast.checks || ast.checks.length === 0) return undefined;
  const merged: Shape = {};
  const visit = (check: unknown) => {
    const node = check as {
      _tag?: string;
      checks?: unknown[];
      annotations?: {
        toJsonSchema?: (context: { type?: string }) => unknown;
        expected?: string;
        representation?: { id?: string; payload?: { source?: string; flags?: string } };
      };
    };
    // A pattern check carries its RegExp; flags i, m and s map to inline flags.
    const representation = node.annotations?.representation;
    if (representation?.id === "effect/schema/isPattern" && representation.payload?.source) {
      const flags = (representation.payload.flags ?? "").replace(/[gyud]/g, "");
      if (/^[ims]*$/.test(flags)) {
        merged.pattern = `${flags ? `(?${flags})` : ""}${representation.payload.source}`;
        return;
      }
    }
    if (node._tag === "FilterGroup" && node.checks) {
      node.checks.forEach(visit);
      return;
    }
    const type =
      ast._tag === "String"
        ? "string"
        : ast._tag === "Number"
          ? "number"
          : ast._tag === "Arrays"
            ? "array"
            : ast._tag === "Objects"
              ? "object"
              : undefined;
    let fragment = node.annotations?.toJsonSchema?.({ type });
    // `[fragment, true]`: the keyword is close but not exact (UTF-16 lengths); still a bound.
    if (Array.isArray(fragment)) fragment = fragment[0];
    if (fragment && typeof fragment === "object" && Object.keys(fragment).length > 0) {
      Object.assign(merged, fragment);
    } else {
      opaqueChecks.add(String(node.annotations?.expected ?? node._tag));
    }
  };
  ast.checks.forEach(visit);
  return Object.keys(merged).length > 0 ? merged : undefined;
}

const STRUCTURAL = new Set(["Objects", "Arrays", "Union", "Suspend"]);

/** The default a missing property gets, in its JSON form, or undefined when it has none. */
function defaultOf(property: { name: PropertyKey; type: Ast }): unknown {
  const single = Schema.make(new SchemaAST.Objects([property], []));
  const decoded = Schema.decodeUnknownExit(single)({});
  if (!Exit.isSuccess(decoded) || !Object.hasOwn(decoded.value, property.name)) return undefined;
  const encoded = Schema.encodeUnknownExit(single)(decoded.value);
  if (!Exit.isSuccess(encoded) || !Object.hasOwn(encoded.value, property.name)) return undefined;
  return JSON.parse(JSON.stringify(encoded.value[property.name as string] ?? null));
}

const REJECT_PROBES: unknown[] = ["\u0000t5-probe", -0.5, true, [], {}];

/**
 * A property that keeps a value only when it fits (ForwardCompatibleNullable, OmittedWhenNull: the
 * wire form is any value and decoding turns misfits into null). Its inner shape, and what a misfit
 * becomes on the wire: `null`, or `undefined` when encoding drops it.
 */
function lenientOf(property: {
  name: PropertyKey;
  type: Ast;
}): { inner: Ast; misfit: unknown } | undefined {
  const wire = SchemaAST.toEncoded(property.type) as Ast;
  const wireMembers = wire._tag === "Union" ? (wire.types as Ast[]) : [wire];
  const anything = wireMembers.every((member) => ["Unknown", "Undefined"].includes(member._tag));
  if (!anything || !wireMembers.some((member) => member._tag === "Unknown")) return undefined;
  if (property.type._tag !== "Union") return undefined;
  const members = property.type.types as Ast[];
  const empty = (member: Ast) => member._tag === "Null" || member._tag === "Undefined";
  const inner = members.find((member) => !empty(member));
  if (members.length !== 2 || !inner || !members.some(empty)) return undefined;
  const decodeInner = Schema.decodeUnknownExit(Schema.make(inner));
  const rejected = REJECT_PROBES.find((probe) => !Exit.isSuccess(decodeInner(probe)));
  if (rejected === undefined) return undefined;
  const single = Schema.make(new SchemaAST.Objects([property], []));
  const decoded = Schema.decodeUnknownExit(single)({ [property.name]: rejected });
  if (!Exit.isSuccess(decoded) || (decoded.value[property.name as string] ?? null) !== null) {
    return undefined;
  }
  const encoded = Schema.encodeUnknownExit(single)(decoded.value);
  if (!Exit.isSuccess(encoded)) return undefined;
  const kept = Object.hasOwn(encoded.value, property.name);
  if (kept && encoded.value[property.name as string] !== null) return undefined;
  return { inner, misfit: kept ? null : undefined };
}

type Link = { to: Ast; transformation: { decode?: { _tag?: string } } };
const linksOf = (ast: Ast) => (ast.encoding ?? []) as Link[];
const propertyType = (objects: Ast, name: string) =>
  (objects.propertySignatures as Array<{ name: PropertyKey; type: Ast }>).find(
    (property) => property.name === name,
  )?.type as Ast;
const settingsAst = settings.ServerSettings.ast as Ast;

/** Defaults are `TransformOptionalEffect` links; they need no code on the Rust side. */
const isDefault = (link: Link) => link.transformation.decode?._tag === "TransformOptionalEffect";

/**
 * Transformations with code (not just defaults), by name: t5-schema implements each in Rust
 * (`transforms.rs`). A new one in the contracts stops the export until it is ported.
 */
const NAMED = new Map<unknown, string>([
  [linksOf(base.TrimmedString.ast)[0]?.transformation, "trim"],
  [linksOf(base.GitRefName.ast)[0]?.transformation, "trimAscii"],
  [linksOf(Schema.DurationFromMillis.ast)[0]?.transformation, "durationMillis"],
  [linksOf(propertyType(settingsAst, "hiddenThreadTags"))[0]?.transformation, "keepStrings"],
  [
    linksOf((propertyType(settingsAst, "sourceControlWritingStyle").types as Ast[])[1])[0]
      ?.transformation,
    "legacyWritingStyle",
  ],
  [linksOf(modelSelection.ModelSelection.ast)[0]?.transformation, "modelSelection"],
  [
    linksOf((model.ProviderOptionSelections.ast.types as Ast[])[1])[0]?.transformation,
    "legacyOptionSelections",
  ],
  [
    linksOf(providerInstance.ProviderInstanceEnvironmentVariable.ast)[0]?.transformation,
    "environmentVariable",
  ],
]);
// `makeBinaryPathSetting(fallback)` makes a new transformation per provider; each is named with
// its fallback, which is the field's default.
for (const providerSettings of [
  settings.CodexSettings,
  settings.ClaudeSettings,
  ...Object.values(driverSettings),
]) {
  const binaryPath = propertyType(providerSettings.ast as Ast, "binaryPath");
  // ACP Registry agents run a registry package or a command, not a binary path.
  if (binaryPath === undefined) continue;
  const link = linksOf(binaryPath).find((candidate) => !isDefault(candidate));
  const fallback = Schema.decodeUnknownSync(providerSettings)({}).binaryPath as unknown;
  if (link && typeof fallback === "string")
    NAMED.set(link.transformation, `orFallback:${fallback}`);
}
NAMED.set(linksOf(base.CliArgsString.ast)[0]?.transformation, "cliArgs");
// `DateTimeUtc` on the wire: a date string through `DateTime.make`, out through `toISOString`.
NAMED.set(
  linksOf(propertyType(orchestration.OrchestrationV2RuntimeRequestJson.ast as Ast, "createdAt"))[0]
    ?.transformation,
  "dateTimeUtc",
);
/** The kind literal of a member's wire form, as `kindUnionWithFallback` reads it. */
const encodedKind = (member: Ast) =>
  (
    (SchemaAST.toEncoded(member) as Ast).propertySignatures as Array<{ name: string; type: Ast }>
  ).find((property) => property.name === "kind")?.type.literal as string;
// `kindUnionWithFallback`: the last member takes kinds the others do not know.
for (const [union, variant] of [
  [orchestration.OrchestrationV2PendingBackgroundTask, "pendingTask"],
  [orchestration.OrchestrationV2NotificationSource, "notification"],
] as const) {
  const members = union.ast.types as Ast[];
  const known = [...new Set(members.slice(0, -1).map(encodedKind))].join(",");
  NAMED.set(linksOf(members.at(-1) as Ast)[0]?.transformation, `kindFallback:${variant}:${known}`);
}
// `{kind: "background_task", work: "subagent"}`, the old form of a subagent notification source.
NAMED.set(
  linksOf((orchestration.OrchestrationV2NotificationSource.ast.types as Ast[])[1] as Ast)[0]
    ?.transformation,
  "legacySubagentSource",
);
// `catchDecoding`: a stored value this build cannot read becomes the fallback.
const threadTags = await source("threadTags.ts");
NAMED.set(linksOf(threadTags.StoredThreadTags.ast)[0]?.transformation, "catch:[]");
// `Schema.optional(LenientThreadOpens)`: the link sits on the member that is not `undefined`.
NAMED.set(
  linksOf(
    (propertyType(orchestration.OrchestrationV2AppThread.ast as Ast, "opens").types as Ast[])[0]!,
  )[0]?.transformation,
  "catch:null",
);
// A message's context records: undecodable ones are dropped, ids must be distinct.
const contextRecords = propertyType(composer.OrchestrationMessageContext.ast as Ast, "records");
// Project icons: a legacy lucide icon with monogram text reads as a monogram; a received icon of
// an unknown kind reads as no icon. Both encode as they are.
NAMED.set(linksOf(project.StoredProjectIcon.ast)[0]?.transformation, "legacyMonogram");
NAMED.set(linksOf(project.ReceivedProjectIcon.ast)[0]?.transformation, "receivedProjectIcon");
{
  const members = (linksOf(project.ReceivedProjectIcon.ast as Ast)[0]?.to as Ast | undefined)
    ?.types as Ast[] | undefined;
  const unknown = members?.at(-1);
  // The member takes kinds the others do not know; its filter says which, so the name carries them.
  if (unknown)
    NAMED.set(
      linksOf(unknown)[0]?.transformation,
      `unknownMember:kind:${members!.slice(0, -1).map(encodedKind).join(",")}`,
    );
}
NAMED.delete(undefined);

/**
 * `ForwardCompatibleArray(element)` drops items that do not decode as `element`. Every instance
 * shares the catch-all member of its wire union, which identifies it.
 */
const forwardSample = linksOf(base.ForwardCompatibleArray(Schema.String).ast)[0] as Link;
const unknownArrayElement = ((forwardSample.to as Ast).rest as Ast[])[0]?.types as Ast[];
const forwardCompatibleElement = (input: Ast): Ast | undefined => {
  if (input._tag !== "Arrays") return undefined;
  const links = linksOf(input);
  for (const link of links) {
    const members = ((link.to as Ast).rest as Ast[] | undefined)?.[0]?.types as Ast[] | undefined;
    if (members?.length === 2 && members[1] === unknownArrayElement?.[1]) {
      // Any other link may only add a default.
      return links.every((other) => other === link || isDefault(other)) ? members[0] : undefined;
    }
  }
  return undefined;
};

const unported = new Set<string>();

function shape(input: Ast): Shape {
  if (input === contextRecords) {
    return {
      t: "transform",
      name: "contextRecords",
      from: { t: "array", items: [], rest: [{ t: "unknown" }], c: { maxItems: 200 } },
      to: { t: "forwardArray", s: shape(composer.ComposerContextRecord.ast as Ast) },
    };
  }
  // `Schema.Literal(a).transform(b)`: decodes a to b and encodes b back to a.
  const literalLink = linksOf(input)[0];
  if (
    input._tag === "Literal" &&
    literalLink?.to._tag === "Literal" &&
    linksOf(input).length === 1
  ) {
    return {
      t: "transform",
      name: `literal:${JSON.stringify([literalLink.to.literal, input.literal])}`,
      from: { t: "literal", v: literalLink.to.literal },
      to: { t: "literal", v: input.literal },
    };
  }
  const element = forwardCompatibleElement(input);
  if (element) return { t: "forwardArray", s: shape(element) };
  const links = linksOf(input);
  for (let index = links.length - 1; index >= 0; index -= 1) {
    const link = links[index] as Link;
    const name = NAMED.get(link.transformation);
    if (name) {
      const rest = links.slice(index + 1);
      // The link's own type may have steps of its own (a trimmed string); the outer ones follow.
      const from =
        rest.length > 0
          ? SchemaAST.replaceEncoding(link.to, [...linksOf(link.to), ...rest])
          : link.to;
      const before = links.slice(0, index);
      const to = SchemaAST.replaceEncoding(input, before.length > 0 ? before : undefined);
      return { t: "transform", name, from: shape(from as Ast), to: shape(to as Ast) };
    }
    // A passthrough changes nothing; the type's own checks still apply.
    if (!isDefault(link) && link.transformation.decode?._tag !== "Passthrough") {
      unported.add(`${input._tag} from ${link.to._tag} (${link.transformation.decode?._tag})`);
    }
  }
  return plainShape(input);
}

function plainShape(input: Ast): Shape {
  // A transformation that changes the kind (a date from a string, JSON in a string) is a leaf in
  // its wire form; one that only adds a default keeps its structure, so nested defaults survive.
  let ast = input;
  if (ast.encoding) {
    const encoded = SchemaAST.toEncoded(ast) as Ast;
    const members = encoded._tag === "Union" ? (encoded.types as Ast[]) : [];
    // A default on a struct encodes as `struct | undefined`; the property marks it optional.
    const optionalSame =
      members.length === 2 &&
      members.some((member) => member._tag === "Undefined") &&
      members.some((member) => member._tag === ast._tag);
    if (!STRUCTURAL.has(ast._tag)) ast = encoded;
    else if (optionalSame && encoded._tag !== ast._tag) {
      ast = SchemaAST.replaceEncoding(ast, undefined) as Ast;
    } else if (encoded._tag !== ast._tag) ast = encoded;
  }
  const checks = checksOf(ast);
  const withChecks = (value: Shape): Shape => (checks ? { ...value, c: checks } : value);
  switch (ast._tag) {
    case "String":
      return withChecks({ t: "string" });
    case "Number":
      return withChecks({ t: "number" });
    case "Boolean":
      return { t: "boolean" };
    case "Null":
      return { t: "null" };
    case "Undefined":
    case "Void":
      return { t: "undefined" };
    case "Never":
      return { t: "never" };
    case "Unknown":
    case "Any":
    case "ObjectKeyword":
    case "Declaration":
      return { t: "unknown" };
    case "Literal":
      return { t: "literal", v: ast.literal };
    case "Enum":
      return { t: "enum", vs: (ast.enums as Array<[string, unknown]>).map(([, value]) => value) };
    case "TemplateLiteral": {
      const document = Schema.toJsonSchemaDocument(Schema.make(ast)) as {
        schema: { pattern?: string };
      };
      return { t: "string", c: { pattern: document.schema.pattern ?? "" } };
    }
    case "Suspend":
    case "Objects":
    case "Union":
      return reference(ast);
    case "Arrays":
      return withChecks({
        t: "array",
        items: (ast.elements as Ast[]).map((element) => ({
          s: shape(element),
          o: element.context?.isOptional === true,
        })),
        rest: (ast.rest as Ast[]).map(shape),
      });
    default:
      throw new Error(`t5-schema cannot export ${ast._tag} yet`);
  }
}

/** Objects, unions and recursive schemas are definitions, shared by reference. */
function reference(ast: Ast): Shape {
  const target = ast._tag === "Suspend" ? (ast.thunk as () => Ast)() : ast;
  const known = ids.get(target);
  if (known) return { t: "ref", ref: known };
  const id = `d${ids.size}`;
  ids.set(target, id);
  definitions[id] = { t: "pending" };
  definitions[id] = define(target);
  return { t: "ref", ref: id };
}

function define(ast: Ast): Shape {
  if (ast._tag === "Union") {
    return { t: "union", of: (ast.types as Ast[]).map(shape) };
  }
  if (ast._tag === "Objects") {
    const checks = checksOf(ast);
    const props = (ast.propertySignatures as Array<{ name: PropertyKey; type: Ast }>).map(
      (property) => {
        const fallback = defaultOf(property);
        const lenient = lenientOf(property);
        if (lenient) {
          return {
            n: String(property.name),
            s: shape(lenient.inner),
            o: true,
            l: lenient.misfit === null ? "null" : "omit",
            ...(fallback === undefined ? {} : { d: fallback }),
          };
        }
        const encoded = SchemaAST.toEncoded(property.type) as Ast;
        return {
          n: String(property.name),
          s: shape(property.type),
          o: encoded.context?.isOptional === true || property.type.context?.isOptional === true,
          ...(fallback === undefined ? {} : { d: fallback }),
        };
      },
    );
    const index = (ast.indexSignatures as Array<{ parameter: Ast; type: Ast }>).map((entry) => ({
      k: shape(entry.parameter),
      s: shape(entry.type),
    }));
    return { t: "object", props, index, ...(checks ? { c: checks } : {}) };
  }
  return shape(ast);
}

const roots: Record<string, Shape> = {};
for (const [name, schema] of Object.entries(EXPORTS)) {
  roots[name] = shape(schema.ast as Ast);
}
if (unported.size > 0) {
  console.error(`transformations without a Rust port:\n  ${[...unported].join("\n  ")}`);
  process.exit(1);
}
const content = `${JSON.stringify({ roots, definitions }, null, 2)}\n`;
const target = NodePath.join(repo, "native/crates/t5-schema/shapes.json");
if (process.argv.includes("--check")) {
  const current = NodeFS.existsSync(target)
    ? NodeFS.readFileSync(target, "utf8").replaceAll("\r\n", "\n")
    : "";
  // The formatter may re-indent the file, so compare the JSON, not the text.
  const same =
    current !== "" && JSON.stringify(JSON.parse(current)) === JSON.stringify(JSON.parse(content));
  if (!same) {
    console.error("shapes.json is stale: run node native/contract-test/gen-schema.ts");
    process.exitCode = 1;
  } else {
    console.log("shapes.json matches the contracts");
  }
} else {
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, content);
  console.log(
    `wrote ${Object.keys(roots).length} schemas, ${Object.keys(definitions).length} definitions, ${content.length} bytes; ${opaqueChecks.size} checks without a JSON form: ${[...opaqueChecks].join("; ")}`,
  );
}
