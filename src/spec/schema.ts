import { Type, type Static } from "typebox";

const Str = Type.String({ minLength: 1 });
const Strs = Type.Array(Type.String());

const CmdSchema = Type.Union([
  Type.Object({ kubectl: Strs }, { additionalProperties: false }),
  Type.Object({ in: Str, argv: Strs }, { additionalProperties: false }),
]);

const CheckSpecSchema = Type.Object({
  id: Str,
  check: Str,
  msg: Type.Optional(Type.String()),
  retry: Type.Optional(Type.Object({ times: Type.Integer({ minimum: 1 }), intervalS: Type.Number({ minimum: 0 }) }, { additionalProperties: false })),
}, { additionalProperties: true });

const ParamSchema = Type.Object({
  type: Type.Union([Type.Literal("integer"), Type.Literal("string")]),
  min: Type.Optional(Type.Number()),
  max: Type.Optional(Type.Number()),
  enum: Type.Optional(Type.Array(Type.Union([Type.Integer(), Type.String()]))),
  default: Type.Union([Type.Integer(), Type.String()]),
}, { additionalProperties: false });

export const LabTemplateSchema = Type.Object({
  id: Type.String({ pattern: "^[a-z0-9][a-z0-9-]*$" }),
  version: Type.Integer({ minimum: 1 }),
  title: Str,
  runtime: Type.Union([Type.Literal("compose"), Type.Literal("k3d"), Type.Literal("machine")]),
  runtimeOptions: Type.Optional(Type.Object({
    servers: Type.Optional(Type.Integer({ minimum: 1 })),
    agents: Type.Optional(Type.Integer({ minimum: 0 })),
    k8sVersion: Type.Optional(Type.String({ pattern: "^v\\d+\\.\\d+\\.\\d+-k3s\\d+$" })),
  }, { additionalProperties: false })),
  footprint: Type.Object({
    memMiB: Type.Integer({ minimum: 1 }),
    cpus: Type.Number({ minimum: 0 }),
    diskMiB: Type.Integer({ minimum: 1 }),
  }, { additionalProperties: false }),
  images: Type.Array(Type.String({ pattern: "@sha256:" })),
  params: Type.Record(Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }), ParamSchema),
  setup: Type.Array(CmdSchema),
  health: Type.Array(CheckSpecSchema),
  task: Str,
  learnerConnect: Strs,
  checks: Type.Array(CheckSpecSchema),
  hints: Strs,
  solution: Type.Array(CmdSchema),
  compose: Type.Optional(Str),
  cloudInit: Type.Optional(Str),
}, { additionalProperties: false });

export type LabTemplate = Static<typeof LabTemplateSchema>;
export type CheckSpec = Static<typeof CheckSpecSchema>;
