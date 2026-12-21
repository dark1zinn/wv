import * as v from "valibot";

/** valibot schemas for every method's params (PLAN §11). The daemon validates with these; types derive from them. */

const id = v.pipe(v.number(), v.integer(), v.minValue(1));
const index = v.pipe(v.number(), v.integer(), v.minValue(0));
export const HitKindSchema = v.picklist(["track", "album", "artist"]);
export const TopicSchema = v.picklist([
  "player.state",
  "player.position",
  "track.changed",
  "queue.changed",
  "library.changed",
  "toast",
]);
export const SearchSourceSchema = v.picklist(["local", "ytmusic"]);
/** A catalog item by id, or a provider item by ref (`ytmusic:<kind>:<id>`) that the daemon imports on use. */
const target = v.union([
  v.object({ kind: HitKindSchema, id }),
  v.object({ ref: v.pipe(v.string(), v.regex(/^ytmusic:(track|album|artist):.+$/)) }),
]);
const queuePosition = v.union([v.picklist(["next", "end"]), index]);

export const ParamSchemas = {
  "system.hello": v.object({
    client: v.picklist(["cli", "tui", "ext"]),
    version: v.string(),
    protocol: v.pipe(v.number(), v.integer()),
  }),
  "system.shutdown": v.optional(v.object({}), {}),
  "events.subscribe": v.object({ topics: v.array(TopicSchema) }),
  "player.state": v.optional(v.object({}), {}),
  "player.play": v.optional(
    v.object({
      target: v.optional(target),
      trackIds: v.optional(v.pipe(v.array(id), v.minLength(1))),
      /** Index into trackIds / the expanded target to start at. */
      startIndex: v.optional(index),
      atMs: v.optional(index),
      shuffle: v.optional(v.boolean()),
    }),
    {},
  ),
  "player.pause": v.optional(v.object({}), {}),
  "player.toggle": v.optional(v.object({}), {}),
  "player.stop": v.optional(v.object({}), {}),
  "player.next": v.optional(v.object({}), {}),
  "player.prev": v.optional(v.object({}), {}),
  "player.seek": v.union([
    v.object({ ms: index }),
    v.object({ deltaMs: v.pipe(v.number(), v.integer()) }),
    v.object({ fraction: v.pipe(v.number(), v.minValue(0), v.maxValue(1)) }),
  ]),
  "player.volume": v.union([
    v.object({ value: v.pipe(v.number(), v.minValue(0), v.maxValue(100)) }),
    v.object({ delta: v.pipe(v.number(), v.minValue(-100), v.maxValue(100)) }),
  ]),
  "player.mute": v.optional(v.object({ on: v.optional(v.boolean()) }), {}),
  "player.shuffle": v.optional(v.object({ on: v.optional(v.boolean()) }), {}),
  "player.repeat": v.optional(
    v.object({ mode: v.optional(v.picklist(["off", "one", "all", "cycle"])) }),
    {},
  ),
  "queue.list": v.optional(v.object({}), {}),
  "queue.add": v.object({
    target: v.optional(target),
    trackIds: v.optional(v.pipe(v.array(id), v.minLength(1))),
    position: v.optional(queuePosition, "end"),
  }),
  "queue.remove": v.object({ indices: v.pipe(v.array(index), v.minLength(1)) }),
  "queue.move": v.object({ from: index, to: index }),
  "queue.clear": v.optional(v.object({}), {}),
  "queue.undo": v.optional(v.object({}), {}),
  "queue.redo": v.optional(v.object({}), {}),
  "library.search": v.object({
    q: v.pipe(v.string(), v.minLength(1)),
    types: v.optional(v.array(HitKindSchema)),
    /** Where to search; default: the local catalog plus every enabled provider. */
    providers: v.optional(v.pipe(v.array(SearchSourceSchema), v.minLength(1))),
    limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)), 20),
  }),
  "library.scan": v.optional(v.object({ full: v.optional(v.boolean()) }), {}),
  "library.stats": v.optional(v.object({}), {}),
} as const;

export type Method = keyof typeof ParamSchemas;
export type Params<M extends Method> = v.InferInput<(typeof ParamSchemas)[M]>;
export type ParsedParams<M extends Method> = v.InferOutput<(typeof ParamSchemas)[M]>;
export type Topic = v.InferOutput<typeof TopicSchema>;
export type HitKind = v.InferOutput<typeof HitKindSchema>;
export type SearchSource = v.InferOutput<typeof SearchSourceSchema>;

export function isMethod(m: string): m is Method {
  return Object.hasOwn(ParamSchemas, m);
}
